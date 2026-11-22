const express = require('express');
const { getFixtures, getLastFixtures } = require('../engine/apifootball');
const sofaBets = require('../providers/sofaBetsProvider');
const { slimList } = require('../utils/listSlim');
const router = express.Router();
// While a customer is placing a bet, background refreshes stand aside (they only skip one tick; the next one catches up).
const betBusy = () => { try { return sofaBets.betIsPlacing(); } catch (e) { return false; } };

const cache = {};
const C = {
  get:(k,ttl)=>{const c=cache[k];return(c&&Date.now()-c.ts<ttl)?c.data:null;},
  set:(k,d)=>{cache[k]={data:d,ts:Date.now()};},
  age:(k)=>cache[k] ? Date.now()-cache[k].ts : Infinity,
  ts:(k)=>cache[k] ? cache[k].ts : 0
};

const TWO_WAY = new Set(['tennis','tabletennis','basketball','volleyball','cricket','hockeyus']);
const SPORT_CONFIG = {
  basketball: { label:'Basketball', icon:'🏀' },
  tennis:     { label:'Tennis',     icon:'🎾' },
  cricket:    { label:'Cricket',    icon:'🏏' },
  rugby:      { label:'Rugby',      icon:'🏉' },
  hockey:     { label:'Ice Hockey', icon:'🏒' },
  tabletennis:{ label:'Table Tennis', icon:'🏓' },
  volleyball: { label:'Volleyball', icon:'🏐' },
  handball:   { label:'Handball',   icon:'🤾' }
};

// SofaBets is now the source for these sports too. Keep the tab list local so
// opening the homepage never waits on JuanAi just to discover sport tabs.
router.get('/tabs', async (req, res) => {
  const tabs = [
    { key:'featured', label:'Highlights', icon:'⭐', available:true },
    { key:'live',     label:'Live',       icon:'🔴', available:true },
    { key:'football', label:'Football',   icon:'⚽', available:true },
    ...Object.entries(SPORT_CONFIG).map(([key,v]) => ({ key, ...v, available:true }))
  ];
  res.json({ success:true, data:tabs });
});

// Football is served from memory, exactly like the other sports. The odds route's warmer already refreshes
// the football fixtures every few seconds and stores them via getFixtures(); this endpoint reads that copy
// (any age) instantly and refreshes in the background. Only a true cold start has to wait for the crawl, and
// concurrent requests share ONE crawl instead of each starting their own.
let footballInflight = null;
function refreshFootballFeed() {
  if (footballInflight) return footballInflight;
  footballInflight = (async () => {
    try { const m = await getFixtures(7); C.set('football', m); return m; }
    finally { footballInflight = null; }
  })();
  return footballInflight;
}
function footballForClient(list) {
  let pipe = null;
  try { pipe = require('./odds').applyOddsPipeline; } catch (_) {}

  // Hide simulated/virtual competitions from the public Football listing only.
  // Keep the original provider feed intact for betting and settlement.
  const realFixtures = (Array.isArray(list) ? list : []).filter(match => {
    const league = String(match && (match.competition || match.league) || '');
    return !/\bSRL\b|simulated\s+reality|\bvirtual\b/i.test(league);
  });

  // Apply the existing odds rules to the remaining fixtures.
  return slimList(pipe ? realFixtures.map(pipe) : realFixtures);
}
router.get('/football', async (req, res) => {
  try {
    const fresh = C.get('football', 20000);
    if (fresh) return res.json({ success:true, data:footballForClient(fresh), count:fresh.length });

    const last = getLastFixtures();
    const stored = (cache.football && cache.football.data) || null;
    const ready = (last.data && last.data.length) ? last.data : (stored && stored.length ? stored : null);
    if (ready) {
      if (Date.now() - Math.max(last.ts || 0, (cache.football && cache.football.ts) || 0) > 20000) refreshFootballFeed().catch(() => {});
      return res.json({ success:true, data:footballForClient(ready), count:ready.length, cached:true });
    }
    const m = await refreshFootballFeed();
    res.json({ success:true, data:footballForClient(m), count:m.length });
  } catch(e) {
    console.error('[sports/football]', e.message);
    res.status(502).json({ success:false, data:[], message:'Failed to load football fixtures' });
  }
});
// Keep football warm so even the first visitor after a quiet period gets it from memory.
if (!process.env.SAFARIBET_WORKER_RUNTIME) {
  setTimeout(() => { refreshFootballFeed().catch(() => {}); }, 1500);
  setInterval(() => { if (betBusy()) return; refreshFootballFeed().catch(() => {}); }, 15000).unref();
}

