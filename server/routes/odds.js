// ══════════════════════════════════════════════════════════════════════════════
// ALL football data served from this route comes from the direct SofaBets
// feed via server/engine/apifootball.js. JuanAi is not used for football.
// ══════════════════════════════════════════════════════════════════════════════
const express = require('express');
const crypto  = require('crypto');
const { requireAdmin } = require('../utils/adminAuth');
const { slimRow } = require('../utils/listSlim');
const safeError = require('../utils/safeError');
const Match   = require('../models/Match');
const { getFixtures, getLive, competitionKey } = require('../engine/apifootball');
const sofaBets = require('../providers/sofaBetsProvider');
const router  = express.Router();

// SafariBet's codebase has, at different times, generated THREE different
// sofabets_ matchId shapes:
//   1. sofabets_<id>                — server/engine/apifootball.js: the
//                                      MAIN football/featured feed. No sport
//                                      segment at all — this is the format
//                                      most matches on the site actually use.
//   2. sofabets_<sport>_<id>        — server/routes/sports.js: non-football
//                                      sport tabs (basketball, tennis, etc).
//   3. sofabets_live_<sport>_<id>   — server/routes/sports.js: the live tab
//                                      for those same non-football sports.
// This route previously only understood shapes 2/3, which silently broke
// every shape-1 match (i.e. most football matches): sport ended up being
// the numeric id itself and providerId ended up empty, so the provider
// lookup always returned null and any rich-market refresh was a silent
// no-op. Provider ids observed so far are always purely numeric, so that's
// used to tell shape 1 apart from shape 2 (whose first segment is a sport
// name, never a number).
function parseSofaMatchId(rawId) {
  const str = String(rawId || '');
  if (!str.startsWith('sofabets_')) return null;
  const parts = str.slice('sofabets_'.length).split('_').filter(Boolean);
  if (!parts.length) return null;

  if (parts[0] === 'live') {
    const rest = parts.slice(1);
    if (rest.length >= 2 && Number.isNaN(Number(rest[0]))) {
      // sofabets_live_<sport>_<id>
      return { isLive: true, sport: rest[0], providerId: rest.slice(1).join('_') };
    }
    // sofabets_live_<id> — no sport segment, default to football.
    return { isLive: true, sport: 'football', providerId: rest.join('_') };
  }

  if (parts.length >= 2 && Number.isNaN(Number(parts[0]))) {
    // sofabets_<sport>_<id>
    return { isLive: false, sport: parts[0], providerId: parts.slice(1).join('_') };
  }

  // sofabets_<id> — the main football feed's own format.
  return { isLive: false, sport: 'football', providerId: parts.join('_') };
}


// Short request-coalescing cache to avoid duplicate upstream calls within the
// same few seconds. NOT a data store — expires fast enough that stale data
// can never linger between poll cycles.
const cache = {};
const C = {
  get: (k, ttl) => { const c = cache[k]; return (c && Date.now() - c.ts < ttl) ? c.data : null; },
  set: (k, d)   => { cache[k] = { data: d, ts: Date.now() }; }
};
const FIXTURES_TTL = 20000; // 20 seconds
const LIVE_TTL     = 8000;  // 8 seconds
const { resolveOdds, isPickSuspended, isMarketSuspended } = require('../services/marketResolver');

// Last-known-good snapshots, kept around indefinitely (no TTL) purely as a
// fallback for when the upstream SofaBets feed has a transient outage. Without
// this, a single failed poll during a brief upstream hiccup would make
// matches disappear (or the homepage collapse to live-only, since live has
// its own independent fallback below) for every visitor until the API
// recovered — even though we had a perfectly good match list moments ago.
let lastGoodFixtures = null;
let lastGoodLive = [];

// Persists the last known LIVE snapshot for each match individually — unlike
// lastGoodLive above (an all-or-nothing fallback for when the ENTIRE live
// fetch fails), this covers a single match briefly dropping out of Juan's
// live list while genuinely still in progress. Most notably at halftime:
// some providers exclude "ball not in play" matches from their live/in-play
// endpoint, so a match at HT can vanish from `live` for a few minutes even
// though it's obviously still a live match. Without this, the merge below
// would fall all the way back to the general fixtures-list version of that
// match for the gap — which can still say 'upcoming', or hold whatever
// minute/score it had the last time it was fetched as a fixture rather than
// live — making an in-progress match look like it stopped being live at
// exactly the moment (halftime) it's most likely to actually still be live.
const lastKnownLiveByMatch = new Map(); // matchId -> { data, lastSeenLiveAt }
const LIVE_SNAPSHOT_MAX_AGE_MS = 20 * 60 * 1000; // generous enough for any realistic halftime break; short enough to never mask a genuinely finished/abandoned match forever

// Fetches fixtures via the shared short-lived cache, falling back to the last
// successful fetch if the upstream is currently down. Only throws if we have
// never successfully fetched fixtures at all (e.g. right after server start
// with the upstream already unreachable).
async function fixturesWithFallback() {
  let matches = C.get('fixtures', FIXTURES_TTL);
  if (matches) return matches;
  try {
    matches = await getFixtures(7);
    C.set('fixtures', matches);
    lastGoodFixtures = matches;
    return matches;
  } catch (e) {
    if (lastGoodFixtures) {
      console.warn('  [odds] getFixtures failed, serving last-known-good fixtures:', e.message);
      return lastGoodFixtures;
    }
    throw e;
  }
}

// Same fallback strategy for live matches — if getLive() fails transiently,
// keep showing whatever was last confirmed live rather than dropping to zero.
async function liveWithFallback() {
  let live = C.get('live', LIVE_TTL);
  if (live) return live;
  try {
    live = await getLive();
    C.set('live', live);
    lastGoodLive = live;
    return live;
  } catch (e) {
    console.warn('  [odds] getLive failed, serving last-known-good live matches:', e.message);
    return lastGoodLive;
  }
}

// ── BACKGROUND CACHE WARMER ──
// Proactively refreshes the fixtures/live cache lines on a timer, slightly
// faster than their own TTLs expire, so a real visitor's request essentially
// never has to pay for a cold fetch from the upstream SofaBets feed. Before this,
// whichever request happened to land right after the 20s/8s cache expired
// had to wait out a full upstream round-trip (up to 15s for fixtures) before
// the homepage could paint anything — that's what made "Loading matches..."
// feel stuck on a fresh visit, especially on a slower mobile connection.
// fixturesWithFallback()/liveWithFallback() each check their own cache TTL
// first, so calling them here on a short interval is cheap — it only ever
// hits the upstream API when the cache line has actually expired.
let warmerStarted = false;
function startCacheWarmer() {
  if (warmerStarted) return;
  warmerStarted = true;
  const warm = async () => {
    if (sofaBets.betIsPlacing && sofaBets.betIsPlacing()) return;   // a bet is being placed: leave the CPU to it, next tick catches up
    try { await fixturesWithFallback(); } catch (e) { console.warn('  [odds] warmer: fixtures refresh failed:', e.message); }
    try { await liveWithFallback(); } catch (e) { console.warn('  [odds] warmer: live refresh failed:', e.message); }
  };
  warm(); // warm immediately at boot — don't make the first real visitor wait for the first tick
  setInterval(warm, 7000); // comfortably under both the 20s fixtures TTL and 8s live TTL
}
if (!process.env.SAFARIBET_WORKER_RUNTIME) startCacheWarmer();

