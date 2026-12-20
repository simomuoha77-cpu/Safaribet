'use strict';
// public/js/push.js (the Android-app side of push notifications) run in a simulated WebView with a fake Capacitor.
// No device or network needed.   Run: node server/tests/pushClient.test.js
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../../public/js/push.js'), 'utf8');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { fail++; console.log('FAIL ' + m); } };
const jwt = id => 'x.' + Buffer.from(JSON.stringify({ id })).toString('base64url') + '.y';
const tick = () => new Promise(r => setImmediate(r));
async function settle() { for (let i = 0; i < 20; i++) await tick(); }

function makeApp({ native = true, withPush = true, perm = 'granted', seenKey, firebase, preset } = {}) {
  const store = Object.assign({}, preset || {}); if (seenKey !== undefined) store.sb_notified = seenKey;
  const localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
  const log = { fetch: [], register: 0, unregister: 0, removeDelivered: 0, scheduled: [], go: [], loadNotifs: 0, requested: 0 };
  const listeners = {}; const mkPlugin = names => { const p = {}; for (const n of names) p[n] = async () => ({}); p.addListener = async (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); }; return p; };
  const PN = mkPlugin([]); let permState = perm;
  PN.checkPermissions = async () => ({ receive: permState }); PN.requestPermissions = async () => { log.requested++; permState = 'granted'; return { receive: permState }; };
  PN.register = async () => { log.register++; }; PN.unregister = async () => { log.unregister++; }; PN.removeAllDeliveredNotifications = async () => { log.removeDelivered++; };
  const LN = mkPlugin([]); LN.checkPermissions = async () => ({ display: 'granted' }); LN.schedule = async o => { log.scheduled.push(o.notifications[0]); };
  const window = new EventTarget(); const document = new EventTarget(); document.readyState = 'loading'; document.hidden = false;
  window.Capacitor = { isNativePlatform: () => native, Plugins: withPush ? { PushNotifications: PN, LocalNotifications: LN } : { LocalNotifications: LN } };
  window.SB = { timers: { setTimeout: (fn) => setImmediate(fn) }, go: u => log.go.push(u) };
  window.loadNotifications = () => { log.loadNotifs++; };
  if (firebase !== undefined) window.SBNative = { hasFirebase: () => firebase };
  const fetch = async (url, init) => { log.fetch.push({ url, init }); return { ok: true, status: 200, json: async () => ({ success: true }) }; };
  new Function('window', 'document', 'localStorage', 'fetch', 'EventTarget', 'atob', src)(window, document, localStorage, fetch, EventTarget, atob);
  const emit = (ev, payload) => Promise.all((listeners[ev] || []).map(f => f(payload)));
  return { window, store, log, emit, PN, setPerm: p => { permState = p; }, SBPush: window.SBPush };
}