function normalizeSofaSportMatch(m, sport) {
  const cfg = SPORT_CONFIG[sport];
  if (!m || !cfg) return null;
  const o = m.odds || m.providerOdds || {};
  const home = Number(o.homeWin);
  const away = Number(o.awayWin);
  const draw = Number(o.draw);
  const hasOdds = Number.isFinite(home) && home > 1 && Number.isFinite(away) && away > 1;
  const status = String(m.status || '').toUpperCase();
  return {
    matchId: `sofabets_${sport}_${m.providerMatchId}`,
    sport,
    sportIcon: cfg.icon,
    league: m.competition || cfg.label,
    leagueKey: sport,
    homeTeam: m.homeTeam,
    awayTeam: m.awayTeam,
    commenceTime: m.utcDate ? new Date(m.utcDate) : null,
    status: ['IN_PLAY','LIVE','PAUSED','1H','2H','HT','Q1','Q2','Q3','Q4','SET1','SET2','SET3'].includes(status) ? 'live' :
      ['FINISHED','FT','COMPLETED','ENDED'].includes(status) ? 'finished' : 'upcoming',
    hasOdds,
    odds: {
      home: hasOdds ? +home.toFixed(2) : null,
      draw: !TWO_WAY.has(sport) && Number.isFinite(draw) && draw > 1 ? +draw.toFixed(2) : null,
      away: hasOdds ? +away.toFixed(2) : null,
      updatedAt: new Date()
    },
    twoWay: TWO_WAY.has(sport),
    providerOdds: o,
    markets: m.markets || [],
    score: m.score || null,
    source: 'sofabets',
    oddsSource: m.oddsSource || 'sofabets',
    realOddsSource: m.realOddsSource || 'SofaBets',
    isRealMarketOdds: !!m.isRealMarketOdds,
    fetchedAt: new Date()
  };
}


function sportBadge(sport) {
  if (sport === 'football') return { label:'Football', icon:'⚽' };
  return SPORT_CONFIG[sport] || { label:String(sport || 'Sport'), icon:'🏆' };
}

// Live is one mixed feed. The cache is continuously warmed in the background
// so opening Live never waits for SofaBets.
const LIVE_CACHE_KEY = 'sofa_live_all';
const LIVE_SLIM_KEY = 'sofa_live_slim';
let liveRefreshInFlight = false;

function buildLiveMatches(sport, matches) {
  const badge = sportBadge(sport);

  return (matches || []).filter(m => {
    const st = String(m?.status || '').toUpperCase();
    return [
      'IN_PLAY','LIVE','PAUSED',
      '1H','2H','HT','ET','P','BT',
      'Q1','Q2','Q3','Q4',
      'SET1','SET2','SET3','SET4','SET5'
    ].includes(st);
  }).map(m => {
    const o = m.odds || m.providerOdds || {};
    const home = Number(o.homeWin);
    const away = Number(o.awayWin);
    const draw = Number(o.draw);
    const hasOdds =
      Number.isFinite(home) && home > 1 &&
      Number.isFinite(away) && away > 1;

    const s = m.score?.fullTime || m.score || {};

    return {
      matchId: `sofabets_live_${sport}_${m.providerMatchId}`,
      sport,
      sportIcon: badge.icon,
      sportLabel: badge.label,
      league: m.competition || badge.label,
      homeTeam: m.homeTeam,
      awayTeam: m.awayTeam,
      commenceTime: m.utcDate ? new Date(m.utcDate) : null,
      status: 'live',
      hasOdds,
      odds: {
        home: hasOdds ? +home.toFixed(2) : null,
        draw: !TWO_WAY.has(sport) && Number.isFinite(draw) && draw > 1 ? +draw.toFixed(2) : null,
        away: hasOdds ? +away.toFixed(2) : null,
        updatedAt: new Date()
      },
      twoWay: TWO_WAY.has(sport),
      providerOdds: o,
      markets: m.markets || [],
      score: {
        home: s.home ?? null,
        away: s.away ?? null,
        minute: m.minute ?? m.score?.minute ?? null,
        minuteIsEstimated: !!m.minuteIsEstimated,
        period: m.status || null,
        periodLabel: m.periodText || m.statusRaw || null,
        clockSec: m.liveClockSec ?? null,
        clockRunning: m.clockRunning ?? null,
        clockAt: m.liveClockAt ?? null
      },
      source: 'sofabets',
      oddsSource: m.oddsSource || 'SofaBets',
      realOddsSource: m.realOddsSource || 'SofaBets',
      isRealMarketOdds: !!m.isRealMarketOdds,
      fetchedAt: new Date()
    };
  });
}