// Strips any suspended or below-floor odds directly off a match's raw odds
// fields (both the legacy `odds` object and `aiOdds`) before it's sent to list
// views like the homepage's match list — this is what the inline quick-pick
// switcher reads directly, separate from the full match-detail endpoint which
// already goes through resolveOdds(). Without this, a match card could still
// display and let someone tap an odds button that bet placement would then
// reject (or worse, one already below 1.00) — same protection, applied at the
// point the odds are actually displayed, not just at placement.
// Ensures every odds field sent to list views (homepage match list, etc.) is
// EXACTLY the price bet placement will actually use — same suspension rules,
// same platform margin — never a raw, undiscounted number that would then
// silently differ from what the user is actually charged at placement. Runs
// for every match, not just live ones, since margin applies universally.
function applyOddsPipeline(match) {
  const clone = { ...match, odds: match.odds ? { ...match.odds } : match.odds, aiOdds: match.aiOdds ? { ...match.aiOdds } : match.aiOdds };

  const checks = [
    ['1x2', 'home',    ['odds','home'],     ['aiOdds','homeWin']],
    ['1x2', 'draw',    ['odds','draw'],     ['aiOdds','draw']],
    ['1x2', 'away',    ['odds','away'],     ['aiOdds','awayWin']],
    ['dc',  'dc_1x',   ['odds','homeDraw'], ['aiOdds','dc_home_draw']],
    ['dc',  'dc_12',   ['odds','homeAway'], ['aiOdds','dc_home_away']],
    ['dc',  'dc_x2',   ['odds','drawAway'], ['aiOdds','dc_draw_away']],
    ['btts','btts',    ['odds','btts'],     ['aiOdds','btts']],
    ['btts','btts_no', ['odds','bttsNo'],   ['aiOdds','bttsNo']],
    ['ou25','over25',  ['odds','over25'],   ['aiOdds','over25']],
    ['ou25','under25', ['odds','under25'],  ['aiOdds','under25']],
  ];

  // Which specific picks are suspended right now (risk management), as
  // opposed to just genuinely having no data — lets list views show a 🔒 lock
  // icon rather than a bare "-" for a pick that's temporarily unavailable
  // versus one this match simply never had a price for.
  const suspendedPicks = {};
  for (const [market, pick, legacyPath, aiPath] of checks) {
    if (isPickSuspended(match, market, pick)) suspendedPicks[`${market}:${pick}`] = true;
    const resolved = resolveOdds(match, market, pick);
    const value = resolved ? resolved.odds : null; // null if suspended or no data — same as before
    if (clone[legacyPath[0]] && legacyPath[1] in clone[legacyPath[0]]) clone[legacyPath[0]][legacyPath[1]] = value;
    if (clone[aiPath[0]] && aiPath[1] in clone[aiPath[0]]) clone[aiPath[0]][aiPath[1]] = value;
  }
  if (Object.keys(suspendedPicks).length) clone.suspendedPicks = suspendedPicks;
  if (match.status === 'live' && isMarketSuspended(match, '1x2')) clone.wholeMarketSuspended = true;
  // Double Chance / Both Teams / Over-Under 2.5 chips: when the feed row carries no price for them, use the game's REAL market
  // list (same prices as More Markets) if it is in memory. Compact: pick -> [odds, marketId, marketKey, selId, selKey, marketName, pickName].
  try {
    if (match.status !== 'finished' && /^sofabets_/.test(String(match.matchId))) {
      const pid = parseSofaMatchId(match.matchId);
      if (pid && pid.providerId && pid.sport === 'football') {
        const q = sofaBets.quickPicks(pid.providerId, 'football', match.homeTeam, match.awayTeam);
        if (q) {
          const o = clone.odds || {}, ai = clone.aiOdds || {};
          const have = { dc_1x: ai.dc_home_draw ?? o.homeDraw, dc_12: ai.dc_home_away ?? o.homeAway, dc_x2: ai.dc_draw_away ?? o.drawAway, btts: ai.btts ?? o.btts, btts_no: ai.bttsNo ?? o.bttsNo, over25: ai.over25 ?? o.over25, under25: ai.under25 ?? o.under25 };
          const qq = {};
          for (const k of Object.keys(q)) {
            if (have[k] != null || (suspendedPicks['dc:' + k] || suspendedPicks['btts:' + k] || suspendedPicks['ou25:' + k])) continue;
            const e = q[k]; qq[k] = [e.o, e.mid, e.mk, e.sid, e.sk, e.ml, e.pl];
          }
          if (Object.keys(qq).length) clone.quick = qq;
        }
      }
    }
  } catch (_) {}
  return clone;
}

function smartSort(matches) {
  const now = Date.now();
  return matches
    .filter(m => {
      if (m.status === 'live') return true;
      if (m.status === 'upcoming') return true;
      if (m.status === 'finished') return (now - new Date(m.commenceTime).getTime()) < 24 * 3600000;
      return false;
    })
    .sort((a, b) => {
      if (a.status === 'live' && b.status !== 'live') return -1;
      if (b.status === 'live' && a.status !== 'live') return  1;
      return new Date(a.commenceTime) - new Date(b.commenceTime);
    });
}

// Derive live league list from what SofaBets feed is currently returning — never hardcoded.
function deriveLeagues(matches) {
  const seen = new Map();
  for (const m of matches) {
    if (!seen.has(m.sport)) seen.set(m.sport, { key: m.sport, title: m.league });
  }
  const leagues = Array.from(seen.values());
  leagues.unshift({ key: 'live', title: '🔴 LIVE' });
  return leagues;
}

// ── AVAILABLE LEAGUES ──
router.get('/available', async (req, res) => {
  try {
    const matches = await fixturesWithFallback();
    res.json({ success: true, data: deriveLeagues(matches) });
  } catch (e) {
    res.status(502).json({ success: false, data: [], message: 'Match feed unavailable: ' + e.message });
  }
});

// ── FEATURED ──
// Supports conditional GET (If-None-Match / ETag) so a client polling this on
// an interval — exactly what the homepage does for its silent background
// refresh — gets a cheap 304 with no body whenever nothing has actually
// changed, instead of re-downloading the entire match list every time. The
// ETag is a hash of the exact payload being sent, so it only changes when a
// score, live minute, odds price, or match status actually moves.
// How many markets each game on the list has ("76 markets →"). Memory only: it never calls SofaBets, and games
// whose full market list is not in memory yet are simply left out of the answer (the app keeps "More markets").
const marketCountStore = new Map();           // matchId -> { n, ts }   (counts barely change: keep them for hours)
const COUNT_KEEP_MS = 6 * 3600000;
function rememberCount(id, n) {
  if (!id || !Number.isFinite(n) || n < 2) return;
  marketCountStore.set(String(id), { n, ts: Date.now() });
  if (marketCountStore.size > 4000) marketCountStore.delete(marketCountStore.keys().next().value);
}
router.post('/market-counts', async (req, res) => {
  try {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.slice(0, 80) : [];
    const finalResults = require('../services/finalResultService');
    const rules = require('../services/marketRules');
    // Same rule the match page uses: settleable, priced, de-duplicated by name.
    const countPlayable = (list) => {
      if (!Array.isArray(list) || list.length < 2) return null;
      const seen = new Set();
      let n = 0;
      for (const mk of list) {
        const nm = String(mk && (mk.name || mk.label) || '').trim().toLowerCase();
        if (nm) { const sig = nm + '|' + (mk.selections || []).map(o => String(o && (o.name || o.key) || '').trim().toLowerCase()).sort().join('/'); if (seen.has(sig)) continue; seen.add(sig); }
        if (!require('../services/marketOffer').canOffer(String((mk && (mk.name || mk.label)) || ''))) continue;
        if ((mk.selections || []).some(o => Number.isFinite(Number(o.odds)) && Number(o.odds) > 1)) n++;
      }
      return n;
    };
    const counts = {};
    const missing = [];
    for (const raw of ids) {
      const id = String(raw || '');
      if (!id || id.length > 100) continue;
      const p = finalResults.parseSofaMatchId(id);
      if (!p || !p.providerId) continue;
      const n = sofaBets.cachedMarketCount(p.providerId, p.sport);
      const kept = marketCountStore.get(id);
      if (Number.isFinite(n) && n >= 2) { counts[id] = n; rememberCount(id, n); }
      else if (kept && Date.now() - kept.ts < COUNT_KEEP_MS) counts[id] = kept.n;
      else missing.push({ id, p });
    }
    // Not in memory: use the copy saved in MongoDB, so every game that has been fetched before shows its total.
    if (missing.length) {
      try {
        const docs = await Match.find({ matchId: { $in: missing.slice(0, 30).map(x => x.id) } }, { matchId: 1, 'markets.name': 1, 'markets.label': 1, 'markets.selections.odds': 1, 'markets.selections.name': 1, 'markets.selections.key': 1 }).lean();
        for (const d of docs) {
          const n = countPlayable(d.markets);
          if (Number.isFinite(n) && n >= 2) { counts[d.matchId] = n; rememberCount(d.matchId, n); }
        }
      } catch (_) {}
    }
    res.json({ success: true, counts });
  } catch (e) {
    res.json({ success: true, counts: {} });
  }
});

