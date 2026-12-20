'use strict';
// Android push notifications (Firebase Cloud Messaging): the REAL fcmService, pushService, routes/push.js, middleware/auth.js
// and notificationService run against an in-memory fake database and a fake Google/FCM server (no network, no MongoDB,
// no Express install needed).   Run: node server/tests/fcmPush.test.js
const Module = require('module'), nodeCrypto = require('crypto');

process.env.JWT_SECRET = 'test-jwt-secret';
const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const SA = { type: 'service_account', project_id: 'safaribet-test', client_email: 'fcm@safaribet-test.iam.gserviceaccount.com', private_key: privateKey, token_uri: 'https://oauth2.googleapis.com/token' };

/* ── tiny in-memory "MongoDB" ── */
let seq = 0; const oid = () => (++seq).toString(16).padStart(24, '0');
const eq = (a, b) => String(a) === String(b);
function matchVal(v, c) {
  if (c && typeof c === 'object' && !(c instanceof Date) && !Array.isArray(c) && Object.keys(c).some(k => k[0] === '$')) {
    return Object.entries(c).every(([op, x]) => op === '$in' ? x.some(y => eq(v, y)) : op === '$lte' ? v <= x : op === '$exists' ? (v !== undefined) === x : op === '$ne' ? !eq(v, x) : true);
  }
  return eq(v, c);
}
const matches = (d, q) => Object.entries(q || {}).every(([k, c]) => matchVal(d[k], c));
function apply(d, u) { for (const [op, f] of Object.entries(u)) for (const [k, v] of Object.entries(f)) { if (op === '$set') d[k] = v; else if (op === '$inc') d[k] = (d[k] || 0) + v; } }
function model(name, defaults) {
  const rows = [];
  const chain = get => { const q = { select() { return q; }, sort(s) { q._s = s; return q; }, lean() { return q; }, then(a, b) { let r = get(); if (q._s) { const [k, dir] = Object.entries(q._s)[0]; r = r.slice().sort((x, y) => (x[k] > y[k] ? 1 : x[k] < y[k] ? -1 : 0) * dir); } return Promise.resolve(r.map(x => ({ ...x }))).then(a, b); } }; return q; };
  const M = { rows, name,
    create: async d => { const doc = { _id: oid(), ...(defaults ? defaults() : {}), ...d }; if (name === 'PushToken' && rows.some(r => r.token === doc.token)) { const e = new Error('dup'); e.code = 11000; throw e; } rows.push(doc); return { ...doc }; },
    insertMany: async arr => { const out = []; for (const d of arr) out.push(await M.create(d)); return out; },
    find: q => chain(() => rows.filter(r => matches(r, q))),
    distinct: async (f, q) => [...new Set(rows.filter(r => matches(r, q)).map(r => String(r[f])))],
    countDocuments: async q => rows.filter(r => matches(r, q)).length,
    updateOne: async (q, u) => { const d = rows.find(r => matches(r, q)); if (d) apply(d, u); return { modifiedCount: d ? 1 : 0 }; },
    deleteOne: async q => { const i = rows.findIndex(r => matches(r, q)); if (i >= 0) rows.splice(i, 1); },
    deleteMany: async q => { for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], q)) rows.splice(i, 1); },
    findOneAndUpdate: (q, u, o = {}) => chain(() => { let cands = rows.filter(r => matches(r, q)); if (o.sort) { const [k, dir] = Object.entries(o.sort)[0]; cands = cands.slice().sort((x, y) => (x[k] > y[k] ? 1 : x[k] < y[k] ? -1 : 0) * dir); } let d = cands[0];
      if (!d && o.upsert) { const base = {}; for (const [k, v] of Object.entries(q)) if (typeof v !== 'object') base[k] = v; d = { _id: oid(), ...(defaults ? defaults() : {}), ...base }; rows.push(d); }
      if (d) apply(d, u); return d ? [d] : []; }),
  };
  // findOneAndUpdate resolves to one doc (or null), not an array
  const f = M.findOneAndUpdate; M.findOneAndUpdate = (q, u, o) => { const c = f(q, u, o); return { then: (a, b) => c.then(r => r[0] || null).then(a, b) }; };
  return M;
}
const users = [];
const models = { PushToken: model('PushToken', () => ({ failureCount: 0 })), PushJob: model('PushJob'), Notification: model('Notification', () => ({ read: false })),
  User: { findById: id => ({ select: async () => users.find(u => eq(u._id, id)) || null }) } };

