'use strict';
/**
 * Push notifications for SafariBet (Android, Firebase Cloud Messaging).
 *
 * This sits NEXT TO the existing notification system, it does not replace it: the MongoDB notification (the bell /
 * history), the WebSocket event and the app's local-notification fallback all keep working. notificationService.notify()
 * calls pushNotification() after it has saved the notification and published the WebSocket event; every failure in
 * here is swallowed (a push problem can never break a bet settlement, a deposit or a withdrawal).
 *
 * Delivery model
 *   1. Look up the user's registered devices (PushToken).
 *   2. Send immediately when the small per-window "immediate budget" allows it (FCM_IMMEDIATE_SENDS, default 8 per 30 s).
 *      That keeps a settlement run that wins 200 bets from using up the Worker's per-invocation outgoing-request limit
 *      that the settlement lookups themselves need.
 *   3. Everything over budget, every bulk announcement and every temporary FCM failure goes to the PushJob outbox,
 *      which the every-minute Cron Trigger drains (drainOutbox) with its own budget (FCM_CRON_SENDS, default 40).
 *   4. FCM answers "this token is dead" (UNREGISTERED etc.) -> that PushToken row is deleted. Nothing else is deleted.
 */
const fcm = require('./fcmService');
const PushToken = require('../models/PushToken');
const PushJob = require('../models/PushJob');
const Notification = require('../models/Notification');

const WINDOW_MS = 30000;
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [60000, 120000, 300000, 900000, 3600000];   // 1, 2, 5, 15, 60 minutes
const LEASE_MS = 5 * 60000;                                    // a claimed job is invisible to other drains for 5 min
const CONCURRENCY = 5;

const envInt = (name, dflt) => { const n = parseInt(process.env[name], 10); return Number.isFinite(n) && n >= 0 ? n : dflt; };

// ── where a tap should land inside the app (same-origin paths only) ──
const URL_FOR_TYPE = {
  bet_won: '/my-bets', bet_lost: '/my-bets', bet_void: '/my-bets', cashout: '/my-bets',
  bet_correction_now_lost: '/my-bets', bet_correction_now_won: '/my-bets', bet_correction_adjusted: '/my-bets', bet_correction_shortfall: '/my-bets',
  deposit_success: '/account', withdrawal_success: '/account', withdrawal_failed: '/account', bonus_credited: '/account',
  promotion: '/', system: '/'
};

function buildPayload(n) {
  const id = String(n._id);
  const raw = (n.data && typeof n.data === 'object') ? n.data : {};
  const data = { notificationId: id, type: String(n.type || 'system'), url: URL_FOR_TYPE[n.type] || '/' };
  if (raw.betCode) data.betCode = String(raw.betCode);
  if (raw.amount !== undefined && raw.amount !== null) data.amount = String(raw.amount);
  return { title: n.title || 'SafariBet', body: n.message || '', data, tag: id };
}

// ── immediate-send budget (rolling window, per Durable Object / process) ──
let win = { start: 0, used: 0 };
function takeBudget(n) {
  const now = Date.now();
  if (now - win.start > WINDOW_MS) win = { start: now, used: 0 };
  if (win.used + n > envInt('FCM_IMMEDIATE_SENDS', 8)) return false;
  win.used += n; return true;
}

// ── in-flight tracking so the cron tick can wait for pushes it started ──
const inFlight = new Set();
function track(p) { inFlight.add(p); const done = () => inFlight.delete(p); p.then(done, done); return p; }
async function flush() { while (inFlight.size) await Promise.allSettled(Array.from(inFlight)); }

const lastLog = {};
function logOnce(key, msg) { const now = Date.now(); if (now - (lastLog[key] || 0) > 600000) { lastLog[key] = now; console.error('[push] ' + msg); } }

async function tokensFor(userId) {
  return PushToken.find({ userId }).select('token').lean();
}

/** Sends `payload` to a list of token strings. Returns { ok, invalid, retry[], config } and does the token housekeeping. */
async function deliver(tokens, payload) {
  const out = { ok: 0, invalid: 0, retry: [], configError: null };
  let i = 0;
  async function worker() {
    while (i < tokens.length) {
      const token = tokens[i++];
      const r = await fcm.send(token, payload);
      if (r.ok) {
        out.ok++;
        PushToken.updateOne({ token }, { $set: { lastSuccessAt: new Date(), failureCount: 0 } }).catch(() => {});
      } else if (r.skipped) {
        out.configError = 'not_configured';
      } else if (r.invalidToken) {
        out.invalid++;
        PushToken.deleteOne({ token }).catch(() => {});
      } else {
        if (r.retryable) out.retry.push(token);
        if (r.configProblem) { out.configError = r.code; logOnce('cfg-' + r.code, 'FCM configuration problem (' + r.code + '): ' + (r.message || '') + ' — check FCM_SERVICE_ACCOUNT_JSON and that "Firebase Cloud Messaging API (V1)" is enabled'); }
        else logOnce('send-' + r.code, 'send failed (' + r.code + '): ' + (r.message || ''));
        PushToken.updateOne({ token }, { $set: { lastFailureAt: new Date() }, $inc: { failureCount: 1 } }).catch(() => {});
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tokens.length) }, worker));
  return out;
}

async function markSent(notificationId) {
  if (!notificationId) return;
  try { await Notification.updateOne({ _id: notificationId, pushSentAt: { $exists: false } }, { $set: { pushSentAt: new Date() } }); } catch (_) {}
}

async function enqueue(n, extra) {
  const p = buildPayload(n);
  return PushJob.create(Object.assign({ notificationId: n._id, userId: n.userId, type: n.type, title: p.title, body: p.body, data: p.data, state: 'pending', attempts: 0, nextAttemptAt: new Date() }, extra || {}));
}