// ── INSTANT HOME FEED (added) ──
// The homepage must never wait on SofaBets. Every good /featured answer is kept as a snapshot (memory + MongoDB, so it
// also survives restarts/sleep/deploys). When the live feed cache is cold or slow, /featured answers from the snapshot
// at once while the real refresh runs in the background. Snapshots older than 6h are never served.
const SNAP_MAX_AGE_MS = 6 * 3600000;
const snap = { json: null, etag: null, ts: 0, savedDb: 0 };
function snapCol() { try { const m = require('mongoose'); return m.connection && m.connection.readyState === 1 ? m.connection.collection('feed_snapshots') : null; } catch (_) { return null; } }
// The snapshot is the whole home feed (megabytes). It only has to survive a restart / sleep, and a server that slept was idle
// for 15+ minutes anyway, so saving it every 5 minutes (was every minute) loses nothing - and an unchanged feed is not re-sent.
const SNAP_DB_EVERY_MS = 5 * 60000;
function snapSave(json, etag) {
  const newEtag = etag || ('W/"' + crypto.createHash('sha1').update(json).digest('hex') + '"');
  const unchanged = snap.savedEtag === newEtag && Date.now() - (snap.savedAt || 0) < 3600000;   // unchanged feed: re-saved at most hourly (keeps it under the 6h age limit)
  snap.json = json; snap.etag = newEtag; snap.ts = Date.now();
  if (Date.now() - snap.savedDb < SNAP_DB_EVERY_MS) return;
  const col = snapCol(); if (!col) return;
  snap.savedDb = Date.now();
  if (unchanged) return;
  col.updateOne({ _id: 'featured' }, { $set: { json, etag: snap.etag, ts: new Date(snap.ts) } }, { upsert: true })
    .then(() => { snap.savedEtag = newEtag; snap.savedAt = Date.now(); try { require('../utils/bandwidthMeter').addDb('feed_snapshot', json.length + 200); } catch (_) {} })
    .catch(() => {});
}
if (!process.env.SAFARIBET_WORKER_RUNTIME) (function snapBoot() {
  let tries = 0;
  const t = setInterval(async () => {
    if (snap.json || ++tries > 60) return clearInterval(t);
    const col = snapCol(); if (!col) return;
    clearInterval(t);
    try {
      const d = await col.findOne({ _id: 'featured' });
      if (d && d.json && !snap.json && Date.now() - new Date(d.ts).getTime() < SNAP_MAX_AGE_MS) { snap.json = d.json; snap.etag = d.etag; snap.ts = new Date(d.ts).getTime(); }
    } catch (_) {}
  }, 1000);
  if (t.unref) t.unref();
})();
router.use('/featured', (req, res, next) => {
  if (req.method !== 'GET') return next();
  const warm = !!C.get('fixtures', FIXTURES_TTL);
  if (false && !warm && snap.json && Date.now() - snap.ts < SNAP_MAX_AGE_MS) {
    fixturesWithFallback().catch(() => {});                       // refresh in the background; next request is the real one
    res.set('ETag', snap.etag); res.set('Cache-Control', 'no-cache');
    if (req.headers['if-none-match'] === snap.etag) return res.status(304).end();
    res.type('application/json');
    return res.send(snap.json);
  }
  const origSend = res.send.bind(res);
  res.send = function (body) {
    try { if (res.statusCode === 200 && typeof body === 'string' && body.length > 2000 && body.indexOf('"success":true') !== -1) snapSave(body, res.get('ETag')); } catch (_) {}
    return origSend(body);
  };
  next();
});

// ── MARKET COUNTS FOR EVERY GAME (added) ──
// Same answer as /market-counts, but a game whose market list is not in memory/MongoDB is FETCHED from SofaBets
// right here (2 at a time, de-duplicated, 6s deadline, only while the feed is warm), so every game on the list gets its total. Games that
// are still being fetched when the deadline hits come back in `pending`; the fetch keeps running and the app asks again.
const mcDone = new Map();               // matchId -> { n, ts }
const mcInflight = new Map();           // matchId -> Promise
const MC_KEEP_MS = 6 * 3600000;
const MC_RETRY_MS = 60 * 1000;
// Failed or unavailable catalogues must not be fetched again on every page poll.
// Market counts are display metadata, so a one-minute retry window keeps the count feature
// while preventing repeated provider fan-out and keeping the backend Durable Object idle.
const MC_CONC = Number(process.env.MARKET_COUNT_CONCURRENCY || 2);
let mcActive = 0; const mcWaiters = [];
function mcAcquire() { return new Promise(r => { if (mcActive < MC_CONC) { mcActive++; r(); } else mcWaiters.push(r); }); }
function mcRelease() { const w = mcWaiters.shift(); if (w) w(); else mcActive = Math.max(0, mcActive - 1); }
function mcMode() { try { return require('../services/marketOffer').showAll() ? 1 : 0; } catch (_) { return 0; } }   // counts depend on SHOW_ALL_MARKETS: old-mode counts are never reused
function mcCol() { try { const m = require('mongoose'); return m.connection && m.connection.readyState === 1 ? m.connection.collection('market_counts') : null; } catch (_) { return null; } }
function mcRemember(id, n) {
  mcDone.set(id, { n, ts: Date.now() });
  if (mcDone.size > 4000) mcDone.delete(mcDone.keys().next().value);
  const col = mcCol();
  if (col) col.updateOne({ _id: id }, { $set: { n, ts: new Date(), sa: mcMode() } }, { upsert: true }).catch(() => {});
}
if (!process.env.SAFARIBET_WORKER_RUNTIME) (function mcBoot() {          // counts survive restarts: reload the last 12h from MongoDB
  let tries = 0;
  const t = setInterval(async () => {
    if (++tries > 60) return clearInterval(t);
    const col = mcCol(); if (!col) return;
    clearInterval(t);
    try {
      const docs = await col.find({ ts: { $gt: new Date(Date.now() - 12 * 3600000) } }).toArray();
      for (const d of docs) if (d && d.n >= 1 && (d.sa || 0) === mcMode() && !mcDone.has(d._id)) mcDone.set(d._id, { n: d.n, ts: new Date(d.ts).getTime() });
    } catch (_) {}
  }, 1000);
  if (t.unref) t.unref();
})();
function mcPlayableCount(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const canOffer = require('../services/marketOffer').canOffer;
  const seen = new Set(); let n = 0;
  for (const mk of list) {
    if (!canOffer(String((mk && (mk.name || mk.label)) || ''))) continue;
    if (!(mk.selections || []).some(o => Number.isFinite(Number(o.odds)) && Number(o.odds) > 1)) continue;
    const nm = String(mk.name || mk.label || '').trim().toLowerCase();
    if (nm) { const sig = nm + '|' + (mk.selections || []).map(o => String(o && (o.name || o.key) || '').trim().toLowerCase()).sort().join('/'); if (seen.has(sig)) continue; seen.add(sig); }
    n++;
  }
  return n;
}
function mcFetchOne(id, p, force) {
  if (mcInflight.has(id)) return mcInflight.get(id);
  const job = (async () => {
    await mcAcquire();
    try {
      const d = await sofaBets.getMatchMarkets(p.providerId, p.sport, force === 'full' ? { maxAgeMs: 600000 } : force ? { maxAgeMs: 1 } : undefined);
      let n = sofaBets.cachedMarketCount(p.providerId, p.sport);
      if (!Number.isFinite(n) || n < 1) n = mcPlayableCount(d && d.markets);
      const prevK = mcDone.get(id);
      if (Number.isFinite(n) && n >= 1 && (!prevK || n >= prevK.n)) {      // a count only ever grows: a thin answer never replaces a fuller one
        mcRemember(id, n);
        if (d && Array.isArray(d.markets) && d.markets.length > 1) {
          Match.updateOne({ matchId: id, finalVerified: { $ne: true } },
            { $set: { markets: d.markets, bookmakers: d.bookmakers || [], providerMatchId: String(p.providerId), marketsRefreshedAt: new Date() } }).catch(() => {});
        }
      }
    } catch (_) { /* leave unresolved: the app asks again */ }
    finally { mcRelease(); }
  })().finally(() => mcInflight.delete(id));
  mcInflight.set(id, job);
  return job;
}
router.post('/market-counts-all', async (req, res) => {
  try {
    const ids = Array.from(new Set(Array.isArray(req.body && req.body.ids) ? req.body.ids.map(x => String(x || '')) : [])).slice(0, 10);
    const finalResults = require('../services/finalResultService');
    const counts = {}; const todo = [];
    for (const id of ids) {
      if (!id || id.length > 100) continue;
      const p = finalResults.parseSofaMatchId(id);
      if (!p || !p.providerId) continue;
      let n = sofaBets.cachedMarketCount(p.providerId, p.sport);
      if (!Number.isFinite(n) || n < 1) { const k = mcDone.get(id); if (k && Date.now() - k.ts < MC_KEEP_MS) n = k.n; }
      if (!Number.isFinite(n) || n < 1) { const k = marketCountStore.get(id); if (k && Date.now() - k.ts < COUNT_KEEP_MS) n = k.n; }
      if (Number.isFinite(n) && n >= 1) counts[id] = n; else todo.push({ id, p });
    }
    if (todo.length) {
      try {
        const docs = await Match.find({ matchId: { $in: todo.map(x => x.id) } }, { matchId: 1, 'markets.name': 1, 'markets.label': 1, 'markets.selections.odds': 1, 'markets.selections.name': 1, 'markets.selections.key': 1 }).lean();
        for (const d of docs) { const n = mcPlayableCount(d.markets); if (Number.isFinite(n) && n >= 2) { counts[d.matchId] = n; mcRemember(d.matchId, n); } }
      } catch (_) {}
    }
    // Never compete with the match feed: no upstream market fetching while the feed is cold or a queue is already backed up.
    const feedWarm = !!C.get('fixtures', FIXTURES_TTL);
    const fetchList = (feedWarm && mcWaiters.length < 8)
      ? todo.filter(x => counts[x.id] == null && Date.now() - (mcTried.get(x.id) || 0) >= MC_RETRY_MS)
      : [];
    if (fetchList.length) {
      const jobs = fetchList.map(x => {
        mcTried.set(x.id, Date.now());
        if (mcTried.size > 6000) mcTried.delete(mcTried.keys().next().value);
        return mcFetchOne(x.id, x.p);
      });
      await Promise.race([Promise.all(jobs), new Promise(r => setTimeout(r, 6000))]);
      for (const x of fetchList) { const k = mcDone.get(x.id); if (k) counts[x.id] = k.n; }
    }
    const pending = ids.filter(id => counts[id] == null);
    res.json({ success: true, counts, pending });
  } catch (e) {
    res.json({ success: true, counts: {}, pending: [] });
  }
});