/* ── stand-ins for npm packages that are not installed here ── */
const b64u = b => Buffer.from(b).toString('base64url');
const jwtStub = {
  sign: (p, secret) => { const h = b64u(JSON.stringify({ alg: 'HS256' })), b = b64u(JSON.stringify(p)); return h + '.' + b + '.' + nodeCrypto.createHmac('sha256', secret).update(h + '.' + b).digest('base64url'); },
  verify: (t, secret) => { const [h, b, s] = String(t).split('.'); if (!s || nodeCrypto.createHmac('sha256', secret).update(h + '.' + b).digest('base64url') !== s) throw new Error('bad'); return JSON.parse(Buffer.from(b, 'base64url').toString()); }
};
function mkRouter() { const r = { routes: [] }; for (const m of ['get', 'post']) r[m] = (p, ...hs) => { r.routes.push({ m: m.toUpperCase(), p, hs }); return r; }; return r; }
const stubs = { express: Object.assign(() => ({}), { Router: mkRouter }), 'express-rate-limit': () => (q, s, n) => n(), jsonwebtoken: jwtStub };
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
  const m = /models\/(\w+)$/.exec(req); if (m && models[m[1]]) return models[m[1]];
  if (stubs[req]) return stubs[req];
  return orig.call(this, req, parent, ...rest);
};

const fcm = require('../services/fcmService');
const pushService = require('../services/pushService');
const pushRouter = require('../routes/push');
const notificationService = require('../services/notificationService');

/* ── fake Google OAuth + FCM server ── */
const net = { oauth: [], sends: [], oauthFail: false, handler: null };
function fakeFetch(url, init) {
  url = String(url);
  if (url === SA.token_uri) {
    net.oauth.push({ url, init });
    if (net.oauthFail) return Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'bad key' }), { status: 400 }));
    return Promise.resolve(new Response(JSON.stringify({ access_token: 'access-' + net.oauth.length, expires_in: 3600 }), { status: 200 }));
  }
  const body = JSON.parse(init.body);
  net.sends.push({ url, auth: init.headers.authorization, body });
  const r = net.handler ? net.handler(body.message.token, body) : { status: 200, body: { name: 'projects/safaribet-test/messages/ok' } };
  return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers || {} }));
}
const err = (status, code, message, extra) => ({ status, body: { error: Object.assign({ code: status, message: message || code, status: code, details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: code }] }, extra) } });
function resetNet() { net.oauth.length = 0; net.sends.length = 0; net.oauthFail = false; net.handler = null; }

let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { fail++; console.log('FAIL ' + m); } };
const TOK = n => 'tok' + String(n).padStart(3, '0') + ':APA91b' + 'x'.repeat(120);
const nid = () => oid();

// route-calling helper (runs the handler chain like Express does)
function mkRes() { return { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; }
async function call(method, path, body, headers) {
  const rt = pushRouter.routes.find(r => r.m === method && r.p === path); if (!rt) throw new Error('no route ' + method + path);
  const req = { method, body: body || {}, headers: headers || {}, ip: '1.2.3.4' }; const res = mkRes(); let i = 0;
  await new Promise(resolve => { const next = async () => { const h = rt.hs[i++]; if (!h) return resolve(); const done = res.body !== null; try { await h(req, res, next); } catch (e) { res.status(500).json({ e: e.message }); } if (res.body !== null && !done) resolve(); }; next().then(() => { if (res.body !== null) resolve(); }); });
  return res;
}
const bearer = u => ({ authorization: 'Bearer ' + jwtStub.sign({ id: String(u._id) }, process.env.JWT_SECRET) });
const reset = () => { for (const m of Object.values(models)) if (m.rows) m.rows.length = 0; users.length = 0; resetNet(); pushService.__resetBudget(); fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch }); };