function saveLiveCache(matches) {
  const seen = new Set();

  const clean = (matches || [])
    .filter(m =>
      m.homeTeam &&
      m.awayTeam &&
      !seen.has(m.matchId) &&
      seen.add(m.matchId)
    )
    .sort((a, b) =>
      new Date(a.commenceTime || 0) -
      new Date(b.commenceTime || 0)
    );

  C.set(LIVE_CACHE_KEY, clean);
  // The list cards never use the full market lists (the match page loads those itself), and they are most of the bytes:
  // the list answer is sent without them so 90+ games arrive in a fraction of the time.
  C.set(LIVE_SLIM_KEY, clean.map(m => { const { markets, ...rest } = m; return rest; }));
  return clean;
}

// One shared refresh at a time. Customer requests may trigger a refresh, but must not
// fan out a full all-sports provider refresh on every request. The cooldown applies
// across completed refreshes as well as concurrent ones.
let liveRefreshPromise = null;
let liveRefreshStartedAt = 0;
const LIVE_REFRESH_COOLDOWN_MS = 10000;
function refreshLiveCache() {
  if (liveRefreshPromise) return liveRefreshPromise;
  const now = Date.now();
  if (now - liveRefreshStartedAt < LIVE_REFRESH_COOLDOWN_MS) return Promise.resolve();
  liveRefreshStartedAt = now;
  liveRefreshPromise = refreshLiveCacheInner().finally(() => { liveRefreshPromise = null; });
  return liveRefreshPromise;
}
const LIVE_FRESH_MS = 30000;
// Age of the live snapshot, counting a refresh ATTEMPT that failed as 'recent' so an outage does not make every request wait 3s.
function liveSnapshotAge() { return Math.min(C.age(LIVE_CACHE_KEY), liveStatus.lastAttemptAt ? Date.now() - liveStatus.lastAttemptAt : Infinity); }
// Live games must not vanish because the provider hiccuped. Every game seen live is remembered per sport:
//  - a sport whose fetch FAILED keeps its last known live games (for up to LIVE_FAIL_KEEP_MS);
//  - a game that merely dropped out of a SUCCESSFUL answer (halftime, a provider blip) stays for LIVE_GRACE_MS.
// Only after that does it leave the Live tab, so a finished game still disappears within about 90 seconds.
// A game the feed still calls "live" many hours after its kickoff is a stuck/ghost entry (postponed, abandoned or
// never closed by the provider), not a real live game. It is hidden from the Live tab; nothing in the database
// or settlement is touched. Cricket is exempt (a match can run for days).
const STUCK_LIVE_MS = { football: 4.5, basketball: 5, hockey: 5, rugby: 5, handball: 5, volleyball: 5, tabletennis: 5, tennis: 10 };
function isStuckLive(sport, m) {
  const hrs = STUCK_LIVE_MS[sport];
  if (!hrs || !m || !m.commenceTime) return false;
  const t = new Date(m.commenceTime).getTime();
  return Number.isFinite(t) && Date.now() - t > hrs * 3600000;
}
const liveSeenBySport = new Map();            // sport -> Map(matchId -> { m, ts })
const LIVE_GRACE_MS = 90000;
const LIVE_FAIL_KEEP_MS = 600000;           // a sport whose provider call is FAILING keeps its last complete list up to 10 min while we keep retrying
const LIVE_FETCH_CONCURRENCY = 3;           // sports are asked 3 at a time: 9 parallel multi-page calls were tripping the provider's rate limit
const liveStatus = { lastOkAt: 0, lastAttemptAt: 0, failedSports: [], bySport: {} };
async function refreshLiveCacheInner() {
  if (liveRefreshInFlight) return;

  liveRefreshInFlight = true;

  try {
    const sports = [
      'football',
      ...Object.keys(SPORT_CONFIG)
    ].filter((sport, i, arr) => arr.indexOf(sport) === i);

    // strict: a provider FAILURE throws (ok:false -> the last complete list for that sport is kept) instead of
    // arriving as an empty list that would be read as "nothing is live".
    const fetchOne = async sport => {
      try {
        const raw = await sofaBets.getLiveFixtures(sport, { strict: true });
        return { sport, ok: true, list: buildLiveMatches(sport, raw) };
      } catch (e) {
        console.warn(`[sports/live/${sport}]`, e.message);
        return { sport, ok: false, list: [] };
      }
    };
    const parts = new Array(sports.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(LIVE_FETCH_CONCURRENCY, sports.length) }, async () => {
      while (next < sports.length) { const i = next++; parts[i] = await fetchOne(sports[i]); }
    }));
    liveStatus.lastAttemptAt = Date.now();

    const now = Date.now();
    const all = [];
    for (const part of parts) {
      let seen = liveSeenBySport.get(part.sport);
      if (!seen) { seen = new Map(); liveSeenBySport.set(part.sport, seen); }
      if (part.ok) for (const m of part.list) if (m && m.matchId && !isStuckLive(part.sport, m)) seen.set(m.matchId, { m, ts: now });
      const keepMs = part.ok ? LIVE_GRACE_MS : LIVE_FAIL_KEEP_MS;
      for (const [id, e] of seen) {
        if (now - e.ts > keepMs) seen.delete(id);
        else all.push(e.m);
      }
    }
    // Safety net: if EVERY sport failed there is no new information at all - leave the stored list exactly as it is.
    const failed = parts.filter(p => !p.ok).map(p => p.sport);
    liveStatus.failedSports = failed;
    if (failed.length === parts.length && C.get(LIVE_CACHE_KEY, 24 * 3600000)) {
      console.warn('[sports/live] every provider call failed - keeping the last complete live list');
      return;
    }
    if (failed.length < parts.length) liveStatus.lastOkAt = now;
    const merged = saveLiveCache(all);
    const bySport = {};
    for (const m of merged) bySport[m.sport] = (bySport[m.sport] || 0) + 1;
    liveStatus.bySport = bySport;

    console.log(
      `[sports/live] background live refresh: ${merged.length} mixed live matches` + (failed.length ? ` (kept last list for failed: ${failed.join(',')})` : '')
    );
  } catch (e) {
    console.warn('[sports/live] background refresh failed:', e.message);
  } finally {
    liveRefreshInFlight = false;
  }
}