// ── ALL KNOWN COUNTS IN ONE CHEAP CALL + BACKGROUND FILLER (added) ──
// GET /all-counts: { matchId: totalMarkets } for every game we know (memory only, ~15KB, ETag/304). The app paints these at once.
// The filler walks the feed's games a couple at a time (soonest first) and fetches the market list of any game without
// a count, only while the feed is warm and nothing else is busy. Counts are kept in MongoDB, so each game is fetched once.
const mcTried = new Map();   // matchId -> last attempt time
const mcFullTried = new Map();   // matchId -> last time its FULL list was pre-loaded
function mcKnown(id, p) {
  const official = sofaBets.totalMarketsOf ? sofaBets.totalMarketsOf(p.providerId) : null;   // SofaBets' own total from the fixture list
  if (Number.isFinite(official) && official >= 1) return official;
  let best = null;
  const c = sofaBets.cachedMarketCount(p.providerId, p.sport);
  if (Number.isFinite(c) && c >= 1) best = c;
  const k = mcDone.get(id); if (k && Date.now() - k.ts < MC_KEEP_MS && (best == null || k.n > best)) best = k.n;
  const o = marketCountStore.get(id); if (o && Date.now() - o.ts < COUNT_KEEP_MS && (best == null || o.n > best)) best = o.n;
  return best;
}
// A game whose market list keeps NOT coming back (404 / aborted / none published) used to be asked for again every 5 minutes
// for ever - each ask fans out ~14 requests to SofaBets. Misses now back off (see utils/missBackoff.js); one success clears it.
const { missBackoffMs } = require('../utils/missBackoff');
const mcFails = new Map();   // matchId -> consecutive asks that produced no market count
const mcRecheck = new Map();   // matchId -> { tries, last }  (thin football lists are asked again, a few times)
const MC_THIN = 40;
let mcMapCache = { ts: 0, json: '{}', etag: '' };
router.get('/all-counts', (req, res) => {
  try {
    if (Date.now() - mcMapCache.ts > 3000) {
      const finalResults = require('../services/finalResultService');
      const map = {};
      const ids = new Set((lastGoodFixtures || []).map(m => m && m.matchId).filter(Boolean));
      for (const id of mcDone.keys()) ids.add(id);
      for (const id of ids) {
        const p = finalResults.parseSofaMatchId(String(id));
        if (!p || !p.providerId) continue;
        const n = mcKnown(String(id), p);
        if (n >= 1) map[id] = n;
      }
      const json = JSON.stringify({ success: true, counts: map });
      mcMapCache = { ts: Date.now(), json, etag: 'W/"' + crypto.createHash('sha1').update(json).digest('hex') + '"' };
    }
    res.set('ETag', mcMapCache.etag); res.set('Cache-Control', 'no-cache');
    if (req.headers['if-none-match'] === mcMapCache.etag) return res.status(304).end();
    res.type('application/json').send(mcMapCache.json);
  } catch (e) { res.json({ success: true, counts: {} }); }
});
if (!process.env.SAFARIBET_WORKER_RUNTIME) (function mcFiller() {
  const finalResults = require('../services/finalResultService');
  const t = setInterval(() => {
    try {
      if (!lastGoodFixtures || !C.get('fixtures', FIXTURES_TTL)) return;                 // feed cold: leave the upstream alone
      if (sofaBets.betIsPlacing && sofaBets.betIsPlacing()) return;
      if (mcActive >= MC_CONC || mcWaiters.length) return;
      const now = Date.now();
      const cand = [];
      for (const m of lastGoodFixtures) {
        if (!m || !m.matchId || m.status === 'finished' || m.status === 'cancelled') continue;
        const id = String(m.matchId);
        const p = finalResults.parseSofaMatchId(id); if (!p || !p.providerId) continue;
        const known = mcKnown(id, p);
        const tm = m.status === 'live' ? 0 : (new Date(m.commenceTime).getTime() || now + 1e12);
        if (known != null) {
          const rc = mcRecheck.get(id) || { tries: 0, last: 0 };
          if (known >= MC_THIN || p.sport !== 'football' || rc.tries >= 3 || now - rc.last < 10 * 60000) continue;
          cand.push({ id, p, t: tm + 1e11, force: true });          // after every game that has no count at all
          continue;
        }
        if (now - (mcTried.get(id) || 0) < missBackoffMs(mcFails.get(id), tm, now)) continue;
        cand.push({ id, p, t: tm });
      }
      cand.sort((a, b) => a.t - b.t);
      for (const x of cand.slice(0, MC_CONC - mcActive)) { mcTried.set(x.id, now); if (x.force) { const rc = mcRecheck.get(x.id) || { tries: 0, last: 0 }; mcRecheck.set(x.id, { tries: rc.tries + 1, last: now }); } const job = mcFetchOne(x.id, x.p, !!x.force); if (!x.force) job.then(() => { if (mcKnown(x.id, x.p) == null) mcFails.set(x.id, (mcFails.get(x.id) || 0) + 1); else mcFails.delete(x.id); }).catch(() => {}); }
      if (mcFails.size > 6000) mcFails.delete(mcFails.keys().next().value);
      if (mcTried.size > 6000) mcTried.delete(mcTried.keys().next().value);
      // Nothing else to do: pre-load the FULL market list of the games people open most (live now, or starting within 6h; at most
      // 40, a couple at a time), so opening them shows every market at once. Kept in memory and stored in MongoDB.
      if (!cand.length && sofaBets.marketsCacheFull) {
        const pri = [];
        for (const m of lastGoodFixtures) {
          if (!m || !m.matchId || m.status === 'finished' || m.status === 'cancelled') continue;
          const id = String(m.matchId); const p = finalResults.parseSofaMatchId(id); if (!p || !p.providerId) continue;
          const t = new Date(m.commenceTime).getTime();
          if (m.status === 'live') pri.push({ id, p, t: 0 });
          else if (Number.isFinite(t) && t > now - 3 * 3600000 && t < now + 6 * 3600000) pri.push({ id, p, t });
        }
        pri.sort((a, b) => a.t - b.t);
        let started = 0;
        for (const x of pri.slice(0, 40)) {
          if (started >= MC_CONC - mcActive) break;
          if (sofaBets.marketsCacheFull(x.p.providerId, x.p.sport)) continue;
          if (now - (mcFullTried.get(x.id) || 0) < 120000) continue;
          mcFullTried.set(x.id, now); mcFetchOne(x.id, x.p, 'full'); started++;
        }
        if (mcFullTried.size > 3000) mcFullTried.delete(mcFullTried.keys().next().value);
      }
    } catch (_) {}
  }, 3000);
  if (t.unref) t.unref();
})();