(async () => {
  let a = makeApp({ native: false });
  ok(a.SBPush === undefined, 'in a normal browser push.js does nothing');

  a = makeApp(); ok(!!a.SBPush && a.SBPush.status().plugin === true, 'in the app the module starts');
  await a.SBPush.sync(); await settle();
  ok(a.log.register === 0 && a.log.fetch.length === 0, 'logged out: nothing is registered');

  a.store.token = jwt('user1'); await a.SBPush.sync(); await settle();
  ok(a.log.register === 1, 'login: asks Firebase for the phone token');
  await a.emit('registration', { value: 'FCM-TOKEN-1' }); await settle();
  const reg = a.log.fetch.find(f => f.url === '/api/push/register');
  ok(!!reg && reg.init.headers.Authorization === 'Bearer ' + a.store.token && JSON.parse(reg.init.body).token === 'FCM-TOKEN-1' && JSON.parse(reg.init.body).platform === 'android', 'token is saved on the server with the login token');
  ok(a.store.sb_push_active === '1' && JSON.parse(a.store.sb_push_reg).uid === 'user1', 'push marked active for this player');

  const n = a.log.fetch.length; await a.SBPush.sync(); await settle(); await a.emit('registration', { value: 'FCM-TOKEN-1' }); await settle();
  ok(a.log.fetch.length === n, 'unchanged token is not re-sent to the server');
  await a.emit('registration', { value: 'FCM-TOKEN-2' }); await settle();
  ok(a.log.fetch.length === n + 1 && JSON.parse(a.log.fetch[n].init.body).token === 'FCM-TOKEN-2', 'FCM token refresh: the new token is saved');

  // foreground push
  a.store.sb_notified = '[]'; const oidv = 'aaaaaaaaaaaaaaaaaaaa1234';
  await a.emit('pushNotificationReceived', { title: 'Bet Won! 🎉', body: 'Your bet SB1 won', data: { notificationId: oidv, url: '/my-bets' } }); await settle();
  const sch = a.log.scheduled[0];
  ok(a.log.scheduled.length === 1 && sch.title === 'Bet Won! 🎉' && sch.channelId === 'safaribet_alerts' && sch.id === a.SBPush.localId(oidv) && sch.extra.url === '/my-bets', 'app open: the push is shown as a phone notification right away');
  ok(JSON.parse(a.store.sb_notified).includes(oidv) && a.log.loadNotifs === 1, 'and marked as seen + the bell refreshes');
  await a.emit('pushNotificationReceived', { title: 'Bet Won! 🎉', body: 'again', data: { notificationId: oidv } }); await settle();
  ok(a.log.scheduled[1].id === a.log.scheduled[0].id, 'the same notification always has the same local id (replaces, never duplicates)');

  // local notification tap
  await a.emit('localNotificationActionPerformed', { notification: { extra: { url: '/account' } } });
  await a.emit('localNotificationActionPerformed', { notification: { extra: { url: '//evil.example/x' } } });
  await a.emit('localNotificationActionPerformed', { notification: { extra: { url: 'https://evil.example' } } });
  ok(a.log.go[0] === '/account' && a.log.go[1] === '/' && a.log.go[2] === '/', 'tapping opens the right page; foreign URLs are ignored');

  // dedupe decision
  const young = { createdAt: new Date().toISOString() }, old = { createdAt: new Date(Date.now() - 200000).toISOString() };
  ok(a.SBPush.localDecision({ ...young, pushSentAt: new Date().toISOString() }) === 'skip', 'dedupe: Firebase delivered it -> no local copy');
  ok(a.SBPush.localDecision(young) === 'wait', 'dedupe: brand new, push probably in flight -> wait for the next poll');
  ok(a.SBPush.localDecision(old) === 'show', 'dedupe: Firebase never accepted it -> local fallback after 90 s');

  // logout
  await a.SBPush.unregister(); await settle();
  const un = a.log.fetch.find(f => f.url === '/api/push/unregister');
  ok(!!un && JSON.parse(un.init.body).token === 'FCM-TOKEN-2' && un.init.keepalive === true, 'logout: server forgets the phone (request survives the page reload)');
  ok(a.log.unregister === 1 && a.log.removeDelivered === 1 && !a.store.sb_push_reg && !a.store.sb_push_active, 'logout: Firebase token deleted on the phone, tray cleared, flags removed');
  ok(a.SBPush.localDecision(young) === 'show', 'after logout the local-notification path is back to normal');

  // token cleared elsewhere (e.g. a 401 handler)
  a = makeApp(); a.store.token = jwt('user1'); await a.SBPush.sync(); await a.emit('registration', { value: 'T-A' }); await settle();
  delete a.store.token; await a.SBPush.sync(); await settle();
  ok(a.log.fetch.some(f => f.url === '/api/push/unregister') && a.log.unregister === 1, 'login cleared by any other path: the phone is still unregistered');

  // another player logs in on the same phone
  a = makeApp(); a.store.token = jwt('user1'); await a.SBPush.sync(); await a.emit('registration', { value: 'T-A' }); await settle();
  a.store.token = jwt('user2'); await a.SBPush.sync(); await settle();
  ok(a.log.unregister === 1 && a.log.register === 2, 'a different player logs in: old registration torn down, new one started');

  // permission handling
  a = makeApp({ perm: 'denied' }); a.store.token = jwt('u'); await a.SBPush.sync(); await settle();
  ok(a.log.register === 0 && a.log.requested === 0 && a.store.sb_push_active === undefined && a.SBPush.localDecision(young) === 'show', 'permission denied: nothing registered, no nagging, local path unchanged');
  a = makeApp({ perm: 'prompt' }); a.store.token = jwt('u'); await a.SBPush.sync(); await settle();
  ok(a.log.requested === 1 && a.log.register === 1, 'permission not asked yet: it is requested, then the phone registers');

  // server rejects (expired login)
  a = makeApp(); a.store.token = jwt('u'); a.window.fetch = null; await a.SBPush.sync(); await settle();

  // Firebase missing in this APK: never call Firebase (that would crash the app)
  a = makeApp({ firebase: false }); a.store.token = jwt('u'); await a.SBPush.sync(); await settle();
  ok(a.log.register === 0 && a.store.sb_push_active === undefined && a.SBPush.localDecision(young) === 'show', 'APK without Firebase config: push is skipped, app keeps working');
  a = makeApp({ firebase: true }); a.store.token = jwt('u'); await a.SBPush.sync(); await settle();
  ok(a.log.register === 1 && !!a.store.sb_push_try, 'Firebase present: registers, and leaves a "trying" marker until Firebase answers');
  await a.emit('registration', { value: 'T-OK' }); await settle();
  ok(a.store.sb_push_try === undefined, 'marker is cleared once Firebase answers');
  // the app died while asking Firebase last time: marker still there at startup
  a = makeApp({ preset: { sb_push_try: String(Date.now() - 5000), token: jwt('u') } }); await a.SBPush.sync(); await settle();
  ok(a.log.register === 0 && Number(a.store.sb_push_off) > Date.now() && a.store.sb_push_try === undefined, 'crash-loop breaker: after a crash push is paused for hours, the app opens normally');

  // old app without the plugin
  a = makeApp({ withPush: false }); a.store.token = jwt('u'); await a.SBPush.sync(); await settle();
  ok(a.log.register === 0 && a.SBPush.status().plugin === false && a.SBPush.localDecision(young) === 'show', 'APK built without the push plugin: no crash, local notifications keep working');

  console.log('\n' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CRASH', e); process.exit(2); });
