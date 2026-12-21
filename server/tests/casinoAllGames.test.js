'use strict';
// Casino: ANY game in JuanAI's catalogue can be launched (not only Aviator and JetX).  Run: node server/tests/casinoAllGames.test.js
const Module = require('module');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { fail++; console.log('FAIL ' + m); } };

const calls = { launch: [], direct: [] };
const state = { configured: true, list: null, listError: null, launchResult: null, launchError: null };
const CATALOGUE = [
  { gameId: 'aviator', name: 'Aviator', status: 'active', launchMode: 'real-money', realMoney: true },
  { gameId: 'jetx', name: 'JetX', status: 'active', launchMode: 'real-money', realMoney: true },
  { gameId: 'Mines-Pro', name: 'Mines Pro', category: 'instant', status: 'active', launchMode: 'real-money', realMoney: true },
  { gameId: 'slot-77', name: 'Lucky Slot 77', category: 'slots', status: 'active', source: 'as-tech', launchMode: 'demo', realMoney: false },
  { gameId: 'old-game', name: 'Old Game', status: 'inactive', launchMode: 'real-money', realMoney: true },
];
state.list = CATALOGUE;
const juanaiStub = {
  configError: () => (state.configured ? null : 'JUANAI_CASINO_API_SECRET is not configured'), configured: () => state.configured, cfg: () => ({ base: 'https://juan.example', legacyKey: state.configured ? 'k' : '' }), isTransient: e => !!(e && e.transient),
  listGames: async () => { if (state.listError) throw state.listError; return state.list; },
  launch: async (...a) => { calls.launch.push(a); if (state.launchError) throw state.launchError; return state.launchResult; },
  launchDirect: async (id) => { calls.direct.push(id); return { success: true, launchUrl: 'https://juan.example/casino/' + id + '.html?utoken=x', balance: 10 }; },
  warm() {}, getImages: async () => ({}), state: async () => ({}), players: async () => ({}), placeBet: async () => ({ success: true }),
};
function mkRouter() { const r = { routes: [] }; for (const m of ['get', 'post']) r[m] = (p, ...hs) => { r.routes.push({ m: m.toUpperCase(), p, hs }); return r; }; return r; }
const stubs = {
  express: Object.assign(() => ({}), { Router: mkRouter }), 'express-rate-limit': () => (q, s, n) => n(),
  '../middleware/auth': (req, res, next) => { req.user = { _id: 'u1', username: 'amina' }; next(); },
  '../services/walletService': { getBalance: async () => ({ main: 0, spendable: 0 }) }, '../services/juanaiPartnerCasino': juanaiStub,
};
const orig = Module._load; Module._load = function (req, ...r) { return stubs[req] || orig.call(this, req, ...r); };
const router = require('../routes/juanaiCasino');

async function call(method, path, body, params) {
  const rt = router.routes.find(r => r.m === method && r.p === path); if (!rt) throw new Error('no route ' + method + path);
  const req = { body: body || {}, params: params || {}, headers: {} };
  return new Promise((resolve, reject) => {
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; resolve(this); return this; }, set() { return this; }, redirect() { resolve(this); }, end() { resolve(this); } };
    let i = 0; const next = () => { const h = rt.hs[i++]; if (!h) return resolve(res); Promise.resolve(h(req, res, next)).catch(reject); };
    next(); setTimeout(() => reject(new Error('handler never answered')), 3000);
  });
}
const launch = id => call('POST', '/launch', { gameId: id });