// Only the NUMBER of live games, for the badge on the Live tab: a few bytes instead of the whole list.
// count is null while the live snapshot is still warming up, so the app never shows a false "0".
router.get('/live/count', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    if (liveSnapshotAge() > LIVE_FRESH_MS) {
      await Promise.race([refreshLiveCache().catch(() => {}), new Promise(r => setTimeout(r, 2000))]);
    }
    const cached = C.get(LIVE_CACHE_KEY, LIVE_FAIL_KEEP_MS + 60000);
    if (Array.isArray(cached)) {
      res.json({ success: true, count: cached.length });
    } else {
      res.json({ success: true, count: null, warming: true });
    }
    refreshLiveCache().catch(() => {});
  } catch (e) {
    res.json({ success: true, count: null });
  }
});

router.get('/live', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    // Normally the snapshot is <=10s old (background refresh) and is returned at once. If it is missing or older
    // than 30s (server just woke up / a refresh was slow), wait up to 3s for the refresh already running so the
    // customer gets the CURRENT live games instead of an empty or old list.
    // A list already in memory is answered at ONCE (the refresh after the answer updates it for the next request);
    // only a server with no list yet waits - up to 3s - for the first one.
    if (liveSnapshotAge() > LIVE_FRESH_MS && !Array.isArray(C.get(LIVE_SLIM_KEY, LIVE_FAIL_KEEP_MS + 60000))) {
      await Promise.race([refreshLiveCache().catch(() => {}), new Promise(r => setTimeout(r, 3000))]);
    }
    // The stored list stays valid while refreshes keep failing (up to LIVE_FAIL_KEEP_MS + the refresh interval).
    const cached = C.get(LIVE_SLIM_KEY, LIVE_FAIL_KEEP_MS + 60000);

    if (Array.isArray(cached)) {
      res.json({
        success: true,
        data: slimList(cached),
        count: cached.length,
        bySport: liveStatus.bySport,
        updatedAt: C.ts(LIVE_CACHE_KEY),
        stale: Date.now() - (C.ts(LIVE_CACHE_KEY) || 0) > LIVE_FRESH_MS * 2,
        degraded: liveStatus.failedSports.length > 0,
        source: 'SofaBets',
        cached: true
      });

      // Refresh silently after responding.
      refreshLiveCache().catch(() => {});
      return;
    }

    // Cold-start safety: return immediately, then populate the cache.
    res.json({
      success: true,
      data: [],
      count: 0,
      source: 'SofaBets',
      cached: false,
      warming: true
    });

    refreshLiveCache().catch(() => {});
  } catch (e) {
    console.error('[sports/live]', e.message);

    // Even errors must not turn Live into a blocking request.
    res.json({
      success: true,
      data: [],
      count: 0,
      source: 'SofaBets',
      cached: false,
      warming: true
    });

    refreshLiveCache().catch(() => {});
  }
});