// GET /api/odds/captured?team=Dresden  (read-only, no prices, no personal data)
// Was this game watched while it was live? Shows, for every stored row of a game (last 3 days), when it was last seen
// live, its last score/minute, when it left the live feed, whether the final result is confirmed, and why not.
// Without ?team= it lists the games seen live in the last 3 hours, newest first.
router.get('/captured', async (req, res) => {
  try {
    const team = String(req.query.team || '').trim().slice(0, 40);
    const since = new Date(Date.now() - 3 * 86400000);
    const iso = d => d ? new Date(d).toISOString() : null;
    const pick = r => ({
      matchId: r.matchId, game: `${r.homeTeam} vs ${r.awayTeam}`, league: r.league, kickoff: iso(r.commenceTime), status: r.status,
      seenLive: !!r.lastLiveSeenAt, lastSeenLive: iso(r.lastLiveSeenAt), lastMinute: r.lastLiveMinute != null ? r.lastLiveMinute : null,
      lastScore: r.score && r.score.home != null ? `${r.score.home}-${r.score.away}` : null,
      leftLiveFeed: iso(r.liveAbsentSince), finalConfirmed: r.finalVerified === true, finalSource: r.finalSource || null,
      halfTime: r.periodScores && r.periodScores.ht ? `${r.periodScores.ht.home}-${r.periodScores.ht.away}` : null,
      waitingBecause: r.trackerNote || null
    });
    let rows;
    if (team) {
      const rx = new RegExp(team.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      rows = await Match.find({ commenceTime: { $gte: since }, $or: [{ homeTeam: rx }, { awayTeam: rx }] }).sort({ commenceTime: -1 }).limit(12).lean();
    } else {
      rows = await Match.find({ lastLiveSeenAt: { $gte: new Date(Date.now() - 3 * 3600000) } }).sort({ lastLiveSeenAt: -1 }).limit(40).lean();
    }
    // Background worker heartbeat (written by the every-minute Cloudflare cron tick): if ageSec is large, the cron is not running.
    let heartbeat = null;
    try {
      const d = await require('mongoose').connection.collection('cron_heartbeat').findOne({ _id: 'tick' });
      if (d) {
        const ago = x => x ? Math.round((Date.now() - new Date(x).getTime()) / 1000) : null;
        heartbeat = { tickStartedSecAgo: ago(d.startedAt), tickFinishedSecAgo: ago(d.finishedAt), liveOkSecAgo: ago(d.lastLiveOkAt), settleOkSecAgo: ago(d.lastSettleOkAt),
          lastLiveError: d.lastLiveError || null, lastLiveErrorSecAgo: ago(d.lastLiveErrorAt), lastSettleError: d.lastSettleError || null, lastTick: { live: d.live, settle: d.settle, errors: d.errors || [] } };
      }
    } catch (_) {}
    res.json({ success: true, count: rows.length, now: new Date().toISOString(), heartbeat, games: rows.map(pick) });
  } catch (e) { res.json({ success: false, message: String(e && e.message || e).slice(0, 200) }); }
});

// GET /api/odds/stats-probe/<matchId> : which SofaBets endpoints carry corners / cards / events for one game (read-only, 1 run per 20s).
let probeBusyUntil = 0;
router.get('/stats-probe/:matchId', async (req, res) => {
  try {
    if (Date.now() < probeBusyUntil) return res.json({ success: false, message: 'probe ran a moment ago, wait 20 seconds' });
    const p = require('../services/finalResultService').parseSofaMatchId(String(req.params.matchId || ''));
    if (!p || !p.providerId) return res.json({ success: false, message: 'not a sofabets match id' });
    probeBusyUntil = Date.now() + 20000;
    const all = await sofaBets.probeStats(p.providerId, p.sport);
    const answered = all.filter(x => x.ok);
    res.json({ success: true, tried: all.length, answered: answered.length, withCornersOrCards: answered.filter(x => x.mentions.corner || x.mentions.card).map(x => x.url), answers: answered.slice(0, 15), failedSample: all.filter(x => !x.ok).slice(0, 6) });
  } catch (e) { res.json({ success: false, message: String(e && e.message || e).slice(0, 200) }); }
});

// GET /api/odds/market-diag-low : games whose count is still thin (under 40), with their ids to test /market-diag/<id>?fresh=1
router.get('/market-diag-low', (req, res) => {
  try {
    const fr = require('../services/finalResultService'); const out = [];
    for (const m of (lastGoodFixtures || [])) {
      if (!m || !m.matchId || m.status === 'finished') continue;
      const p = fr.parseSofaMatchId(String(m.matchId)); if (!p || p.sport !== 'football') continue;
      const n = mcKnown(String(m.matchId), p);
      if (n != null && n < MC_THIN) out.push({ id: m.matchId, game: m.homeTeam + ' v ' + m.awayTeam, league: m.league, markets: n, rechecks: (mcRecheck.get(String(m.matchId)) || {}).tries || 0 });
    }
    res.json({ success: true, thin: out.length, sample: out.slice(0, 25) });
  } catch (e) { res.json({ success: false }); }
});

// GET /api/odds/market-diag/<matchId> : where the markets of one game are lost (counts only, no prices).
router.get('/market-diag/:matchId', async (req, res) => {
  try {
    const p = require('../services/finalResultService').parseSofaMatchId(String(req.params.matchId || ''));
    if (!p || !p.providerId) return res.json({ success: false, message: 'not a sofabets match id' });
    const d = await sofaBets.getMatchMarkets(p.providerId, p.sport, req.query.fresh ? { maxAgeMs: 1 } : undefined);
    const list = (d && d.markets) || [];
    const offer = require('../services/marketOffer');
    const priced = list.filter(mk => (mk.selections || []).some(o => Number.isFinite(Number(o.odds)) && Number(o.odds) > 1));
    const offered = priced.filter(mk => offer.canOffer(String(mk.name || mk.label || '')));
    const dropped = priced.filter(mk => !offer.canOffer(String(mk.name || mk.label || ''))).map(mk => String(mk.name || mk.label || '')).slice(0, 60);
    res.json({ success: true, showAllMarkets: offer.showAll(), providerReturned: list.length, withPrice: priced.length, offeredByRules: offered.length, shownAfterDedupe: mcPlayableCount(list), sofabetsTotalMarkets: sofaBets.totalMarketsOf ? sofaBets.totalMarketsOf(p.providerId) : null, marketsWithOfficialResult: list.filter(mk => mk.providerSettled || (mk.selections || []).some(o => o && o.providerResult)).length, droppedByRulesSample: dropped });
  } catch (e) { res.json({ success: false, message: String(e && e.message || e).slice(0, 200) }); }
});


// Shared lists (the same for every customer): serialised once, ETag'd so an unchanged list costs a 304, and marked cacheable
// for a few seconds so a CDN (Cloudflare) can serve it to everyone from one copy instead of Render sending it to each phone.
function sendShared(req, res, payload, secs) {
  let json; try { json = require('../utils/edgeAlias').outText(payload); } catch (_) { json = null; }   // same id renaming res.json applies
  if (typeof json !== 'string') json = JSON.stringify(payload);
  const etag = 'W/"' + crypto.createHash('sha1').update(json).digest('hex') + '"';
  res.set('ETag', etag);
  res.set('Cache-Control', 'public, max-age=' + secs + ', s-maxage=' + secs + ', stale-while-revalidate=' + (secs * 2));
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  return res.type('application/json').send(json);
}

router.get('/featured', async (req, res) => {
  try {
    // A football game still flagged "live" 4.5h+ after kickoff is a stuck feed entry, not a live game: leave it out of
    // the homepage (display only - the database and settlement are untouched).
    const nowMs = Date.now();
    const matches = (await fixturesWithFallback()).filter(m => {
      if (m && m.status === 'live' && m.commenceTime && nowMs - new Date(m.commenceTime).getTime() > 4.5 * 3600000) return false;

      // Hide simulated/virtual competitions from public Highlights only.
      const labels = [
        m && m.competition,
        m && m.league,
        m && m.homeTeam,
        m && m.awayTeam
      ].join(' ');
      return !/\bSRL\b|simulated\s+reality|\bvirtual\b/i.test(labels);
    });
    // getFixtures() already merges today's fresh SofaBets live feed into the
    // fixture list. Do not make a second live upstream request here: that
    // duplicate request only delays the homepage response and can make a
    // perfectly healthy fixture feed look empty on a cold start.
    const live = matches.filter(m => m.status === 'live');
    const liveMap = new Map(live.map(m => [m.matchId, m]));
    // Remember every match we actually see live right now, so a brief
    // disappearance from the SofaBets live list (e.g. during halftime) doesn't look
    // like the match stopped being live — see lastKnownLiveByMatch above.
    live.forEach(m => lastKnownLiveByMatch.set(m.matchId, { data: m, lastSeenLiveAt: Date.now() }));

    const merged = matches.map(m => {
      if (liveMap.has(m.matchId)) return liveMap.get(m.matchId);
      // Not in the live list right now — but if the fixtures data hasn't
      // already told us it finished/was cancelled, and we saw it live
      // recently, keep showing that last known live state (e.g. "HT")
      // instead of silently reverting to stale/pre-match fixture data.
      if (m.status !== 'finished' && m.status !== 'cancelled') {
        const snap = lastKnownLiveByMatch.get(m.matchId);
        if (snap && (Date.now() - snap.lastSeenLiveAt) < LIVE_SNAPSHOT_MAX_AGE_MS) return snap.data;
      }
      return m;
    });
    live.forEach(m => { if (!merged.find(x => x.matchId === m.matchId)) merged.push(m); });

    const sorted = smartSort(merged).map(applyOddsPipeline).map(slimRow);   // list rows without unused/volatile fields -> smaller body and a stable ETag
    const payload = { success: true, data: sorted, count: sorted.length };
    const payloadJson = JSON.stringify(payload);   // serialised once: used for the ETag AND as the response body
    const etag = 'W/"' + crypto.createHash('sha1').update(payloadJson).digest('hex') + '"';

    res.set('ETag', etag);
    // Always revalidate with the server rather than letting the browser's own
    // HTTP cache silently serve a stale copy — the 304 short-circuit above is
    // the bandwidth optimization, not the browser cache.
    res.set('Cache-Control', 'public, max-age=5, s-maxage=5, stale-while-revalidate=10');
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }
    res.type('application/json').send(payloadJson);
  } catch (e) {
    res.status(502).json({ success: false, data: [], message: 'Match feed unavailable: ' + e.message });
  }
});

