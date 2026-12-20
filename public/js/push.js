// SafariBet — Android push notifications (Firebase Cloud Messaging), web side.
//
// Loaded by router.js ONLY inside the Android app (Capacitor). A normal browser never downloads or runs this file.
// Everything here is additive: the notification bell, the notification history, and the local-notification fallback
// in index.html keep working exactly as before. If the app was built without the push plugin, this file does nothing.
//
// What it does
//   * after login: asks for the notification permission (Android 13+), gets this phone's FCM token and saves it on the
//     server (POST /api/push/register) — and refreshes that registration at least once a day;
//   * FCM token refresh: the plugin raises "registration" again, the new token is saved;
//   * app in the FOREGROUND: Android does not draw FCM messages itself then, so a local notification is shown immediately;
//   * app in the BACKGROUND / CLOSED / phone locked: Android draws the push itself (no JavaScript needed); tapping it is
//     handled natively by MainActivity (opens the right page);
//   * logout (or the login being cleared anywhere): the token is removed on the server and deleted on the phone;
//   * duplicate protection: SBPush.localDecision() tells index.html's appNotify() whether a local copy is still needed.
(function () {
  'use strict';
  if (window.SBPush) return;
  var cap = window.Capacitor;
  var native = !!(cap && (typeof cap.isNativePlatform === 'function' ? cap.isNativePlatform() : (cap.platform && cap.platform !== 'web')));
  if (!native) return;

  var Plugins = cap.Plugins || {};
  var PN = Plugins.PushNotifications || null;        // null = this APK was built without the push plugin
  var LN = Plugins.LocalNotifications || null;
  var CHANNEL = 'safaribet_alerts';
  var DAY = 24 * 3600 * 1000;
  var K_REG = 'sb_push_reg', K_ACTIVE = 'sb_push_active', K_SEEN = 'sb_notified', K_TRY = 'sb_push_try', K_OFF = 'sb_push_off';

  // Timers/listeners made through window.* are cleaned up by router.js on every page change; these must survive.
  var later = (window.SB && window.SB.timers && window.SB.timers.setTimeout) || function (fn, ms) { return window.setTimeout(fn, ms); };
  var addEvt = function (target, type, fn) { EventTarget.prototype.addEventListener.call(target, type, fn); };

  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function del(k) { try { localStorage.removeItem(k); } catch (e) {} }
  function readReg() { try { var r = JSON.parse(get(K_REG) || 'null'); return r && r.token ? r : null; } catch (e) { return null; } }
  function pause(ms) { return new Promise(function (res) { later(res, ms); }); }

  // Safety net: the flag is set right before asking Firebase for a token and cleared when Firebase answers. If it is still
  // set when the app starts again, the app died in between, so push is switched off for 6 hours (the local-notification
  // fallback keeps working) instead of crashing the app again and again.
  if (Number(get(K_TRY))) { del(K_TRY); set(K_OFF, String(Date.now() + 6 * 3600 * 1000)); }
  function pushSwitchedOff() { var t = Number(get(K_OFF)); return !!t && Date.now() < t; }
  function firebaseMissing() { var n = window.SBNative; return !!(n && typeof n.hasFirebase === 'function' && !n.hasFirebase()); }

  function jwtUser(t) {
    try { var p = String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return String(JSON.parse(atob(p + '==='.slice((p.length + 3) % 4))).id || ''); } catch (e) { return ''; }
  }
  function setActive(on) { if (on) set(K_ACTIVE, '1'); else del(K_ACTIVE); }
  function isActive() { return get(K_ACTIVE) === '1' && !!get('token'); }

  // Same notification => same local id, so a notification can replace itself but never appear twice.
  function localId(nid) {
    var s = String(nid || '');
    if (/^[0-9a-f]{24}$/i.test(s)) return parseInt(s.slice(-7), 16) || 1;
    var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) & 0x7fffffff;
    return h || 1;
  }
  function markSeen(nid) {
    if (!nid) return;
    var raw = get(K_SEEN); if (raw === null) return;   // before the very first poll index.html must still treat old unread items as "first run"
    try { var a = JSON.parse(raw) || []; if (a.indexOf(nid) < 0) { a.push(nid); set(K_SEEN, JSON.stringify(a.slice(-100))); } } catch (e) {}
  }
  function safePath(u) { return typeof u === 'string' && u.charAt(0) === '/' && u.charAt(1) !== '/' && u.indexOf('\\') < 0 ? u : '/'; }

  async function showLocal(o) {
    if (!LN) return;
    try {
      var perm = await LN.checkPermissions();
      if (perm.display !== 'granted') return;
      await LN.schedule({ notifications: [{
        id: localId(o.nid || o.title + o.body), title: o.title || 'SafariBet', body: o.body || '',
        channelId: CHANNEL, smallIcon: 'ic_stat_safaribet', iconColor: '#00C853',
        extra: { url: safePath(o.url), notificationId: o.nid || '' }
      }] });
    } catch (e) {}
  }

  // ── permission ──
  async function ensurePermission() {
    var p = await PN.checkPermissions();
    if (p.receive === 'granted') return true;
    if (p.receive === 'denied') return false;          // the person said no: only Android settings can change it now
    await pause(3500);                                  // MainActivity may be showing the system dialog right now: let it finish first
    p = await PN.checkPermissions();
    if (p.receive === 'granted') return true;
    if (p.receive === 'denied') return false;
    p = await PN.requestPermissions();
    return p.receive === 'granted';
  }

  // ── server registration ──
  var retryStep = 0;
  async function sendToken(token, uid) {
    var jwt = get('token');
    if (!jwt) return;
    try {
      var r = await fetch('/api/push/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + jwt },
        body: JSON.stringify({ token: token, platform: 'android' })
      });
      if (r.ok) { set(K_REG, JSON.stringify({ token: token, uid: uid, at: Date.now() })); setActive(true); retryStep = 0; return; }
      setActive(false);
      if (r.status === 401 || r.status === 403) return;   // login expired: registered again after the next login
    } catch (e) { setActive(false); }
    var wait = [30000, 120000, 600000][Math.min(retryStep++, 2)];    // server/network trouble: try again later, politely
    later(function () { sync(true); }, wait);
  }
  function onToken(token) {
    var jwt = get('token'); if (!jwt || !token) return;
    var uid = jwtUser(jwt), reg = readReg();
    if (reg && reg.token === token && reg.uid === uid && Date.now() - reg.at < DAY) { setActive(true); return; }   // nothing changed
    sendToken(token, uid);
  }

  // ── logout / login cleared ──
  async function teardown(reg) {
    del(K_REG); setActive(false);
    var jobs = [];
    if (reg && reg.token) {
      jobs.push(fetch('/api/push/unregister', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: reg.token }), keepalive: true }).catch(function () {}));
    }
    if (PN) {
      jobs.push(Promise.resolve().then(function () { return PN.removeAllDeliveredNotifications && PN.removeAllDeliveredNotifications(); }).catch(function () {}));
      jobs.push(Promise.resolve().then(function () { return PN.unregister(); }).catch(function () {}));   // deletes this phone's FCM token
    }
    await Promise.race([Promise.all(jobs), pause(3000)]);
    registeredThisSession = false;
  }
  function unregister() { return teardown(readReg()); }

  // ── listeners (once) ──
  var listening = false;
  function listen() {
    if (listening) return; listening = true;
    if (PN) {
      PN.addListener('registration', function (t) { del(K_TRY); onToken(t && t.value); });
      PN.addListener('registrationError', function () { del(K_TRY); setActive(false); });   // e.g. no Google Play services: local fallback takes over
      PN.addListener('pushNotificationReceived', function (n) {                // app is open: Android does not show it, so we do
        var d = (n && n.data) || {};
        markSeen(d.notificationId);
        showLocal({ nid: d.notificationId, title: (n && n.title) || d.title, body: (n && n.body) || d.body, url: d.url });
        try { if (typeof window.loadNotifications === 'function') window.loadNotifications(); } catch (e) {}   // bell + badge right away
      });
      // A tap on a notification drawn by Android itself is handled natively (MainActivity.openPushTarget), so nothing to do here.
    }
    if (LN) {
      LN.addListener('localNotificationActionPerformed', function (ev) {
        var x = ev && ev.notification && ev.notification.extra;
        if (!x || typeof x.url !== 'string') return;
        var url = safePath(x.url);
        try { if (window.SB && typeof window.SB.go === 'function') window.SB.go(url); else window.location.href = url; } catch (e) {}
      });
    }
  }

  // ── main entry: cheap, safe to call as often as you like ──
  var busy = false, registeredThisSession = false, lastSync = 0;
  async function sync(force) {
    if (busy) return;
    if (!force && Date.now() - lastSync < 4000) return;
    busy = true; lastSync = Date.now();
    try {
      var jwt = get('token'), reg = readReg();
      if (!jwt) { if (reg || get(K_ACTIVE)) await teardown(reg); return; }     // logged out (by any path): stop pushes for this phone
      listen();
      if (!PN) return;                                                         // old APK without the plugin: local notifications keep working
      var uid = jwtUser(jwt);
      if (reg && reg.uid && reg.uid !== uid) { await teardown(reg); reg = null; }   // a different player logged in on this phone
      if (!(await ensurePermission())) { setActive(false); return; }
      if (registeredThisSession && reg && Date.now() - reg.at < DAY) { setActive(true); return; }
      if (pushSwitchedOff()) { setActive(false); return; }
      if (firebaseMissing()) { setActive(false); return; }        // this APK has no Firebase config: never call Firebase
      registeredThisSession = true;
      set(K_TRY, String(Date.now()));
      await PN.register();          // answers through the "registration" event (also tells us when FCM rotated the token)
    } catch (e) { /* never break the page */ } finally { busy = false; }
  }

  // ── decision for index.html's appNotify(): should THIS notification also be shown as a local phone notification? ──
  //   'show' = yes, 'skip' = FCM already delivered it, 'wait' = FCM was probably just sent: look again on the next poll
  function localDecision(n) {
    if (!isActive()) return 'show';                   // push not working on this phone: the old local-notification path as before
    if (n && n.pushSentAt) return 'skip';             // the server handed it to Firebase
    var age = n && n.createdAt ? Date.now() - new Date(n.createdAt).getTime() : 0;
    return age > 90000 ? 'show' : 'wait';             // Firebase never accepted it (e.g. outage): fall back after 90 s
  }

  window.SBPush = { sync: function () { return sync(true); }, unregister: unregister, isActive: isActive, localDecision: localDecision, localId: localId,
    status: function () { return { native: true, plugin: !!PN, active: isActive(), registered: !!readReg() }; } };

  function kick() { later(function () { sync(false); }, 1500); }
  addEvt(document, 'visibilitychange', function () { if (!document.hidden) kick(); });
  addEvt(window, 'sb:navigated', kick);
  addEvt(window, 'sb:resume', kick);
  addEvt(window, 'storage', function (e) { if (e.key === 'token') sync(true); });
  if (document.readyState === 'complete' || document.readyState === 'interactive') kick(); else addEvt(document, 'DOMContentLoaded', kick);
})();