// Keep the Live snapshot warm independently of user clicks.
// This is what makes the next Live tap effectively instant.
if (!process.env.SAFARIBET_WORKER_RUNTIME) {
  refreshLiveCache().catch(() => {});
  setInterval(() => {
    if (betBusy()) return;
    refreshLiveCache().catch(() => {});
  }, 10000);
}

// Category cache is deliberately stale-while-revalidate. A sport tab must
// never make the user wait for all upcoming dates just because they tapped it.
// The first response is today's games; tomorrow/later games are merged in the
// background. Once a sport has been opened once, switching tabs is effectively
// instant because the existing list is returned before any upstream refresh.
const SPORT_CATEGORY_TTL_MS = 20000;
const sportCategoryCache = new Map();
const sportCategoryRefresh = new Map();

function nairobiDatePlus(days) {
  const now = new Date();
  const x = new Date(now.getTime() + days * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone:'Africa/Nairobi', year:'numeric', month:'2-digit', day:'2-digit'
  }).format(x);
}

function mergeSportMatches(sport, lists) {
  const seen = new Set();
  return lists.flat().map(x => (x && x.matchId && !x.providerMatchId) ? x /* already normalized */ : normalizeSofaSportMatch(x, sport)).filter(Boolean).filter(x => {
    if (seen.has(x.matchId)) return false;
    seen.add(x.matchId);
    return true;
  }).sort((a,b) => new Date(a.commenceTime || 0) - new Date(b.commenceTime || 0));
}

const sportFullRefreshAt = new Map();
const sportFullRefreshing = new Set();

// ONE crawl per sport covering every wanted date (this used to be one full
// crawl per date, and the provider has no cache, so it hammered SofaBets).
async function fullRefreshSport(sport, dates, force) {
  if (sportFullRefreshing.has(sport)) return;
  if (!force && Date.now() - (sportFullRefreshAt.get(sport) || 0) < 150000) return;
  sportFullRefreshing.add(sport);
  try {
    const raw = await sofaBets.getMatchesForDates(dates, { sport });
    if (Array.isArray(raw) && raw.length) {
      const merged = mergeSportMatches(sport, [raw]);
      sportCategoryCache.set(sport, { data: merged, ts: Date.now() });
      console.log(`[sports/sofabets] ${sport}: ${merged.length} matches (full refresh)`);
    }
    sportFullRefreshAt.set(sport, Date.now());
  } catch (e) {
    console.warn(`[sports/sofabets/${sport}/full]`, e.message);
  } finally { sportFullRefreshing.delete(sport); }
}

async function refreshSportCategory(sport, dates, background) {
  if (sportCategoryRefresh.has(sport)) return sportCategoryRefresh.get(sport);
  const run = (async () => {
    const existing = sportCategoryCache.get(sport);
    try {
      let seed = existing?.data || [];
      if (!seed.length) {
        // Cold: a quick first-pages fetch so the very first paint is fast.
        const todayRaw = await sofaBets.getMatchesForDate(dates[0], { sport, fast: true });
        seed = mergeSportMatches(sport, [todayRaw]);
        sportCategoryCache.set(sport, { data: seed, ts: Date.now() });
        console.log(`[sports/sofabets] ${sport}: ${seed.length} today matches`);
      }
      // Complete multi-day list in the background (rate-limited, one crawl).
      fullRefreshSport(sport, dates, !existing?.data?.length).catch(() => {});
      return seed;
    } catch (e) {
      if (existing?.data?.length) return existing.data;
      if (!background) throw e;
      return [];
    } finally {
      sportCategoryRefresh.delete(sport);
    }
  })();
  sportCategoryRefresh.set(sport, run);
  return run;
}

// Every non-football sport in ONE response, straight from memory (kept warm by
// the background index). The homepage uses this to fill all tabs at once.
router.get('/all-categories', (req, res) => {
  const data = {};
  for (const sport of Object.keys(SPORT_CONFIG)) {
    const list = sportCategoryCache.get(sport)?.data || [];
    data[sport] = slimList(list.filter(m => m.status !== 'finished').slice(0, 150));
  }
  const warming = !Object.values(data).some(l => l.length);
  if (warming) buildSearchIndex().catch(() => {});
  res.set('Cache-Control', 'no-store');
  res.json({ success:true, data, warming });
});