// ── BY SPORT/LEAGUE ──
router.get('/matches/:sport', async (req, res) => {
  const sport = String(req.params.sport || 'football').toLowerCase();

  try {
    const sportId = sofaBets.SPORT_IDS[sport];

    if (!Number.isFinite(Number(sportId))) {
      return res.json({ success: true, data: [], count: 0 });
    }

    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Nairobi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());

    const matches = await sofaBets.getMatchesForDate(date, {
      sport,
      sportId: Number(sportId)
    });

    const filtered = smartSort(
      (matches || []).map(m => ({
        ...m,
        sport: sport
      }))
    ).map(applyOddsPipeline);

    return sendShared(req, res, { success: true, data: filtered, count: filtered.length }, 10);
  } catch (e) {
    console.warn('[odds/matches/' + sport + '] SofaBets failed:', e.message);
    res.status(502).json({
      success: false,
      data: [],
      message: 'Sports data is temporarily unavailable. Please try again.'
    });
  }
});

// ── LIVE ──
// Always serves what the SofaBets feed currently says is live. If it says zero
// live matches, we return zero — never stale or cached data beyond LIVE_TTL.
router.get('/live', async (req, res) => {
  try {
    // Use the same direct SofaBets fixture path that powers /featured.
    // /featured is already merging today's dedicated SofaBets live feed, so
    // the Live tab must not depend on a separate cache that can momentarily
    // contain an empty snapshot.
    const all = await fixturesWithFallback();
    let live = all.filter(m => m.status === 'live');

    // Keep the dedicated live fetch as a second source only when the merged
    // fixture response contains no live matches. This avoids showing an empty
    // Live tab during a short fixture-cache transition.
    if (!live.length) {
      try {
        const directLive = await getLive();
        if (directLive.length) live = directLive;
      } catch (_) {}
    }

    live.forEach(m => lastKnownLiveByMatch.set(m.matchId, { data: m, lastSeenLiveAt: Date.now() }));
    return sendShared(req, res, { success: true, data: live.map(applyOddsPipeline), message: live.length ? null : 'No live matches' }, 5);
  } catch (e) {
    if (lastGoodLive.length) {
      return res.json({ success: true, data: lastGoodLive.map(applyOddsPipeline), message: null });
    }
    res.status(502).json({ success: false, data: [], message: 'Live data unavailable: ' + e.message });
  }
});

// ── HISTORY (old match lookup) ──
router.get('/history/:matchId', async (req, res) => {
  try {
    const m = await Match.findOne({ matchId: req.params.matchId }).lean();
    if (!m) return res.status(404).json({ success: false, message: 'Match not found' });
    res.json({ success: true, data: m });
  } catch (e) { return safeError(res, e, 'odds/history', 500, 'Failed to load match history'); }
});

// ── MATCH DETAIL WITH ALL MARKETS ──
// ── WARM MARKETS ──
// The homepage tells us which games are on screen; we start fetching their full
// markets in the background (fire-and-forget) so they are ready before a tap.
const warmLimiter = require('express-rate-limit')({
  windowMs: 60 * 1000, max: 90,
  message: { success: false, message: 'Too many requests' }
});
router.post('/warm', warmLimiter, express.json({ limit: '4kb' }), (req, res) => {
  try {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.slice(0, 12) : [];
    let queued = 0;
    // ids arrive in on-screen order; each one goes to the FRONT of the queue, so iterate backwards to keep the
    // first (topmost visible) game first in line. Jobs not started within 30s are dropped (customer scrolled on).
    for (const matchId of ids.slice().reverse()) {
      const parsed = parseSofaMatchId(matchId);
      if (!parsed || !parsed.providerId) continue;
      const ok = sofaBets.queueWarmMarkets(parsed.providerId, parsed.sport, d => {
        // keep a durable copy so the next visit (even after a restart) is instant
        Match.updateOne(
          { matchId: String(matchId), finalVerified: { $ne: true } },
          { $set: { markets: d.markets, bookmakers: d.bookmakers || [], providerMatchId: String(parsed.providerId), marketsRefreshedAt: new Date() } }
        ).catch(() => {});
      }, parsed.isLive ? 60000 : undefined, { front: true, expireMs: 30000 });
      if (ok) queued++;
    }
    res.json({ success: true, queued });
  } catch (e) { res.json({ success: true, queued: 0 }); }
});

// A match page must open in under ~3s no matter how slow SofaBets is. Anything
// that has to hit the provider is raced against this deadline; on timeout we
// answer with what we already have (flagged marketsPending) while the provider
// call keeps running and fills its cache, so the page's quiet re-poll gets the
// full catalogue instantly.
const MATCH_DEADLINE_MS = 1800;
const DEADLINE = Symbol('deadline');
// Full market list for an already-known fixture: the page paints instantly from
// the summary it already has, so it is better to wait a little longer here than
// to bounce the customer into slow 'pending' polling. Stays under the page's 7s cap.
const MARKETS_DEADLINE_MS = Number(process.env.MARKETS_DEADLINE_MS || 1200);
// Background market fetches started for games we could already answer from MongoDB (key -> { ts, done }).
const bgMarketFetch = new Map();
const raceDeadline = (p, ms = MATCH_DEADLINE_MS) =>
  Promise.race([p, new Promise(r => setTimeout(() => r(DEADLINE), ms))]);