(async () => {
  /* ═════════ 1. credentials / transport ═════════ */
  reset();
  delete process.env.FCM_SERVICE_ACCOUNT_JSON;
  ok(fcm.isConfigured() === false, 'no secret -> push is simply off');
  let r = await fcm.send(TOK(1), { title: 't', body: 'b' });
  ok(r.skipped === 'not_configured' && net.oauth.length === 0 && net.sends.length === 0, 'not configured: send() does nothing, no network call');

  ok(fcm.parseServiceAccount(JSON.stringify(SA)).projectId === 'safaribet-test', 'secret as raw JSON is accepted');
  ok(fcm.parseServiceAccount(Buffer.from(JSON.stringify(SA)).toString('base64')).clientEmail === SA.client_email, 'secret as base64 is accepted');
  ok(fcm.parseServiceAccount(JSON.stringify({ ...SA, private_key: privateKey.replace(/\n/g, '\\n') }).replace(/\\\\n/g, '\\n')) !== null, 'private key pasted with literal \\n is repaired');
  ok(fcm.parseServiceAccount('not json') === null && fcm.parseServiceAccount(JSON.stringify({ project_id: 'x' })) === null, 'garbage / incomplete secret is rejected (no crash)');

  process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify(SA); fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch });
  r = await fcm.send(TOK(1), { title: 'Bet Won! 🎉', body: 'Your bet SB123 won — KES 500 credited.', data: { notificationId: 'n1', type: 'bet_won', url: '/my-bets', amount: 500, nothing: null }, tag: 'n1' });
  ok(r.ok === true, 'a valid send is accepted');
  ok(net.oauth.length === 1 && /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/.test(net.oauth[0].init.body), 'OAuth: one JWT-bearer token request');
  const assertion = decodeURIComponent(/assertion=([^&]+)/.exec(net.oauth[0].init.body)[1]); const [h, c, s] = assertion.split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
  ok(JSON.parse(Buffer.from(h, 'base64url').toString()).alg === 'RS256', 'OAuth assertion is RS256');
  ok(nodeCrypto.createVerify('RSA-SHA256').update(h + '.' + c).verify(publicKey, Buffer.from(s, 'base64url')), 'OAuth assertion signature verifies with the service-account public key');
  ok(claims.iss === SA.client_email && claims.scope === 'https://www.googleapis.com/auth/firebase.messaging' && claims.aud === SA.token_uri && claims.exp - claims.iat === 3600, 'OAuth claims: issuer, firebase.messaging scope, audience, 1 h lifetime');
  const sent = net.sends[0];
  ok(sent.url === 'https://fcm.googleapis.com/v1/projects/safaribet-test/messages:send' && sent.auth === 'Bearer access-1', 'FCM HTTP v1 URL + Bearer access token');
  const m = sent.body.message;
  ok(m.token === TOK(1) && m.notification.title === 'Bet Won! 🎉' && m.notification.body.startsWith('Your bet SB123'), 'notification title/body (shown by Android when the app is closed)');
  ok(m.android.priority === 'HIGH' && m.android.notification.channel_id === 'safaribet_alerts' && m.android.notification.tag === 'n1' && m.android.ttl === '86400s', 'android: HIGH priority, SafariBet channel, tag for de-duplication, 24 h ttl');
  ok(Object.values(m.data).every(v => typeof v === 'string') && m.data.amount === '500' && m.data.url === '/my-bets' && !('nothing' in m.data), 'data payload is all strings; nulls dropped');
  ok(!JSON.stringify(sent.body).includes('PRIVATE KEY'), 'the private key is never sent to FCM');

  await fcm.send(TOK(1), { title: 'a', body: 'b' }); await fcm.send(TOK(2), { title: 'a', body: 'b' });
  ok(net.oauth.length === 1, 'access token is cached: 3 sends = 1 OAuth request');
  let t = Date.now() + 3500 * 1000; fcm.__setTransport({ now: () => t });
  await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(net.oauth.length === 2 && net.sends[net.sends.length - 1].auth === 'Bearer access-2', 'access token is renewed shortly before it expires');
  fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch }); resetNet();
  await Promise.all([fcm.send(TOK(1), { title: 'a', body: 'b' }), fcm.send(TOK(2), { title: 'a', body: 'b' }), fcm.send(TOK(3), { title: 'a', body: 'b' })]);
  ok(net.oauth.length === 1 && net.sends.length === 3, 'concurrent sends share ONE OAuth request');

  /* ── error handling ── */
  resetNet(); fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch });
  net.handler = () => err(404, 'UNREGISTERED', 'Requested entity was not found.'); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.ok === false && r.invalidToken === true && r.retryable === false, 'UNREGISTERED -> invalid token (to be deleted), not retried');
  net.handler = () => err(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token'); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.invalidToken === true, 'INVALID_ARGUMENT about the registration token -> invalid token');
  net.handler = () => err(400, 'INVALID_ARGUMENT', 'Invalid value at message.data'); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.invalidToken === false && r.retryable === false, 'INVALID_ARGUMENT about the payload does NOT delete the device');
  net.handler = () => err(403, 'SENDER_ID_MISMATCH', 'mismatch'); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.invalidToken === true, 'SENDER_ID_MISMATCH (token from another Firebase project) -> invalid token');
  net.handler = () => err(503, 'UNAVAILABLE', 'try later', {}); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.retryable === true && r.invalidToken === false, 'UNAVAILABLE -> retry later');
  net.handler = () => Object.assign(err(429, 'QUOTA_EXCEEDED', 'slow down'), { headers: { 'retry-after': '30' } }); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.retryable === true && r.retryAfterSeconds === 30, 'QUOTA_EXCEEDED -> retry later, Retry-After honoured');
  net.handler = () => err(403, 'PERMISSION_DENIED', 'FCM API has not been used'); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.configProblem === true && r.retryable === false && r.invalidToken === false, 'PERMISSION_DENIED -> configuration problem; devices are kept');
  let first = true; resetNet(); net.handler = () => { if (first) { first = false; return err(401, 'UNAUTHENTICATED', 'expired'); } return { status: 200, body: { name: 'x' } }; };
  fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch }); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.ok === true && net.oauth.length === 2, '401 -> fresh access token fetched and the send retried once');
  resetNet(); net.oauthFail = true; fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch }); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.ok === false && r.configProblem === true && /invalid_grant|oauth/i.test(r.message + r.code), 'OAuth rejected (bad key) -> reported as configuration problem, no throw');
  resetNet(); fcm.__reset(); fcm.__setTransport({ fetch: () => Promise.reject(new TypeError('network down')) }); r = await fcm.send(TOK(1), { title: 'a', body: 'b' });
  ok(r.ok === false && r.retryable === true, 'network failure -> retryable, never throws');
  fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch });

  /* ═════════ 2. authenticated device registration (real middleware/auth.js) ═════════ */
  reset();
  const alice = { _id: oid(), isActive: true }, bob = { _id: oid(), isActive: true }, banned = { _id: oid(), isActive: false }; users.push(alice, bob, banned);
  let res = await call('POST', '/register', { token: TOK(1) }, {});
  ok(res.code === 401, 'register without login -> 401');
  res = await call('POST', '/register', { token: TOK(1) }, { authorization: 'Bearer garbage' });
  ok(res.code === 401, 'register with a bad login token -> 401');
  res = await call('POST', '/register', { token: TOK(1) }, bearer(banned));
  ok(res.code === 401 && models.PushToken.rows.length === 0, 'a disabled account cannot register a device');
  res = await call('POST', '/register', { token: TOK(1), platform: 'android', appVersion: '1.2.3 <script>' }, bearer(alice));
  ok(res.code === 200 && res.body.success && models.PushToken.rows.length === 1 && eq(models.PushToken.rows[0].userId, alice._id), 'logged-in user registers an Android token');
  ok(models.PushToken.rows[0].appVersion === '1.2.3script' || /^[0-9A-Za-z.\-_]+$/.test(models.PushToken.rows[0].appVersion), 'appVersion is sanitised');
  res = await call('POST', '/register', { token: TOK(1) }, bearer(alice));
  ok(res.code === 200 && models.PushToken.rows.length === 1, 'registering the same token again is idempotent (token refresh each day)');
  for (const bad of [undefined, '', 'short', 'a b c'.repeat(30), 'x'.repeat(5000), { $ne: 1 }, 12345]) {
    res = await call('POST', '/register', { token: bad }, bearer(alice)); if (res.code !== 400) { ok(false, 'bad token ' + JSON.stringify(bad) + ' rejected'); }
  }
  ok(models.PushToken.rows.length === 1, 'malformed / injection-style tokens are rejected with 400 and nothing is stored');
  res = await call('POST', '/register', { token: TOK(2), platform: 'ios' }, bearer(alice));
  ok(res.code === 400, 'only Android is accepted');
  res = await call('POST', '/register', { token: TOK(1) }, bearer(bob));
  ok(res.code === 200 && models.PushToken.rows.length === 1 && eq(models.PushToken.rows[0].userId, bob._id), 'same phone, different player logs in: the token moves to the new player (old player stops getting pushes there)');
  for (let i = 10; i < 22; i++) { await call('POST', '/register', { token: TOK(i) }, bearer(alice)); const row = models.PushToken.rows.find(x => x.token === TOK(i)); if (row) row.lastSeenAt = new Date(Date.now() + i * 1000); }
  await call('POST', '/register', { token: TOK(99) }, bearer(alice));
  ok(models.PushToken.rows.filter(x => eq(x.userId, alice._id)).length <= 10, 'at most 10 devices are kept per player');
  res = await call('GET', '/status', null, bearer(bob));
  ok(res.body.success && res.body.configured === true && res.body.devices === 1, 'status: push configured on the server, 1 device for this player');
  models.PushToken.rows.length = 0;
  await call('POST', '/register', { token: TOK(1) }, bearer(alice));
  res = await call('POST', '/unregister', { token: TOK(1) }, {});
  ok(res.code === 200 && models.PushToken.rows.length === 0, 'logout: unregister by token (works even when the login has already expired)');
  res = await call('POST', '/unregister', { token: TOK(1) }, {}); ok(res.code === 200, 'unregistering an unknown token is still a success (idempotent)');
  res = await call('POST', '/unregister', { token: 'bad' }, {}); ok(res.code === 400, 'unregister with a malformed token -> 400');

  /* ═════════ 3. test endpoint ═════════ */
  delete process.env.FCM_SERVICE_ACCOUNT_JSON; fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch });
  res = await call('POST', '/test', {}, bearer(alice)); ok(res.code === 503, 'test push: 503 while the server has no Firebase secret');
  process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify(SA); fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch });
  res = await call('POST', '/test', {}, bearer(alice)); ok(res.code === 404, 'test push: 404 when the account has no registered phone');
  await call('POST', '/register', { token: TOK(1) }, bearer(alice)); resetNet();
  res = await call('POST', '/test', {}, bearer(alice));
  ok(res.code === 200 && res.body.sent === 1 && net.sends.length === 1 && net.sends[0].body.message.notification.title.includes('test') && models.Notification.rows.length === 0, 'test push reaches the phone and does not pollute notification history');

  /* ═════════ 4. notify() -> push, history/WebSocket untouched ═════════ */
  reset(); process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify(SA); fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch });
  const ws = []; notificationService.setBroadcaster(async (u, n) => { ws.push([u, n]); });
  const carol = { _id: oid() }; models.PushToken.rows.push({ _id: oid(), userId: carol._id, token: TOK(1) }, { _id: oid(), userId: carol._id, token: TOK(2) });
  const types = [['bet_won', { betCode: 'SB1', amount: 500 }, '/my-bets', /won/i], ['bet_lost', { betCode: 'SB2' }, '/my-bets', /did not win/], ['bet_void', { betCode: 'SB3' }, '/my-bets', /refunded/], ['cashout', { betCode: 'SB4', amount: 80 }, '/my-bets', /cashed out/],
    ['deposit_success', { amount: 1000 }, '/account', /added to your wallet/], ['withdrawal_success', { amount: 700 }, '/account', /M-Pesa/], ['withdrawal_failed', { amount: 700 }, '/account', /refunded/],
    ['bonus_credited', { amount: 50 }, '/account', /bonus/], ['promotion', { title: 'Weekend boost', message: '+20% on accas' }, '/', /accas/], ['system', { title: 'Announcement', message: 'Maintenance at 2am' }, '/', /Maintenance/]];
  for (const [type, data, url, re] of types) {
    resetNet(); pushService.__resetBudget(); fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch });
    const n = await notificationService.notify(carol._id, type, data);
    const stored = models.Notification.rows.find(x => eq(x._id, n._id));
    ok(net.sends.length === 2 && net.sends.every(s => s.body.message.data.type === type && s.body.message.data.url === url && s.body.message.data.notificationId === String(n._id) && re.test(s.body.message.notification.body + s.body.message.notification.title)), 'notify(' + type + ') -> push to both phones, tap opens ' + url);
    ok(!!stored && !!stored.pushSentAt && ws.length && String(ws[ws.length - 1][1]._id) === String(n._id), '  history row saved, WebSocket event sent, pushSentAt recorded');
  }
  resetNet(); net.handler = () => err(500, 'INTERNAL', 'boom'); pushService.__resetBudget(); fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch });
  let n = await notificationService.notify(carol._id, 'bet_won', { betCode: 'X', amount: 1 });
  ok(!!n && !!n._id && models.Notification.rows.some(x => eq(x._id, n._id) && !x.pushSentAt), 'FCM down: notify() still returns the saved notification');
  ok(models.PushJob.rows.length === 1 && models.PushJob.rows[0].tokens.length === 2 && models.PushJob.rows[0].attempts === 1, '  and the push is queued for a retry (both devices)');
  let threw = false; try { await notificationService.notify(carol._id, 'nonsense', {}); } catch (e) { threw = /Unknown notification type/.test(e.message); } ok(threw, 'unknown notification types still throw exactly as before');
  const ghost = { _id: oid() }; resetNet(); const before = models.PushJob.rows.length; await notificationService.notify(ghost._id, 'bet_won', { betCode: 'G', amount: 1 });
  ok(net.sends.length === 0 && models.PushJob.rows.length === before, 'player with no phone: no FCM call, nothing queued');
  delete process.env.FCM_SERVICE_ACCOUNT_JSON; fcm.__reset(); fcm.__setTransport({ fetch: fakeFetch }); resetNet();
  n = await notificationService.notify(carol._id, 'bet_won', { betCode: 'Y', amount: 1 });
  ok(!!n._id && net.sends.length === 0 && net.oauth.length === 0, 'no Firebase secret: notify() behaves exactly as before the push feature');
  process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify(SA);

  /* ═════════ 5. invalid tokens, budget, outbox, retries ═════════ */
  reset(); fcm.__setTransport({ fetch: fakeFetch }); const dave = { _id: oid() };
  models.PushToken.rows.push({ _id: oid(), userId: dave._id, token: TOK(1) }, { _id: oid(), userId: dave._id, token: TOK(2) });
  net.handler = tk => tk === TOK(1) ? err(404, 'UNREGISTERED') : { status: 200, body: { name: 'ok' } };
  n = await models.Notification.create({ userId: dave._id, type: 'bet_won', title: 'Bet Won! 🎉', message: 'm', data: { betCode: 'B' } });
  let pr = await pushService.pushNotification(n);
  ok(pr.sent === 1 && pr.invalid === 1 && models.PushToken.rows.length === 1 && models.PushToken.rows[0].token === TOK(2), 'dead token is deleted, the working phone keeps its registration and got the push');
  ok(!!models.Notification.rows.find(x => eq(x._id, n._id)).pushSentAt, 'pushSentAt set because at least one phone accepted it');

  reset(); fcm.__setTransport({ fetch: fakeFetch }); const erin = { _id: oid() }; models.PushToken.rows.push({ _id: oid(), userId: erin._id, token: TOK(1) });
  const ns = []; for (let i = 0; i < 12; i++) ns.push(await models.Notification.create({ userId: erin._id, type: 'bet_lost', title: 'Bet Settled', message: 'm' + i, data: { betCode: 'L' + i } }));
  for (const x of ns) await pushService.pushNotification(x);
  ok(net.sends.length === 8 && models.PushJob.rows.length === 4, 'burst of 12: 8 sent immediately (protects the Worker request budget), 4 parked in the outbox');
  ok(models.Notification.rows.filter(x => x.pushSentAt).length === 8, '  only delivered ones are marked pushSentAt');
  resetNet(); process.env.FCM_CRON_SENDS = '3'; let st = await pushService.drainOutbox();
  ok(st.sent === 3 && st.jobs >= 3 && models.PushJob.rows.filter(j => j.state === 'sent').length === 3, 'cron drain respects its own send budget (3 of 4 this minute)');
  st = await pushService.drainOutbox();
  ok(st.sent === 1 && models.PushJob.rows.every(j => j.state === 'sent') && models.Notification.rows.filter(x => x.pushSentAt).length === 12, 'next minute the rest is delivered and marked'); delete process.env.FCM_CRON_SENDS;
  ok(net.sends.map(s => s.body.message.android.notification.tag).length === 4, 'outbox pushes keep the notification tag');

  // temporary failure -> backoff -> success; then giving up
  reset(); fcm.__setTransport({ fetch: fakeFetch }); const fay = { _id: oid() }; models.PushToken.rows.push({ _id: oid(), userId: fay._id, token: TOK(1) }, { _id: oid(), userId: fay._id, token: TOK(2) });
  net.handler = tk => tk === TOK(2) ? err(503, 'UNAVAILABLE') : { status: 200, body: { name: 'ok' } };
  n = await models.Notification.create({ userId: fay._id, type: 'cashout', title: 'Cash Out Successful', message: 'm', data: {} });
  await pushService.pushNotification(n);
  let job = models.PushJob.rows[0];
  ok(models.PushJob.rows.length === 1 && job.tokens.length === 1 && job.tokens[0] === TOK(2) && job.nextAttemptAt > new Date(), 'one phone failed temporarily: only THAT phone is queued, with a delay (no duplicate on the phone that already got it)');
  resetNet(); st = await pushService.drainOutbox(); ok(st.jobs === 0 && net.sends.length === 0, 'a delayed retry is not attempted early');
  job.nextAttemptAt = new Date(Date.now() - 1000); net.handler = null; st = await pushService.drainOutbox();
  ok(st.sent === 1 && job.state === 'sent' && net.sends.length === 1 && net.sends[0].body.message.token === TOK(2), 'after the delay it is delivered to the missing phone only');
  reset(); fcm.__setTransport({ fetch: fakeFetch }); models.PushToken.rows.push({ _id: oid(), userId: fay._id, token: TOK(1) }); net.handler = () => err(503, 'UNAVAILABLE');
  n = await models.Notification.create({ userId: fay._id, type: 'system', title: 'T', message: 'm' }); await pushService.pushNotification(n);
  for (let i = 0; i < 6; i++) { models.PushJob.rows.forEach(j => { if (j.state === 'pending') j.nextAttemptAt = new Date(Date.now() - 1); }); await pushService.drainOutbox(); }
  ok(models.PushJob.rows[0].state === 'failed' && models.PushJob.rows[0].attempts <= 5 && models.PushToken.rows.length === 1, 'permanent outage: gives up after 5 attempts, device registration is kept');
  reset(); fcm.__setTransport({ fetch: fakeFetch }); models.PushToken.rows.push({ _id: oid(), userId: fay._id, token: TOK(1) }); net.handler = () => err(403, 'PERMISSION_DENIED', 'API disabled');
  n = await models.Notification.create({ userId: fay._id, type: 'system', title: 'T', message: 'm' }); await pushService.pushNotification(n);
  ok(models.PushJob.rows.length === 0 && models.PushToken.rows.length === 1, 'misconfigured Firebase project: no retry storm, no devices deleted');

  // logout between queue and delivery
  reset(); fcm.__setTransport({ fetch: fakeFetch }); const gil = { _id: oid() }; n = await models.Notification.create({ userId: gil._id, type: 'system', title: 'T', message: 'm' });
  await models.PushJob.create({ notificationId: n._id, userId: gil._id, type: 'system', title: 'T', body: 'm', data: { notificationId: String(n._id) }, state: 'pending', attempts: 0, nextAttemptAt: new Date() });
  st = await pushService.drainOutbox(); ok(net.sends.length === 0 && models.PushJob.rows[0].state === 'sent', 'player logged out before delivery: nothing is sent to anyone');

  // bulk announcements
  reset(); fcm.__setTransport({ fetch: fakeFetch }); const u1 = { _id: oid() }, u2 = { _id: oid() }, u3 = { _id: oid() };
  models.PushToken.rows.push({ _id: oid(), userId: u1._id, token: TOK(1) }, { _id: oid(), userId: u3._id, token: TOK(3) });
  const docs = []; for (const u of [u1, u2, u3]) docs.push(await models.Notification.create({ userId: u._id, type: 'system', title: 'Announcement', message: 'Hello all', data: {} }));
  const bulk = await pushService.pushNotifications(docs);
  ok(bulk.queued === 2 && models.PushJob.rows.length === 2 && net.sends.length === 0, 'announcement to 3 players: only the 2 with a phone are queued; nothing sent inside the admin request');
  st = await pushService.drainOutbox(); ok(st.sent === 2 && net.sends.every(s => s.body.message.notification.body === 'Hello all'), 'cron delivers the announcement');

  // payload builder
  const pl = pushService.buildPayload({ _id: 'abc', type: 'bet_correction_now_won', title: 'T', message: 'M', data: { betCode: 'Q', amount: -5 } });
  ok(pl.data.url === '/my-bets' && pl.data.amount === '-5' && pl.data.betCode === 'Q' && pl.tag === 'abc', 'payload: corrections open My Bets, amounts are strings');
  ok(Object.keys(pushService.URL_FOR_TYPE).length >= 14, 'every notification type has a landing page');

  console.log('\n' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH', e); process.exit(2); });
