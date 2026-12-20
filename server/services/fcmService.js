'use strict';
/**
 * Firebase Cloud Messaging — HTTP v1 transport (no firebase-admin SDK).
 *
 * Works unchanged on Cloudflare Workers (Durable Object, nodejs_compat) and on plain Node 18+: it only uses `fetch`
 * and Web Crypto (`crypto.subtle`), never a Node-only API, and never touches the file system.
 *
 * Credentials: the Firebase *service account* JSON is read from ONE secret, `FCM_SERVICE_ACCOUNT_JSON`
 * (raw JSON, or the same JSON base64-encoded — whichever is easier to paste). It is never written to Git:
 *     npx wrangler secret put FCM_SERVICE_ACCOUNT_JSON
 * The worker copies string bindings to process.env (see cloudflare/worker.js), so this file reads process.env.
 * If the secret is missing the whole push feature is simply "off": every call returns { skipped: 'not_configured' }
 * and the rest of SafariBet (notification bell, WebSocket, history) works exactly as before.
 *
 * Authentication flow (Google OAuth 2.0 service-account JWT bearer):
 *   1. sign a short-lived JWT (RS256) with the service account private key,
 *   2. exchange it at https://oauth2.googleapis.com/token for an access token (valid ~1 h),
 *   3. cache that token in memory and reuse it until two minutes before it expires.
 */

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_HOST = 'https://fcm.googleapis.com';
const REQUEST_TIMEOUT_MS = 8000;

let fetchImpl = null;          // tests replace this
let nowImpl = () => Date.now();
let parsedCache = { raw: null, value: null };
let tokenCache = null;         // { token, expiresAt }
let tokenInFlight = null;

function doFetch(url, init) {
  const f = fetchImpl || globalThis.fetch;
  if (typeof f !== 'function') throw new Error('fetch is not available in this runtime');
  return f(url, init);
}

function webcrypto() {
  if (globalThis.crypto && globalThis.crypto.subtle) return globalThis.crypto;
  return require('crypto').webcrypto;       // Node 18 without the global
}

// ── base64 helpers (no Buffer: Workers and Node both have atob/btoa) ──
function bytesToB64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s); }
function b64ToBytes(b64) { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
function b64url(bytes) { return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function b64urlText(text) { return b64url(new TextEncoder().encode(text)); }

// ── service account ──
function parseServiceAccount(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  let json = null;
  try { json = JSON.parse(text); } catch (_) {
    try { json = JSON.parse(new TextDecoder().decode(b64ToBytes(text.replace(/\s+/g, '')))); } catch (__) { json = null; }
  }
  if (!json || typeof json !== 'object') return null;
  let key = String(json.private_key || '');
  if (key.indexOf('\\n') >= 0 && key.indexOf('\n') < 0) key = key.replace(/\\n/g, '\n');   // pasted with literal \n
  if (!json.client_email || !key.includes('BEGIN PRIVATE KEY') || !json.project_id) return null;
  return { projectId: String(json.project_id), clientEmail: String(json.client_email), privateKey: key, tokenUri: String(json.token_uri || DEFAULT_TOKEN_URI) };
}

function getServiceAccount() {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON || '';
  if (parsedCache.raw !== raw) parsedCache = { raw, value: parseServiceAccount(raw) };
  return parsedCache.value;
}

function isConfigured() { return !!getServiceAccount(); }
function getProjectId() { const sa = getServiceAccount(); return sa ? sa.projectId : null; }

// ── OAuth access token ──
async function importKey(pem) {
  const body = pem.replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s+/g, '');
  return webcrypto().subtle.importKey('pkcs8', b64ToBytes(body), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

async function signAssertion(sa, nowMs) {
  const iat = Math.floor(nowMs / 1000);
  const header = b64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64urlText(JSON.stringify({ iss: sa.clientEmail, scope: SCOPE, aud: sa.tokenUri, iat, exp: iat + 3600 }));
  const signingInput = header + '.' + claims;
  const key = await importKey(sa.privateKey);
  const sig = await webcrypto().subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput));
  return signingInput + '.' + b64url(new Uint8Array(sig));
}

async function fetchJson(url, init) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS) : null;
  try {
    const res = await doFetch(url, Object.assign({}, init, ctl ? { signal: ctl.signal } : {}));
    let body = null;
    try { body = await res.json(); } catch (_) { body = null; }
    return { res, body };
  } finally { if (timer) clearTimeout(timer); }
}

async function getAccessToken(forceRefresh) {
  const sa = getServiceAccount();
  if (!sa) throw Object.assign(new Error('FCM is not configured'), { code: 'not_configured' });
  const now = nowImpl();
  if (!forceRefresh && tokenCache && tokenCache.expiresAt - now > 120000) return tokenCache.token;
  if (tokenInFlight) return tokenInFlight;
  tokenInFlight = (async () => {
    const assertion = await signAssertion(sa, now);
    const { res, body } = await fetchJson(sa.tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + encodeURIComponent(assertion)
    });
    if (!res.ok || !body || !body.access_token) {
      const why = (body && (body.error_description || body.error)) || ('HTTP ' + res.status);
      throw Object.assign(new Error('Google OAuth failed: ' + why), { code: 'oauth_failed', status: res.status });
    }
    tokenCache = { token: body.access_token, expiresAt: nowImpl() + (Number(body.expires_in) || 3600) * 1000 };
    return tokenCache.token;
  })();
  try { return await tokenInFlight; } finally { tokenInFlight = null; }
}

