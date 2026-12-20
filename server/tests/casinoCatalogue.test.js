'use strict';
// JuanAI catalogue: every reasonable answer shape is understood, and the public /games list leaks nothing private.
// Run: node server/tests/casinoCatalogue.test.js
const Module = require('module');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { fail++; console.log('FAIL ' + m); } };

process.env.JUANAI_CASINO_URL = 'https://juan.example'; process.env.JUANAI_CASINO_API_KEY = 'k'; process.env.JUANAI_CASINO_API_SECRET = 's';
const GAMES = [
  { id: 'aviator', name: 'Aviator', category: 'crash', source: 'juanai', thumbnail: '/img/aviator.png', gameUrl: 'https://juan.example/secret-game-url' },
  { id: 'reef-pearls', name: 'Reef Pearls', category: 'arcade', source: 'juanai', image: '/img/reef.png' },
  { id: 'spribe:737', title: 'Dice', category: 'instant', source: 'as-tech', providerCode: 'spribe', thumbnail: 'https://cdn.example/dice.png', launchMode: 'demo' },
  { name: 'no id - dropped' },
];
let answer = null, requests = [];
const axiosStub = async (opts) => { requests.push(opts); return { status: 200, data: answer, headers: {} }; };
axiosStub.isAxiosError = () => false;
const orig = Module._load;
function mkRouter() { const r = { routes: [] }; for (const m of ['get', 'post']) r[m] = (p, ...hs) => { r.routes.push({ m: m.toUpperCase(), p, hs }); return r; }; return r; }
Module._load = function (req, ...r) {
  if (req === 'axios') return axiosStub;
  if (req === 'express') return Object.assign(() => ({}), { Router: mkRouter });
  if (req === 'express-rate-limit') return () => (q, s, n) => n();
  if (req === '../middleware/auth') return (q, s, n) => { s.status(401).json({ success: false, message: 'Authentication required' }); };
  if (req === '../services/walletService') return {};
  return orig.call(this, req, ...r);
};
const svc = require('../services/juanaiPartnerCasino');

(async () => {
  const shapes = { 'plain array': GAMES, '{data:[..]}': { success: true, data: GAMES }, '{games:[..]}': { games: GAMES }, '{data:{games:[..]}}': { data: { games: GAMES } }, '{catalogue:[..]}': { catalogue: GAMES }, '{data:{items:[..]}}': { success: true, data: { items: GAMES } } };
  for (const [name, shape] of Object.entries(shapes)) {
    answer = shape; const list = await svc.listGames(); // cache keeps the first answer, so test the extractor directly for each shape
    const ex = svc.extractGameList(shape);
    ok(Array.isArray(ex) && ex.length === GAMES.length, 'answer shape ' + name + ' -> ' + ex.length + ' games found');
  }
  ok(svc.extractGameList(null).length === 0 && svc.extractGameList({ success: false, error: { code: 'X' } }).length === 0 && svc.extractGameList('nope').length === 0, 'errors / garbage -> empty list, no crash');

  const list = await svc.listGames();
  ok(list.length === 3 && !list.some(g => !g.gameId), 'games without an id are dropped, the rest are kept');
  const av = list.find(g => g.gameId === 'aviator'), dice = list.find(g => g.gameId === 'spribe:737');
  ok(av.thumbnail === 'https://juan.example/img/aviator.png', 'relative picture paths are completed with the JuanAI address (game icons)');
  ok(dice.name === 'Dice' && dice.launchMode === 'demo' && dice.realMoney === false && dice.thumbnail === 'https://cdn.example/dice.png', 'provider demo game: name from title, demo flag, absolute picture kept');
  ok(requests[0].url === 'https://juan.example/api/developer/casino/games' && requests[0].headers['X-JuanAI-Key'] === 'k' && requests[0].headers['X-JuanAI-Secret'] === 's', 'catalogue is requested with the casino key + secret headers');

  // public route
  const router = require('../routes/juanaiCasino');
  const rt = router.routes.find(r => r.m === 'GET' && r.p === '/games');
  ok(rt.hs.length === 2, '/games has no login step (only the "configured" check + handler)');
  const res = await new Promise((resolve, reject) => { const o = { code: 200, h: {}, status(c) { this.code = c; return this; }, set(k, v) { this.h[k] = v; return this; }, json(b) { this.body = b; resolve(this); } }; let i = 0; const next = () => { const f = rt.hs[i++]; if (f) Promise.resolve(f({ headers: {}, body: {} }, o, next)).catch(reject); }; next(); setTimeout(() => reject(new Error('no answer')), 3000); });
  ok(res.code === 200 && res.body.success && res.body.count === 3, 'a visitor who is not logged in gets the game list');
  const dump = JSON.stringify(res.body);
  ok(!dump.includes('secret-game-url') && !/gameUrl|providerCode/.test(dump), 'direct game URLs and provider codes are NOT exposed publicly');
  ok(res.body.data.every(g => ['gameId', 'name', 'category', 'thumbnail', 'image', 'status', 'source', 'launchMode', 'realMoney'].every(k => k in g)), 'every game carries name, category, picture and mode for the lobby');
  ok(/max-age=60/.test(res.h['Cache-Control']), 'the list is cached for a minute');

  console.log('\n' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CRASH', e); process.exit(2); });