router.get('/match/:matchId', async (req, res) => {
  // Stage timings (ms) so a slow open can be blamed on the right layer:
  // db = Mongo lookup, resolve = finding the fixture, provider = SofaBets markets
  // (src says whether it came from memory cache or a live provider call),
  // live = live-score lookup, build = turning markets into the response.
  const T0 = process.hrtime.bigint();
  const lap = () => Number((process.hrtime.bigint() - T0) / 1000000n);
  const timings = { db: 0, resolve: 0, provider: 0, live: 0, build: 0, total: 0, src: 'db' };
  try {
    let marketsTimedOut = false;
    let resolveTimedOut = false;
    let bgPending = false;
    let m = await Match.findOne({ matchId: req.params.matchId }).lean();
    timings.db = lap();

    // SofaBets live IDs are authoritative provider identities. Resolve the
    // exact fixture via the shared resolver, which checks both the live feed
    // and the prematch catalogue (in the right order) rather than assuming
    // liveness from the id string — the main football pipeline's ids never
    // carry a live/upcoming marker, so a fixture that kicked off after the
    // page loaded must still be checked against the live feed before this
    // gives up. Never substitute a DB fixture or a first/nearest/team-name
    // match.
    if (!m && String(req.params.matchId).startsWith('sofabets_')) {
      const parsed = parseSofaMatchId(req.params.matchId);
      if (parsed && parsed.providerId) {
        const { isLive: isLiveId, sport, providerId } = parsed;

        // 1) Instant: the server already holds every game it lists in memory.
        let idx = null;
        try { idx = require('./sports').lookupIndexedMatch(req.params.matchId); } catch (_) {}
        if (idx && idx.homeTeam && idx.awayTeam) {
          const mk = Array.isArray(idx.markets) ? idx.markets : [];
          m = {
            matchId: req.params.matchId,
            sport,
            league: idx.league || sport,
            homeTeam: idx.homeTeam,
            awayTeam: idx.awayTeam,
            commenceTime: idx.commenceTime ? new Date(idx.commenceTime) : new Date(),
            status: idx.status || 'upcoming',
            odds: {
              home: Number(idx.odds?.home) || null,
              draw: Number(idx.odds?.draw) || null,
              away: Number(idx.odds?.away) || null,
              updatedAt: new Date()
            },
            hasOdds: !!idx.hasOdds,
            score: {
              home: idx.score?.home ?? null,
              away: idx.score?.away ?? null,
              minute: idx.score?.minute ?? null,
              period: idx.score?.period || null,
              clockSec: idx.score?.clockSec ?? null,
              clockRunning: idx.score?.clockRunning ?? null,
              clockAt: idx.score?.clockAt ?? null
            },
            markets: mk,
            bookmakers: idx.bookmakers || [],
            providerOdds: idx.providerOdds || null,
            providerSource: 'sofabets',
            realOddsSource: 'SofaBets',
            providerMatchId: String(providerId),
            marketsRefreshedAt: mk.length > 1 ? new Date() : null
          };
          Match.findOneAndUpdate({ matchId: req.params.matchId }, { $set: m }, { upsert: true })
            .catch(err => console.warn('[odds/match] failed to persist indexed match:', err.message));
        }

        // 2) Not indexed: ask the provider, but never wait past the deadline.
        let direct = null;
        if (!m) {
          const lookup = sofaBets.resolveExactFixture(providerId, sport, {
            rich: req.query.rich === '1',
            preferLive: isLiveId
          }).catch(() => null);
          const got = await raceDeadline(lookup);
          if (got === DEADLINE) resolveTimedOut = true; else direct = got;
        }

        const directIsLive = direct && ['IN_PLAY', 'LIVE', 'PAUSED'].includes(String(direct.status || '').toUpperCase());

        if (direct && String(direct.providerMatchId) === String(providerId) &&
            direct.homeTeam && direct.awayTeam) {
          m = {
            matchId: req.params.matchId,
            sport,
            league: direct.competition || sport,
            homeTeam: direct.homeTeam,
            awayTeam: direct.awayTeam,
            commenceTime: direct.utcDate ? new Date(direct.utcDate) : new Date(),
            status: directIsLive ? 'live' : 'upcoming',
            odds: {
              home: Number(direct.odds?.homeWin) || null,
              draw: Number(direct.odds?.draw) || null,
              away: Number(direct.odds?.awayWin) || null,
              updatedAt: new Date()
            },
            hasOdds: !!direct.odds,
            score: {
              home: direct.score?.fullTime?.home ?? null,
              away: direct.score?.fullTime?.away ?? null,
              minute: direct.minute ?? null,
              period: direct.status || null,
              clockSec: direct.liveClockSec ?? null,
              clockRunning: direct.clockRunning ?? null,
              clockAt: direct.liveClockAt ?? null
            },
            markets: direct.markets || [],
            bookmakers: direct.bookmakers || [],
            providerOdds: direct.odds || null,
            providerSource: 'sofabets',
            realOddsSource: 'SofaBets',
            providerMatchId: String(direct.providerMatchId),
            marketsRefreshedAt: (Array.isArray(direct.markets) && direct.markets.length > 1) ? new Date() : null
          };
          // Persist so this fixture can be found instantly next time (by this
          // route, by bet placement, or by any other viewer) instead of
          // re-running the full external SofaBets search from scratch on
          // every single request for it.
          Match.findOneAndUpdate(
            { matchId: req.params.matchId },
            { $set: m },
            { upsert: true }
          ).catch(err => console.warn('[odds/match] failed to persist resolved match:', err.message));
        }
      }
    }

    // When More Markets requests rich=1, refresh the persisted SofaBets
    // match from the provider so MongoDB's primary-market snapshot cannot
    // hide SofaBets' full native market catalogue.
    //
    // MARKETS_FRESH_MS: if this exact fixture's rich catalogue was already
    // fetched within this window, skip the external SofaBets search
    // entirely and serve straight from MongoDB. That search can loop through
    // many pages across several hosts, so repeating it on every click/bet is
    // what made this feel slow — most of the time the data hasn't changed
    // since the last click seconds ago anyway.
    timings.resolve = lap() - timings.db;
    const MARKETS_FRESH_MS = 20000;
    const marketsAlreadyFresh = m && m.marketsRefreshedAt &&
      (Date.now() - new Date(m.marketsRefreshedAt).getTime()) < MARKETS_FRESH_MS &&
      Array.isArray(m.markets) && m.markets.length > 1;

    if (m && req.query.rich === '1' && !marketsAlreadyFresh && String(req.params.matchId).startsWith('sofabets_')) {
      const parsed = parseSofaMatchId(req.params.matchId);
      if (parsed && parsed.providerId) {
        const { isLive: isLiveId, sport, providerId } = parsed;
        try {
          // FAST PATH: the fixture is already known (it is in MongoDB), so there
          // is no need to re-resolve it by crawling the provider's catalogue.
          // Ask for just this exact fixture's markets (every candidate payload
          // is checked against the exact provider id inside getMatchMarkets)
          // and, in parallel, whether it is live right now (cached live feed).
          const memAge = sofaBets.marketsCacheAge ? sofaBets.marketsCacheAge(providerId, sport) : Infinity;
          timings.src = memAge < Infinity ? 'memory' : 'provider';
          const tP = lap();
          const marketsP = sofaBets.getMatchMarkets(providerId, sport).catch(() => null);
          const liveP = sofaBets.getLiveMatchById(providerId, sport, { rich: false }).catch(() => null);
          // STORED-FIRST: not live, nothing in memory, but MongoDB already holds this game's markets ->
          // answer with them NOW (no provider wait at all) and refresh in the background.
          const storedCount = Array.isArray(m.markets) ? m.markets.length : 0;
          const skipWait = memAge === Infinity && storedCount > 1 && !(isLiveId || m.status === 'live');
          if (skipWait) {
            const bgKey = String(sport) + ':' + String(providerId);
            let st = bgMarketFetch.get(bgKey);
            if (!st || (st.done && Date.now() - st.ts > 30000)) {
              st = { ts: Date.now(), done: false };
              bgMarketFetch.set(bgKey, st);
              if (bgMarketFetch.size > 500) bgMarketFetch.delete(bgMarketFetch.keys().next().value);
              marketsP.then(d => {
                if (d && Array.isArray(d.markets) && d.markets.length >= storedCount) {
                  return Match.findOneAndUpdate(
                    { matchId: req.params.matchId, finalVerified: { $ne: true } },
                    { $set: { markets: d.markets, bookmakers: d.bookmakers || [], providerMatchId: String(providerId), marketsRefreshedAt: new Date() } }
                  );
                }
              }).catch(() => {}).finally(() => { st.done = true; });
            }
            bgPending = !st.done;
            timings.src = 'stored';
          }
          // The live-score lookup only matters for games already live, and never
          // delays the markets by more than 350ms.
          const wantLive = isLiveId || m.status === 'live';
          if (!wantLive) liveP.catch(() => {});
          const [racedMarkets, racedLive] = await Promise.all([
            skipWait ? Promise.resolve(DEADLINE) : raceDeadline(marketsP, MARKETS_DEADLINE_MS),
            wantLive ? raceDeadline(liveP, 350) : Promise.resolve(null)
          ]);
          timings.provider = lap() - tP;
          let details = null, liveNow = null;
          if (racedMarkets === DEADLINE) { if (!skipWait) { marketsTimedOut = true; timings.src = 'timeout'; } marketsP.catch(() => {}); }
          else details = racedMarkets;
          liveNow = racedLive === DEADLINE ? null : racedLive;
          const liveIsExact = liveNow && String(liveNow.providerMatchId) === String(providerId);
          const haveRich = details && Array.isArray(details.markets) && details.markets.length > 0;

          if (haveRich) {
            const known = Array.isArray(m.markets) ? m.markets.length : 0;
            if (details.markets.length >= known) {
              m.markets = details.markets;
              m.bookmakers = details.bookmakers || m.bookmakers || [];
            }
            m.providerMatchId = String(providerId);
            m.marketsRefreshedAt = new Date();
          }
          if (liveIsExact) {
            m.status = 'live';
            m.score = {
              home: liveNow.score?.fullTime?.home ?? m.score?.home ?? null,
              away: liveNow.score?.fullTime?.away ?? m.score?.away ?? null,
              minute: liveNow.minute ?? m.score?.minute ?? null,
              period: liveNow.status || m.score?.period || null,
              // This rebuild used to drop the clock, which made the live panel vanish as soon as the markets arrived
              clockSec: liveNow.liveClockSec ?? null,
              clockRunning: liveNow.clockRunning ?? null,
              clockAt: liveNow.liveClockAt ?? null
            };
            if (liveNow.odds) m.providerOdds = liveNow.odds;
          }
          if (haveRich) {
            console.log(`[odds/match] rich SofaBets refresh ${providerId}: ${m.markets.length} markets`);
            // Persist without blocking the response.
            Match.findOneAndUpdate(
              { matchId: req.params.matchId, finalVerified: { $ne: true } },
              { $set: { markets: m.markets, bookmakers: m.bookmakers || [], providerMatchId: String(providerId), marketsRefreshedAt: m.marketsRefreshedAt } }
            ).catch(err => console.warn('[odds/match] failed to persist rich markets:', err.message));
          }
        } catch (err) {
          console.warn('[odds/match] rich SofaBets refresh failed:', err.message);
        }
      }
    }

    if (!m && resolveTimedOut) {
      return res.status(202).json({ success: false, pending: true, message: 'Loading match…' });
    }
    if (!m) {
      // Not found yet (index still building / provider slow). Say "pending" so the
      // page keeps retrying instead of showing a dead end, and start fetching the
      // markets now so they are ready on the next poll.
      const pp = String(req.params.matchId).startsWith('sofabets_') ? parseSofaMatchId(req.params.matchId) : null;
      if (pp && pp.providerId) { try { sofaBets.queueWarmMarkets(pp.providerId, pp.sport, null, 1000); } catch (_) {} return res.status(202).json({ success: false, pending: true, message: 'Loading match…' }); }
      return res.status(404).json({ success: false, message: 'Market is currently unavailable. Please try again.' });
    }

    // SafariBet builds its own markets from the 1X2 odds already on the match.
    // No extra SofaBets market request is made, so opening a match is immediate
    // and the prices always come from data SafariBet already has.
    //
    // Deduped by display name as a final safety net: MongoDB may still hold a
    // duplicate pair of same-named markets (e.g. two "Match Result" entries
    // under different provider keys) persisted before this dedup existed
    // upstream — this ensures the customer never sees that regardless of how
    // old the stored record is.
    const rawProviderMarkets =
      Array.isArray(m.markets) && m.markets.length
        ? m.markets
        : (Array.isArray(m.providerOdds?.markets) ? m.providerOdds.markets : []);
    const seenMarketNames = new Set();
    const providerMarkets = rawProviderMarkets.filter(mk => {
      const nameKey0 = String(mk?.name || '').trim().toLowerCase();
      if (!nameKey0) return true; // keep unnamed entries rather than silently dropping them
      const nameKey = nameKey0 + '|' + (mk.selections || []).map(o => String(o && (o.name || o.key) || '').trim().toLowerCase()).sort().join('/');   // same name AND same selections = a real duplicate
      if (seenMarketNames.has(nameKey)) return false;
      seenMarketNames.add(nameKey);
      return true;
    });

    const { resolveOdds, isPickSuspended, isMarketSuspended, REAL_MARKETS } = require('../services/marketResolver');

    // Provider-native markets are the source of truth for the More markets
    // page. They are intentionally kept separate from SafariBet's legacy
    // synthetic market resolver so we never invent bookmaker prices.
    const marketRules = require('../services/marketRules');
    const usedSbKeys = new Map();
    const sbUniqueKey = (mk, index) => {
      const base = 'sb:' + String(mk.key || ('market_' + index));
      const n = usedSbKeys.get(base) || 0; usedSbKeys.set(base, n + 1);
      return n ? base + '#' + n : base;
    };
    const richMarkets = providerMarkets.map((mk, index) => {
      // Only markets the server can actually settle are offered (no corners / cards / scoring types ...): a market
      // that can never be graded would end in a refund instead of a win or a loss.
      if (!require('../services/marketOffer').canOffer(String(mk.name || mk.label || ''))) return null;
      const options = (mk.selections || [])
        .filter(o => Number.isFinite(Number(o.odds)) && Number(o.odds) > 1)
        .map(o => ({
          pick: String(o.key),
          odds: Number(o.odds),
          pickLabel: String(o.name || o.key),
          providerSelectionId: o.id != null ? String(o.id) : null,
          providerSelectionKey: o.key != null ? String(o.key) : null,
          bettable: !(o.suspended || mk.suspended),     // locked/suspended by the provider: shown, but not bettable
          providerMarket: true
        }));
      if (!options.length) return null;
      return {
        market: sbUniqueKey(mk, index),
        providerMarketId: mk.id != null ? String(mk.id) : null,
        providerMarketKey: mk.key != null ? String(mk.key) : null,
        label: String(mk.name || 'Market'),
        isSynthetic: false,
        providerMarket: true,
        bookmaker: mk.bookmaker || 'SofaBets',
        hasSuspendedPick: options.some(o => !o.bettable),
        wholeMarketSuspended: options.every(o => !o.bettable),
        options
      };
    }).filter(Boolean);

    const MARKETS = [
      { market: '1x2',      label: '1X2 / Winner',        picks: ['home','draw','away'] },
      { market: 'dc',       label: 'Double Chance',       picks: ['dc_1x','dc_x2','dc_12'] },
      { market: 'dnb',      label: 'Draw No Bet',         picks: ['dnb_home','dnb_away'] },
      { market: 'handicap', label: 'Handicap',            picks: ['handicap_home','handicap_away'] },
      { market: 'ou25',     label: 'Over/Under 2.5',      picks: ['over25','under25'] },
      { market: 'btts',     label: 'Both Teams to Score', picks: ['btts','btts_no'] }
    ];

    const legacyMarkets = MARKETS.map(def => {
      let anySuspended = false;
      const options = def.picks.map(pick => {
        const reason = require('../services/marketResolver').getSuspensionReason(m, def.market, pick);
        if (reason) { anySuspended = true; return { pick, suspended: true, reason }; }
        const resolved = resolveOdds(m, def.market, pick);
        if (!resolved) return null;
        return { pick, odds: resolved.odds, bettable: true };
      }).filter(Boolean);
      if (!options.length) return null;
      return {
        market: def.market,
        label: def.label,
        isSynthetic: !REAL_MARKETS.has(def.market),
        hasSuspendedPick: anySuspended,
        wholeMarketSuspended: isMarketSuspended(m, def.market),
        options
      };
    }).filter(Boolean);

    // When SofaBets supplied its real catalogue, show that catalogue only.
    // Otherwise retain the existing SafariBet markets as a safe fallback.
    const markets = richMarkets.length ? richMarkets : legacyMarkets;
    rememberCount(req.params.matchId, richMarkets.length);      // opening a game also teaches the home list its exact total

    // Attach active odds boosts only to SafariBet-native markets.
    const OddsBoost = require('../models/OddsBoost');
    const boosts = await OddsBoost.find({
      matchId: req.params.matchId, active: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }]
    }).lean();
    for (const boost of boosts) {
      const mk = markets.find(x => x.market === boost.market);
      if (!mk) continue;
      const opt = mk.options.find(o => o.pick === boost.pick);
      if (opt) { opt.boostedOdds = boost.boostedOdds; opt.maxQualifyingStake = boost.maxQualifyingStake; }
    }

    const marketsPending = ((marketsTimedOut || resolveTimedOut) && richMarkets.length <= 1) || bgPending;
    timings.total = lap();
    timings.build = Math.max(0, timings.total - timings.db - timings.resolve - timings.provider);
    res.set('Cache-Control', 'no-store');
    res.set('Server-Timing', `db;dur=${timings.db}, resolve;dur=${timings.resolve}, provider;dur=${timings.provider};desc="${timings.src}", build;dur=${timings.build}, total;dur=${timings.total}`);
    if (timings.total > 1500) console.warn(`[odds/match] slow ${req.params.matchId} total=${timings.total}ms db=${timings.db} resolve=${timings.resolve} provider=${timings.provider}(${timings.src}) build=${timings.build}`);
    res.json({ success: true, data: { ...m, markets, marketsPending, fetchedAt: Date.now(), timings } });
  } catch (e) { return safeError(res, e, 'odds/match', 500, 'Failed to load match'); }
});