router.get('/category/:sport', async (req, res) => {
  const sport = String(req.params.sport || '').toLowerCase();
  if (!SPORT_CONFIG[sport]) {
    return res.status(404).json({ success:false, data:[], message:'Unknown or unsupported SofaBets sport' });
  }

  const dates = [0,1,2,3].map(nairobiDatePlus);
  const cached = sportCategoryCache.get(sport);

  try {
    // Fast path: return the already-rendered sport immediately. Refresh is
    // silent in the background so a tab switch never shows a spinner.
    if (cached?.data?.length) {
      if (Date.now() - cached.ts >= SPORT_CATEGORY_TTL_MS) {
        refreshSportCategory(sport, dates, true).catch(() => {});
      }
      res.set('Cache-Control', 'no-store');
      return res.json({ success:true, data:slimList(cached.data), count:cached.data.length, sport, source:'SofaBets', cached:true });
    }

    // Cold tab: wait only for today's fixtures. Future dates are merged after
    // the response, so the user gets the first games as soon as today's feed is
    // ready instead of waiting for every date.
    const data = await refreshSportCategory(sport, dates, false);
    res.set('Cache-Control', 'no-store');
    res.json({ success:true, data:slimList(data), count:data.length, sport, source:'SofaBets', cached:false });
  } catch(e) {
    console.error(`[sports/sofabets/${sport}]`, e.message);
    res.status(502).json({ success:false, data:[], message:'SofaBets sport feed unavailable' });
  }
});