(async () => {
  let r = await launch('aviator');
  ok(r.body.success && r.body.launchUrl.includes('/casino/aviator.html') && calls.direct[0] === 'aviator' && calls.launch.length === 0, 'Aviator still uses the fast built-in launch');
  r = await launch('JetX');
  ok(r.body.success && calls.direct[1] === 'jetx' && r.body.game.name === 'JetX', 'JetX (any letter case) still works');

  state.launchResult = { success: true, data: { launchUrl: 'https://games.example/mines?s=1', mode: 'real-money' } };
  r = await launch('mines-pro');
  ok(r.code === 200 && r.body.success && r.body.launchUrl === 'https://games.example/mines?s=1' && calls.launch[0][0] === 'Mines-Pro' && calls.launch[0][1] === 'u1', 'a NEW catalogue game launches through JuanAI (id matched case-insensitively, canonical id sent)');
  ok(r.body.realMoney === true && r.body.game.name === 'Mines Pro' && r.body.game.category === 'instant', '  returned with its name and real-money flag');

  state.launchResult = { launchUrl: '/play/slot-77?t=abc' };
  r = await launch('slot-77');
  ok(r.code === 200 && r.body.launchUrl === 'https://juan.example/play/slot-77?t=abc' && r.body.realMoney === false && r.body.mode === 'demo', 'relative game URL is completed with JuanAI address; demo games are flagged as demo');

  for (const shape of [{ url: 'https://a.example/g' }, { gameUrl: 'https://a.example/g' }, { data: { url: 'https://a.example/g' } }, { data: { gameUrl: 'https://a.example/g' } }]) {
    state.launchResult = shape; r = await launch('Mines-Pro'); if (!(r.body.success && r.body.launchUrl === 'https://a.example/g')) ok(false, 'launch answer shape ' + JSON.stringify(shape));
  }
  ok(true, 'different JuanAI answer shapes (url / gameUrl / data.*) are understood');

  state.launchResult = { launchUrl: 'javascript:alert(1)' }; r = await launch('mines-pro');
  ok(r.code === 502 && !r.body.success, 'a non-https launch URL is refused');
  state.launchResult = { success: true }; r = await launch('mines-pro');
  ok(r.code === 502, 'no URL in the answer -> clean error, not a crash');

  r = await launch('does-not-exist'); ok(r.code === 404, 'a game that is not in the catalogue -> 404');
  r = await launch('old-game'); ok(r.code === 404, 'an inactive game is not launchable');
  r = await launch('../../etc/passwd'); ok(r.code === 400, 'path-style / invalid ids are rejected before anything is called');
  const before = calls.launch.length; r = await launch('a'.repeat(200)); ok(r.code === 400 && calls.launch.length === before, 'over-long ids are rejected');
  r = await launch(''); ok(r.code === 400, 'empty id -> 400');

  state.listError = Object.assign(new Error('timeout'), { transient: true }); r = await launch('mines-pro');
  ok(r.code === 503 && r.body.retryable === true, 'JuanAI asleep while reading the catalogue -> "starting up, try again", not a crash'); state.listError = null;
  state.launchError = Object.assign(new Error('boom'), { status: 500 }); r = await launch('mines-pro'); ok(r.code === 502, 'JuanAI launch failure -> friendly 502'); state.launchError = null;
  state.configured = false; r = await launch('mines-pro'); ok(r.code === 503, 'casino keys not configured -> 503'); state.configured = true;

  // owner diagnostics on the public /games answer
  state.configured = false; r = await call('GET', '/games'); ok(r.code === 503 && r.body.setup === 'JUANAI_CASINO_API_SECRET is not configured' && !/[=:]\s*\S{20,}/.test(JSON.stringify(r.body.setup)), '/games says WHICH setting is missing (name only)'); state.configured = true;
  state.listError = Object.assign(new Error('bad creds'), { status: 401, upstream: { success: false, error: { code: 'INVALID_API_CREDENTIALS' } } }); r = await call('GET', '/games');
  ok(r.code === 502 && r.body.detail === 'INVALID_API_CREDENTIALS', '/games shows what JuanAI answered (e.g. INVALID_API_CREDENTIALS)');
  state.listError = Object.assign(new Error('x'), { status: 403, upstream: { error: { code: 'INSUFFICIENT_SCOPE' } } }); r = await call('GET', '/games'); ok(r.body.detail === 'INSUFFICIENT_SCOPE', '  wrong-product key (Football key on casino) -> INSUFFICIENT_SCOPE'); state.listError = null;

  // built-in-only native APIs are unchanged
  r = await call('GET', '/state/:gameId', null, { gameId: 'mines-pro' }); ok(r.code === 400, 'SafariBet-native crash-game API (state) stays Aviator/JetX only');
  r = await call('POST', '/bet', { gameId: 'mines-pro', slot: 1, stake: 10 }); ok(r.code === 400, 'native bet API stays Aviator/JetX only (other games bet inside their own page via the wallet webhooks)');
  r = await call('GET', '/games'); ok(r.body.success && r.body.count === CATALOGUE.length, '/games returns the full catalogue for the lobby');

  console.log('\n' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CRASH', e); process.exit(2); });