// ── message building ──
function stringMap(data) {
  const out = {};
  if (!data || typeof data !== 'object') return out;
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (v === undefined || v === null) continue;
    if (/^(from|gcm\.|google\.|notification$)/i.test(k)) continue;   // reserved by FCM
    out[k] = typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  return out;
}

function truncate(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

/** FCM HTTP v1 body for one device. `notification` + `android.priority: HIGH` is what makes Android show it itself when the app is closed. */
function buildMessage(token, o) {
  const data = stringMap(o.data);
  const message = {
    token,
    notification: { title: truncate(o.title, 120), body: truncate(o.body, 600) },
    data,
    android: {
      priority: 'HIGH',
      ttl: (o.ttlSeconds || 86400) + 's',
      notification: {
        channel_id: o.channelId || 'safaribet_alerts',
        icon: 'ic_stat_safaribet',
        color: '#00C853',
        default_sound: true,
        notification_priority: 'PRIORITY_HIGH'
      }
    }
  };
  if (o.tag) message.android.notification.tag = String(o.tag).slice(0, 100);   // same tag = replaces, never stacks duplicates
  return { message };
}

// ── error classification (https://firebase.google.com/docs/reference/fcm/rest/v1/ErrorCode) ──
function classifyError(status, body) {
  const err = (body && body.error) || {};
  const details = Array.isArray(err.details) ? err.details : [];
  let code = '';
  for (const d of details) if (d && d.errorCode) code = String(d.errorCode);
  if (!code && err.status) code = String(err.status);
  const text = String(err.message || '');
  const mentionsToken = details.some(d => d && Array.isArray(d.fieldViolations) && d.fieldViolations.some(v => /message\.token/i.test(String(v.field || '')))) || /registration token|message\.token/i.test(text);

  const invalidToken = code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH' || status === 404 || (code === 'INVALID_ARGUMENT' && mentionsToken);
  const retryable = !invalidToken && (status === 429 || status >= 500 || code === 'UNAVAILABLE' || code === 'INTERNAL' || code === 'QUOTA_EXCEEDED');
  const authProblem = status === 401 || code === 'UNAUTHENTICATED' || code === 'THIRD_PARTY_AUTH_ERROR';
  const configProblem = authProblem || (status === 403 && code !== 'SENDER_ID_MISMATCH');   // PERMISSION_DENIED: API disabled / role missing
  return { code: code || ('HTTP_' + status), invalidToken, retryable, authProblem, configProblem, message: truncate(text, 300) };
}

/**
 * Send one message. Never throws. Resolves to
 *   { ok: true, name }                                   accepted by FCM
 *   { ok: false, skipped: 'not_configured' }             secret missing
 *   { ok: false, invalidToken, retryable, code, ... }    rejected / failed
 */
async function send(token, o, opts) {
  if (!isConfigured()) return { ok: false, skipped: 'not_configured' };
  const sa = getServiceAccount();
  const body = buildMessage(token, o || {});
  if (opts && opts.validateOnly) body.validate_only = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    let access;
    try { access = await getAccessToken(attempt > 0); } catch (e) {
      return { ok: false, retryable: e.code !== 'not_configured', configProblem: true, code: e.code || 'oauth_failed', message: truncate(e.message, 300) };
    }
    let out;
    try {
      out = await fetchJson(FCM_HOST + '/v1/projects/' + encodeURIComponent(sa.projectId) + '/messages:send', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(body)
      });
    } catch (e) {
      return { ok: false, retryable: true, code: 'NETWORK', message: truncate(e && e.message, 300) };
    }
    if (out.res.ok) return { ok: true, name: out.body && out.body.name };
    const c = classifyError(out.res.status, out.body);
    if (c.authProblem && attempt === 0) { tokenCache = null; continue; }      // stale access token: fetch a new one once
    const retryAfter = Number(out.res.headers && out.res.headers.get && out.res.headers.get('retry-after'));
    return Object.assign({ ok: false, status: out.res.status, retryAfterSeconds: retryAfter > 0 ? retryAfter : undefined }, c);
  }
  return { ok: false, retryable: true, code: 'AUTH_RETRY_FAILED' };
}

// ── test hooks (not used by the app) ──
function __setTransport(o) { if (o && 'fetch' in o) fetchImpl = o.fetch; if (o && o.now) nowImpl = o.now; }
function __reset() { fetchImpl = null; nowImpl = () => Date.now(); parsedCache = { raw: null, value: null }; tokenCache = null; tokenInFlight = null; }

module.exports = { isConfigured, getProjectId, send, buildMessage, classifyError, parseServiceAccount, getAccessToken, __setTransport, __reset };