// ── SEARCH ──
// Search is answered 100% from memory. A background job keeps a full index of
// every game (football 8 days, all other sports 4 days, plus live) warm, so a
// request never waits on SofaBets. Typing "Avai" returns in a few ms.
const normSearch = v => String(v || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

let searchFootball = [];
let searchBuildPromise = null;
let searchBuiltAt = 0;
const hayCache = new WeakMap();
const hayOf = m => {
  let h = hayCache.get(m);
  if (h === undefined) {
    h = { all: normSearch(`${m.homeTeam} ${m.awayTeam} ${m.league} ${m.sportLabel || ''} ${m.sport || ''}`), teams: normSearch(`${m.homeTeam} ${m.awayTeam}`) };
    hayCache.set(m, h);
  }
  return h;
};

function buildSearchIndex() {
  if (searchBuildPromise) return searchBuildPromise;
  searchBuildPromise = (async () => {
    const dates = [0,1,2,3].map(nairobiDatePlus);

    // Football: reuse what the app's own sync / homepage already fetched. Only
    // crawl here on a cold start (nothing fetched yet) or if that data is stale.
    try {
      let last = getLastFixtures();
      if (!last.data.length || Date.now() - last.ts > 8 * 60000) {
        await getFixtures(1);
        last = getLastFixtures();
      }
      if (last.data.length) searchFootball = last.data;
    } catch (e) { console.warn('[sports/search-index] football:', e.message); }

    // Other sports one after another (never all at once), each one crawl.
    for (const sp of Object.keys(SPORT_CONFIG)) {
      try { await refreshSportCategory(sp, dates, true); }
      catch (e) { console.warn(`[sports/search-index] ${sp}:`, e.message); }
    }
    searchBuiltAt = Date.now();
    console.log(`[sports/search-index] ready: ${searchFootball.length} football + other sports`);
  })().finally(() => { searchBuildPromise = null; });
  return searchBuildPromise;
}

function searchPools() {
  return [
    getLastFixtures().data,
    searchFootball,
    cache.football?.data || [],
    ...Object.keys(SPORT_CONFIG).map(sp => sportCategoryCache.get(sp)?.data || []),
    cache[LIVE_CACHE_KEY]?.data || []
  ];
}

// Same id shapes as routes/odds.js: sofabets_<id> | sofabets_<sport>_<id> | sofabets_live_<sport>_<id>
function parseIdShape(rawId) {
  const str = String(rawId || '');
  if (!str.startsWith('sofabets_')) return null;
  let parts = str.slice(9).split('_').filter(Boolean);
  if (!parts.length) return null;
  let isLive = false;
  if (parts[0] === 'live') { isLive = true; parts = parts.slice(1); }
  if (parts.length >= 2 && Number.isNaN(Number(parts[0]))) return { isLive, sport: parts[0], providerId: parts.slice(1).join('_') };
  return { isLive, sport: 'football', providerId: parts.join('_') };
}

// Instant in-memory lookup of a match (with its provider markets when the feed
// carried them) so the match page never has to crawl SofaBets just to open.
// Live feed wins (freshest score), then football / sport caches.
function lookupIndexedMatch(matchId) {
  const want = parseIdShape(matchId);
  if (!want) return null;
  const pools = [
    cache[LIVE_CACHE_KEY]?.data || [],
    getLastFixtures().data,
    searchFootball,
    cache.football?.data || [],
    ...Object.keys(SPORT_CONFIG).map(sp => sportCategoryCache.get(sp)?.data || [])
  ];
  for (const list of pools) {
    for (const m of list) {
      if (!m || !m.matchId) continue;
      if (m.matchId === matchId) return m;
      const got = parseIdShape(m.matchId);
      if (got && got.providerId === want.providerId && got.sport === want.sport) return m;
    }
  }
  return null;
}
router.lookupIndexedMatch = lookupIndexedMatch;

// Keep the provider's per-fixture market cache warm for the games people open
// most (live now + kicking off soonest), so opening a match is instant even
// right after a restart. Light touch: concurrency 3, max 30 per cycle, and only
// fixtures whose cached markets are missing or older than 8 minutes.
// ── ALL-MARKETS BACKGROUND CRAWLER ──
// Continuously keeps the full market list of EVERY live and upcoming game fresh in
// memory (and a durable copy in MongoDB), so a tap on any game is answered
// instantly. Priority by how soon it matters; most-overdue first; throttled by the
// provider's queue (4 at a time) and it eases off if SofaBets stops answering.
//   live: ~75s | starts <3h: 4min | <24h: 8min | later: 25min
let Match = null;
try { Match = require('../models/Match'); } catch (_) {}

function crawlCandidates() {
  const now = Date.now();
  const out = new Map();
  const add = (m, isLiveFeed) => {
    if (!m || !m.matchId || m.status === 'finished' || m.status === 'cancelled') return;
    const id = parseIdShape(m.matchId);
    if (!id) return;
    const t = m.commenceTime ? new Date(m.commenceTime).getTime() : now + 86400000;
    const isLive = isLiveFeed || m.status === 'live';
    const until = t - now;
    if (!isLive && until < -3 * 3600000) return;               // long past and not live
    const interval = isLive ? 75000 : until < 3 * 3600000 ? 240000 : until < 24 * 3600000 ? 480000 : 1500000;
    const k = id.sport + ':' + id.providerId;
    const prev = out.get(k);
    if (!prev || interval < prev.interval) out.set(k, { id, matchId: m.matchId, interval });
  };
  (cache[LIVE_CACHE_KEY]?.data || []).forEach(m => add(m, true));
  getLastFixtures().data.forEach(m => add(m, false));
  Object.keys(SPORT_CONFIG).forEach(sp => (sportCategoryCache.get(sp)?.data || []).forEach(m => add(m, false)));
  return [...out.values()];
}

let crawlerLogAt = 0;
function crawlerTick() {
  if (typeof sofaBets.queueWarmMarkets !== 'function') return;
  const room = 24 - sofaBets.warmQueueSize();
  if (room <= 0) return;
  const scored = [];
  for (const c of crawlCandidates()) {
    const age = sofaBets.marketsCacheAge(c.id.providerId, c.id.sport);
    const score = Number.isFinite(age) ? age / c.interval : 100 + 1e7 / c.interval;   // never-fetched: nearest kickoff first
    if (score >= 1) scored.push({ c, score });
  }
  scored.sort((a, b) => b.score - a.score);
  let queued = 0;
  for (const { c } of scored) {
    if (queued >= room) break;
    const onDone = Match ? (d => {
      Match.updateOne(
        { matchId: String(c.matchId), finalVerified: { $ne: true } },
        { $set: { markets: d.markets, bookmakers: d.bookmakers || [], providerMatchId: String(c.id.providerId), marketsRefreshedAt: new Date() } }
      ).catch(() => {});
    }) : undefined;
    if (sofaBets.queueWarmMarkets(c.id.providerId, c.id.sport, onDone, c.interval)) queued++;
  }
  if (queued && Date.now() - crawlerLogAt > 60000) {
    crawlerLogAt = Date.now();
    console.log(`[markets-crawler] queued ${queued}; ${scored.length} games due; ${sofaBets.marketsCacheSize()} market lists in memory`);
  }
}

// Warm at boot, then keep fresh.
const refreshIndex = () => buildSearchIndex().catch(() => {});
if (!process.env.SAFARIBET_WORKER_RUNTIME) {
  refreshIndex();
  setInterval(() => { searchFootball = (getLastFixtures().data.length ? getLastFixtures().data : searchFootball); }, 30000);
  setInterval(() => { if (!betBusy()) refreshIndex(); }, 5 * 60000);
  // Start crawling once the first game lists exist, then tick every 15s.
  setTimeout(() => { crawlerTick(); setInterval(() => { if (!betBusy()) crawlerTick(); }, 15000); }, 20000);
}

router.get('/search', async (req, res) => {
  try {
    const q = normSearch(req.query.q);
    if (q.length < 2) return res.json({ success:true, data:[], count:0 });

    let pools = searchPools();
    let warming = false;

    // Cold start only: wait at most 2s for the first index build, then answer
    // with whatever exists. Never blocks longer than that.
    if (!pools.some(p => p.length)) {
      warming = true;
      if (!searchBuildPromise) buildSearchIndex().catch(() => {});
      for (let i = 0; i < 20 && !searchPools().some(p => p.length); i++) await new Promise(r => setTimeout(r, 100));
      pools = searchPools();
      warming = !pools.some(p => p.length);
    } else if (Date.now() - searchBuiltAt > 180000) {
      buildSearchIndex().catch(() => {});
    }

    // Full names like "MC Oran vs USM Alger": drop filler words so they don't block matches.
    const FILLER = new Set(['vs', 'v', 'x', 'versus', 'and', 'the']);
    let terms = q.split(' ').filter(t => t && !FILLER.has(t));
    if (!terms.length) terms = q.split(' ');
    const need = terms.length;
    const seenId = new Set();
    const seenPair = new Set();
    const out = [];
    for (const list of pools) {
      for (const m of list) {
        if (!m || !m.matchId || m.status === 'finished') continue;
        const h = hayOf(m);
        let hit = 0;
        for (const t of terms) if (h.all.includes(t)) hit++;
        // all words must match; for 3+ word queries tolerate one miss (spelling / short names)
        if (hit < need && !(need >= 3 && hit >= need - 1)) continue;
        const pair = normSearch(m.homeTeam) + '|' + normSearch(m.awayTeam) + '|' + (m.commenceTime ? new Date(m.commenceTime).toISOString().slice(0, 10) : '');
        if (seenId.has(m.matchId) || seenPair.has(pair)) continue;
        seenId.add(m.matchId); seenPair.add(pair);
        out.push({ m, rank: (hit < need ? 2 : 0) + (h.teams.includes(terms.join(' ')) ? 0 : 1), t: new Date(m.commenceTime || 0).getTime() || 0 });
      }
    }
    out.sort((a, b) => a.rank - b.rank || a.t - b.t);
    const data = out.slice(0, 40).map(x => x.m);
    res.set('Cache-Control', 'no-store');
    res.json({ success:true, data, count:data.length, warming });
  } catch (e) {
    console.error('[sports/search]', e.message);
    res.json({ success:true, data:[], count:0, warming:true });
  }
});

// Read-only view for the admin "Feed health" screen.
router.getLiveStatus = () => ({
  lastOkAt: liveStatus.lastOkAt, lastAttemptAt: liveStatus.lastAttemptAt, failedSports: liveStatus.failedSports.slice(),
  bySport: Object.assign({}, liveStatus.bySport), snapshotAgeMs: (() => { try { const a = liveSnapshotAge(); return Number.isFinite(a) ? a : null; } catch (_) { return null; } })()
});

// Team crests: answers at once with what is cached; unknown teams are looked up in the background.
router.get('/team-logos/all', async (req, res) => {
  try { res.set('Cache-Control', 'public, max-age=60'); res.json({ success: true, logos: await require('../services/teamLogos').all() }); }
  catch (e) { res.json({ success: true, logos: {} }); }
});
router.get('/team-logos', async (req, res) => {
  try {
    const names = String(req.query.names || '').split('|').slice(0, 80);
    const svc = require('../services/teamLogos');
    const logos = await svc.lookup(names);
    res.set('Cache-Control', 'public, max-age=60');
    res.json(req.query.debug ? { success: true, logos, status: svc.status() } : { success: true, logos });
  } catch (e) { res.json({ success: true, logos: {} }); }
});


module.exports = router;