// ── CACHE CLEAR ──
router.get('/bandwidth', requireAdmin, (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ success: true, data: require('../utils/bandwidthMeter').snapshot() }); });
router.post('/cache/clear', requireAdmin, (req, res) => {
  Object.keys(cache).forEach(k => delete cache[k]);
  res.json({ success: true, message: 'Cache cleared' });
});

// ── DEBUG ──
router.get('/debug', async (req, res) => {
  const r = {
    time: new Date().toISOString(),
    source: 'Juan Football API (single source of truth)',
    JUANAI_URL: process.env.JUANAI_URL || 'https://your-juanai-domain.com',
    JUANAI_API_KEY: process.env.JUANAI_API_KEY ? `✅ SET (${process.env.JUANAI_API_KEY.slice(0,10)}...)` : '❌ NOT SET',
    tests: {}
  };
  try {
    const fixtures = await getFixtures(3);
    r.tests.fixtures = `✅ ${fixtures.length} matches`;
    r.tests.fixtures_sample = fixtures.slice(0, 3).map(m => `${m.homeTeam} vs ${m.awayTeam} | odds: ${m.hasOdds ? `${m.odds.home}/${m.odds.draw}/${m.odds.away}` : 'unavailable'}`);
  } catch (e) { r.tests.fixtures = `❌ ${e?.response?.status || ''} ${e.message}`; }
  try {
    const live = await getLive();
    r.tests.live = `✅ ${live.length} matches`;
    r.tests.live_sample = live.slice(0, 3).map(m => `${m.homeTeam} ${m.score?.home}-${m.score?.away} ${m.awayTeam} (${m.score?.minute || 0}')`);
  } catch (e) { r.tests.live = `❌ ${e?.response?.status || ''} ${e.message}`; }
  res.json(r);
});

// deduplicateMatches stub — no longer needed with a single source
async function deduplicateMatches() { return 0; }

module.exports = router;
module.exports.deduplicateMatches = deduplicateMatches;
module.exports.applyOddsPipeline = applyOddsPipeline;