async function pushNotificationInner(n, opts) {
  if (!fcm.isConfigured() || !n || !n.userId) return { skipped: 'not_configured' };
  const rows = await tokensFor(n.userId);
  if (!rows.length) return { sent: 0, devices: 0 };
  const tokens = rows.map(r => r.token);
  if ((opts && opts.queueOnly) || !takeBudget(tokens.length)) { await enqueue(n); return { queued: true, devices: tokens.length }; }
  const r = await deliver(tokens, buildPayload(n));
  if (r.ok) await markSent(n._id);
  if (r.retry.length) { try { await enqueue(n, { tokens: r.retry, attempts: 1, nextAttemptAt: new Date(Date.now() + BACKOFF_MS[0]) }); } catch (_) {} }
  return { sent: r.ok, invalid: r.invalid, retrying: r.retry.length, devices: tokens.length };
}

/** Push for ONE saved notification document. Never throws. */
function pushNotification(n, opts) {
  return track(pushNotificationInner(n, opts).catch(e => { logOnce('push-fail', 'pushNotification failed: ' + (e && e.message)); return { error: true }; }));
}

/**
 * Push for many saved notification documents (admin announcements, campaigns). Only users that actually have a device
 * are queued, in the outbox, so a broadcast to 50,000 players never turns into 50,000 requests inside the admin call.
 * Never throws.
 */
function pushNotifications(docs) {
  return track((async () => {
    try {
      if (!fcm.isConfigured() || !docs || !docs.length) return { skipped: 'not_configured', queued: 0 };
      const byUser = new Map();
      for (const d of docs) if (d && d.userId) byUser.set(String(d.userId), d);
      const ids = Array.from(byUser.keys());
      let queued = 0;
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const withDevice = await PushToken.distinct('userId', { userId: { $in: chunk } });
        const jobs = withDevice.map(u => byUser.get(String(u))).filter(Boolean).map(n => {
          const p = buildPayload(n);
          return { notificationId: n._id, userId: n.userId, type: n.type, title: p.title, body: p.body, data: p.data, state: 'pending', attempts: 0, nextAttemptAt: new Date() };
        });
        if (jobs.length) { await PushJob.insertMany(jobs); queued += jobs.length; }
      }
      return { queued };
    } catch (e) { logOnce('bulk-fail', 'pushNotifications failed: ' + (e && e.message)); return { error: true }; }
  })());
}

/** Sends a plain test message to one user's devices (no notification history entry). */
async function sendTest(userId) {
  if (!fcm.isConfigured()) return { configured: false, devices: 0, sent: 0 };
  const rows = await tokensFor(userId);
  const id = 'test-' + Date.now();
  const r = await deliver(rows.map(x => x.token), { title: 'SafariBet test notification', body: 'Push notifications are working on this device.', data: { type: 'test', url: '/', notificationId: id }, tag: id });
  return { configured: true, devices: rows.length, sent: r.ok, invalid: r.invalid, failed: r.retry.length };
}

/** Called by the Cron Trigger ("push" job). Delivers queued pushes, at most FCM_CRON_SENDS sends per call. */
async function drainOutbox(o) {
  const stats = { jobs: 0, sent: 0, invalid: 0, requeued: 0, failed: 0, skipped: null };
  if (!fcm.isConfigured()) { stats.skipped = 'not_configured'; return stats; }
  let budget = (o && o.maxSends) || envInt('FCM_CRON_SENDS', 40);
  while (budget > 0) {
    const now = new Date();
    const job = await PushJob.findOneAndUpdate(
      { state: 'pending', nextAttemptAt: { $lte: now } },
      { $set: { nextAttemptAt: new Date(now.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
      { sort: { nextAttemptAt: 1 }, new: true });
    if (!job) break;
    stats.jobs++;
    let tokens = Array.isArray(job.tokens) && job.tokens.length ? job.tokens.slice() : (await tokensFor(job.userId)).map(r => r.token);
    if (!tokens.length) { await PushJob.updateOne({ _id: job._id }, { $set: { state: 'sent', lastError: 'no devices' } }); continue; }   // user logged out meanwhile
    if (tokens.length > budget) {            // does not fit in what is left: hand the job back untouched for the next minute
      await PushJob.updateOne({ _id: job._id }, { $set: { nextAttemptAt: new Date() }, $inc: { attempts: -1 } });
      break;
    }
    budget -= tokens.length;
    const r = await deliver(tokens, { title: job.title, body: job.body, data: job.data, tag: job.data && job.data.notificationId });
    stats.sent += r.ok; stats.invalid += r.invalid;
    if (r.ok) await markSent(job.notificationId);
    if (r.retry.length && job.attempts < MAX_ATTEMPTS) {
      stats.requeued++;
      await PushJob.updateOne({ _id: job._id }, { $set: { tokens: r.retry, nextAttemptAt: new Date(Date.now() + BACKOFF_MS[Math.min(job.attempts, BACKOFF_MS.length - 1)]), lastError: String(r.configError || 'temporary failure') } });
    } else if (r.retry.length) {
      stats.failed++;
      await PushJob.updateOne({ _id: job._id }, { $set: { state: 'failed', lastError: String(r.configError || 'gave up after ' + job.attempts + ' attempts') } });
    } else {
      await PushJob.updateOne({ _id: job._id }, { $set: { state: 'sent' } });
    }
  }
  return stats;
}

module.exports = { pushNotification, pushNotifications, sendTest, drainOutbox, flush, buildPayload, URL_FOR_TYPE, __resetBudget: () => { win = { start: 0, used: 0 }; } };
