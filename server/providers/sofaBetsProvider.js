// Direct multi-sport SofaBets provider.
// Football and supported non-football sports use the same upstream feed.
//
// Goals of this version:
// 1. Try the current SofaBets backend host first, then the older feed host.
// 2. Accept several common response envelopes and fixture field names.
// 3. Do not throw away valid fixtures because of UTC-vs-Kenya date formatting.
// 4. Do not require a marketType filter just to discover fixtures.
// 5. Keep provider-native odds on the canonical match so footballProviders.js
//    can expose them to the rest of JuanAi.
//
// The exact SofaBets API contract can change. Keep endpoint/base URL overrideable
// with SOFABETS_BASE_URL / SOFABETS_BASE / SOFABETS_FIXTURES_PATHS.

const BASES = Array.from(new Set([
  process.env.SOFABETS_BASE_URL,
  process.env.SOFABETS_BASE,
  'https://backendapi.sofabets.com',
  'https://feed.sofabets.com'
].filter(Boolean).map(v => String(v).replace(/\/+$/, ''))));

const SPORT_IDS = Object.freeze({ football: 1, basketball: 2, tennis: 5, hockey: 4, cricket: 21, volleyball: 23, rugby: 12, handball: 6, tabletennis: 20 });

// Some SofaBets deployments use different internal sport ids. Keep known
// alternatives so one deployment can still expose the same sports without
// affecting the working football feed.
const SPORT_ID_CANDIDATES = Object.freeze({
  football: [1],
  basketball: [2],
  tennis: [5, 24],
  hockey: [4, 15],
  cricket: [21, 6],
  volleyball: [23, 91189],
  rugby: [12, 73744],
  handball: [6, 99614],
  tabletennis: [20]
});
const FOOTBALL_SPORT_ID = SPORT_IDS.football;
const REQUEST_TIMEOUT_MS = Number(process.env.SOFABETS_TIMEOUT_MS || 12000);
const MAX_PAGES_PER_FETCH = Number(process.env.SOFABETS_MAX_PAGES || 30);
const PAGE_FETCH_GAP_MS = 250;
// The football catalogue is up to 30 pages x 100 fixtures. With no cache EVERY caller (live poll every 10s, the home feed
// warmer, the football tab, the 5-minute sync, category refreshes) downloaded all of it again: this was the main source of
// the "Service-Initiated" outbound traffic on Render. Games that are LIVE are overlaid from the separate live feed
// (6s cache) on every request, so a short catalogue cache does not delay scores or live odds. Set
// SOFABETS_FIXTURE_CACHE_TTL_MS=0 to switch the cache off again, or a larger number to save even more.
const ALL_FIXTURES_CACHE_TTL_MS = process.env.SOFABETS_FIXTURE_CACHE_TTL_MS != null && process.env.SOFABETS_FIXTURE_CACHE_TTL_MS !== ''
  ? Number(process.env.SOFABETS_FIXTURE_CACHE_TTL_MS) : 45000;

const DEFAULT_PATHS = [
  '/api/fixtures-by-sport',
  '/api/fixtures',
  '/api/matches',
  '/api/events',
  '/api/fixtures-by-sport',
  '/api/sports/fixtures',
  '/api/football/fixtures'
];
const PATHS = String(process.env.SOFABETS_FIXTURES_PATHS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const FIXTURE_PATHS = Array.from(new Set([...PATHS, ...DEFAULT_PATHS]));

const health = {
  status: 'unavailable',
  lastSuccessfulSync: null,
  lastError: null,
  fixturesFetched: 0,
  fixturesForRequestedDate: 0,
  oddsParsed: 0,
  leaguesParsed: 0,
  endpointUsed: null,
  baseUsed: null,
  consecutiveFailures: 0
};

function isConfigured() { return true; }
function getStatus() { return Object.assign({ provider: 'sofabets' }, health); }

function recordSuccess(allCount, dateCount, oddsCount, leaguesCount, base, path) {
  health.status = 'connected';
  health.lastSuccessfulSync = new Date().toISOString();
  health.lastError = null;
  health.fixturesFetched = allCount;
  health.fixturesForRequestedDate = dateCount;
  health.oddsParsed = oddsCount;
  health.leaguesParsed = leaguesCount;
  health.endpointUsed = path;
  health.baseUsed = base;
  health.consecutiveFailures = 0;
}

function recordFailure(err) {
  health.consecutiveFailures += 1;
  health.lastError = err && err.message ? err.message : String(err);
  if (health.consecutiveFailures >= 3) health.status = 'unavailable';
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function sofaFetch(base, path, query, attempt = 1, timeoutMs = REQUEST_TIMEOUT_MS) {
  const qs = new URLSearchParams(query || {});
  const url = base + path + (qs.toString() ? '?' + qs.toString() : '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36',
        'Origin': 'https://sofabets.com',
        'Referer': 'https://sofabets.com/'
      },
      signal: controller.signal
    });
    if (resp.status === 429 && attempt < 3) {
      clearTimeout(timer);
      await sleep(1200 * attempt);
      return sofaFetch(base, path, query, attempt + 1, timeoutMs);
    }
    if (!resp.ok) throw new Error('SofaBets HTTP ' + resp.status + ' for ' + url);
    const text = await resp.text();
    try { return JSON.parse(text); }
    catch (_) { throw new Error('SofaBets returned non-JSON from ' + url); }
  } catch (e) {
    if (attempt < 2 && e.name !== 'AbortError') {
      await sleep(700);
      return sofaFetch(base, path, query, attempt + 1, timeoutMs);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function asArray(value) { return Array.isArray(value) ? value : []; }

// SofaBets/backend implementations can wrap the actual list in several layers.
function looksLikeFixture(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  const hasId = ['id','fixtureId','fixture_id','eventId','event_id','matchId','match_id'].some(k => x[k] != null);
  const hasTeams = x.homeTeam != null || x.awayTeam != null || x.home_team != null || x.away_team != null || x.home != null || x.away != null || x.teams != null || x.fixture_name != null || x.fixtureName != null;
  return hasId && hasTeams;
}

function extractItems(payload) {
  const direct = [
    payload,
    payload && payload.data,
    payload && payload.data && payload.data.fixtures,
    payload && payload.data && payload.data.matches,
    payload && payload.data && payload.data.items,
    payload && payload.data && payload.data.events,
    payload && payload.fixtures,
    payload && payload.matches,
    payload && payload.results,
    payload && payload.items,
    payload && payload.events
  ];
  for (const c of direct) if (Array.isArray(c) && c.length) return c;

  // Some SofaBets responses group events under sport/league/date objects.
  // Walk the response and find the first substantial array of fixture-like objects.
  const seen = new Set();
  const queue = [payload];
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      const fixtureCount = node.filter(looksLikeFixture).length;
      if (fixtureCount >= Math.min(3, node.length)) return node;
      for (const v of node) if (v && typeof v === 'object') queue.push(v);
    } else {
      for (const [k,v] of Object.entries(node)) {
        if (['pagination','meta','config','filters'].includes(k)) continue;
        if (v && typeof v === 'object') queue.push(v);
      }
    }
  }
  return [];
}
function paginationInfo(payload) {
  const root = payload && payload.data && !Array.isArray(payload.data) ? payload.data : payload || {};
  const p = root.pagination || payload?.pagination || payload?.meta || {};
  return {
    hasMore: root.hasMore ?? root.has_more ?? p.hasMore ?? p.has_more ?? payload?.hasMore ?? payload?.has_more,
    totalPages: root.totalPages ?? root.total_pages ?? p.totalPages ?? p.total_pages ?? payload?.totalPages ?? payload?.total_pages,
    nextPage: root.nextPage ?? root.next_page ?? p.nextPage ?? p.next_page ?? payload?.nextPage ?? payload?.next_page
  };
}
async function fetchPages(base, path, sportId, sportName, maxPagesOverride, slugOnly) {
  const all = [];
  let page = 1;
  let first = true;

  const pageLimit = Number.isFinite(Number(maxPagesOverride)) ? Math.max(1, Number(maxPagesOverride)) : MAX_PAGES_PER_FETCH;
  while (page <= pageLimit) {
    // Do NOT require marketType=match result. That filter can hide fixtures
    // before JuanAi has even discovered them.
    // Match the public SofaBets frontend contract exactly. The frontend uses
    // sportId + page + limit (+ marketType), and some backend deployments
    // return an empty/sport-null response when extra sport parameters are sent.
    const query = slugOnly ? {
      sport: String(SPORT_PROVIDER_NAME[sportName] || sportName || ''),
      page: String(page),
      limit: '100',
      marketType: 'match result'
    } : {
      sportId: String(sportId),
      page: String(page),
      limit: '100',
      marketType: 'match result'
    };

    let payload;
    try {
      payload = await sofaFetch(base, path, query);
    } catch (e) {
      // Some installations expose fixtures without the marketType filter.
      const fallbackQuery = {
        sportId: String(sportId),
        page: String(page),
        limit: '100'
      };
      try {
        payload = await sofaFetch(base, path, fallbackQuery);
      } catch (_) {
        // A few SofaBets deployments accept the sport slug instead of the
        // numeric id. Try that before declaring the sport unavailable.
        const slugQuery = {
          sport: String(sportName || ''),
          page: String(page),
          limit: '100'
        };
        payload = await sofaFetch(base, path, slugQuery);
      }
    }
    const items = extractItems(payload);
    if (!items.length) break;
    all.push(...items);

    const pg = paginationInfo(payload);
    if (pg.hasMore === false) break;
    if (pg.totalPages && page >= Number(pg.totalPages)) break;
    if (pg.nextPage != null && Number(pg.nextPage) > page) page = Number(pg.nextPage);
    else if (pg.hasMore === true || pg.totalPages || pg.nextPage != null) page += 1;
    else {
      // If the API gives no pagination metadata, one page is safest. Some
      // APIs return a full catalogue in page 1; repeating it can waste calls.
      break;
    }
    first = false;
    if (!first) await sleep(PAGE_FETCH_GAP_MS);
  }
  return all;
}

function pick(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] != null && obj[k] !== '') return obj[k];
  }
  return null;
}

function teamName(value) {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value === 'object') return pick(value, ['name', 'teamName', 'displayName', 'shortName', 'title']);
  return null;
}

function parseOdds(raw, homeTeamName, awayTeamName) {
  const markets = [];
  if (raw && typeof raw === 'object' && (raw.homeWin != null || raw.awayWin != null)) {
    const canonical = {
      homeWin: Number(raw.homeWin ?? raw.home),
      draw: Number(raw.draw),
      awayWin: Number(raw.awayWin ?? raw.away)
    };
    if (Number.isFinite(canonical.homeWin) && Number.isFinite(canonical.draw) && Number.isFinite(canonical.awayWin)) return canonical;
  }
  for (const key of ['markets', 'odds', 'market', 'betOffers', 'betoffers']) {
    if (Array.isArray(raw?.[key])) markets.push(...raw[key]);
  }

  const direct = raw?.['1X2'] || raw?.oneXTwo || raw?.matchResult || raw?.match_result;
  if (direct && typeof direct === 'object') {
    const o = {
      homeWin: Number(pick(direct, ['homeWin', 'home', 'Home', '1', 'homeOdds', 'homePrice'])),
      draw: Number(pick(direct, ['draw', 'Draw', 'X', 'x', 'drawOdds', 'drawPrice'])),
      awayWin: Number(pick(direct, ['awayWin', 'away', 'Away', '2', 'awayOdds', 'awayPrice']))
    };
    if ([o.homeWin, o.draw, o.awayWin].every(Number.isFinite)) return o;
  }

  // CONFIRMED against a real SofaBets response: selections are labeled with
  // the ACTUAL TEAM NAME (e.g. "PFC Levski Sofia"), not the word
  // "home"/"away" — only the draw selection is literally labeled "draw".
  // Matching by literal 'home'/'1' text therefore never finds the home or
  // away price; only draw ever matched, so [homeWin, draw, awayWin].every
  // (Number.isFinite) always failed and this returned null for every real
  // match. Fixed by matching the two non-draw selections against the
  // fixture's own home/away team names, falling back to position (a
  // standard 3-selection 1X2 market is consistently [home, draw, away]).
  const normTeam = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const homeNorm = normTeam(homeTeamName);
  const awayNorm = normTeam(awayTeamName);

  for (const market of markets) {
    const marketName = String(pick(market, ['name', 'marketType', 'marketName', 'market_name', 'type', 'key']) || '').toLowerCase();
    const isThreeWay = marketName.includes('1x2') || marketName.includes('match result');
    const isTwoWay = marketName.includes('match_winner') || marketName.includes('match winner') || marketName.includes('moneyline') || marketName.includes('game winner') || marketName.includes('winner');
    if (!isThreeWay && !isTwoWay) continue;
    const outcomes = market.outcomes || market.selections || market.options || market.betOffers;
    if (!Array.isArray(outcomes)) continue;

    const labelOf = o => String(pick(o, ['name', 'label', 'selectionName', 'selection_name', 'outcomeName', 'key']) || '');
    const oddsOf = o => Number(pick(o, ['odds', 'odd', 'price', 'value', 'decimalOdds']));

    let homeWin = NaN, draw = NaN, awayWin = NaN;
    const remaining = [];
    for (const o of outcomes) {
      const label = labelOf(o).toLowerCase();
      if (label === 'draw' || label === 'x' || label === 'tie') { draw = oddsOf(o); continue; }
      remaining.push(o);
    }
    for (const o of remaining) {
      const labelNorm = normTeam(labelOf(o));
      if (homeNorm && labelNorm === homeNorm) homeWin = oddsOf(o);
      else if (awayNorm && labelNorm === awayNorm) awayWin = oddsOf(o);
    }
    if (outcomes.length === 3) {
      if (!Number.isFinite(homeWin)) homeWin = oddsOf(outcomes[0]);
      if (!Number.isFinite(awayWin)) awayWin = oddsOf(outcomes[2]);
    } else if (isTwoWay && outcomes.length >= 2) {
      if (!Number.isFinite(homeWin)) homeWin = oddsOf(outcomes[0]);
      if (!Number.isFinite(awayWin)) awayWin = oddsOf(outcomes[1]);
    }
    if (Number.isFinite(homeWin) && Number.isFinite(awayWin)) {
      return { homeWin, draw: Number.isFinite(draw) ? draw : null, awayWin };
    }
  }
  return null;
}

// True when a fixture from the live feed has clearly NOT kicked off yet: kick-off still in the future, or the feed's own
// phase text says upcoming / not started. Used so such games are not shown (or bet on) as LIVE.
function isNotYetStarted(m, now) {
  now = now || Date.now();
  const kick = m && m.utcDate ? new Date(m.utcDate).getTime() : 0;
  if (kick && kick - now > 2 * 60 * 1000) return true;
  const txt = String((m && (m.periodText || m.statusRaw)) || '').toLowerCase().trim();
  if (/^(upcoming|not[\s_-]*started|scheduled|pre[\s_-]*match|prematch|ns|tbd)$/.test(txt)) return true;
  return false;
}

function parseStatus(raw, utcDate) {
  // SofaBets sends the phase of a football game in current_phase ("1st half", "Halftime", "2nd half"...) and keeps
  // is_live = true during the break, so check for the break FIRST, otherwise half time never shows as HT.
  const phaseText = String(pick(raw, ['current_phase', 'currentPhase']) || '').toLowerCase();
  if (/half[\s_-]*time|^ht$|\bpaus|\binterval\b|^break$/.test(phaseText)) return 'PAUSED';
  const liveFlag = pick(raw, ['is_live', 'isLive', 'live', 'inPlay', 'in_play']);
  if (liveFlag === true || String(liveFlag).toLowerCase() === 'true' || Number(liveFlag) === 1) return 'IN_PLAY';
  const value = String(pick(raw, ['status', 'matchStatus', 'match_status', 'gameStatus', 'eventStatus', 'state']) || '').toLowerCase();
  if (value.includes('live') || value.includes('inplay') || value.includes('in_play') || value.includes('in-play')) return 'IN_PLAY';
  if (/^(1st|2nd|first|second)\s*half$|^[12]h$/.test(value)) return 'IN_PLAY';
  if (value.includes('half') || value.includes('pause')) return 'PAUSED';
  // Period markers used by non-football sports (quarters, sets, overtime, ...)
  // mean the game is still being played — never SCHEDULED, never FINISHED.
  if (/^(q[1-4]|ot|set\s*\d|[1-5](st|nd|rd|th)\s*(quarter|set|period|half|inning)|period\s*\d|inning\s*\d|break|extra\s*time)/.test(value)) return 'IN_PLAY';
  if (value.includes('finish') || value.includes('ended') || value.includes('settled') || value === 'ft' || value.includes('complete') ||
      value === 'final' || value === 'full time' || value === 'fulltime' || value === 'closed' || value === 'aet' || value === 'after extra time' || value === 'after penalties') return 'FINISHED';
  return 'SCHEDULED';
}

function extractMarketArrays(root) {
  const found = [];
  const seen = new Set();
  const queue = [root];
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      const marketLike = node.filter(x => x && typeof x === 'object' && (
        x.outcomes || x.selections || x.options || x.choices || x.bets || x.betOffers ||
        x.marketType || x.marketName || x.market_name
      ));
      if (marketLike.length >= 1 && marketLike.length >= Math.min(3, node.length)) found.push(...marketLike);
      for (const v of node) if (v && typeof v === 'object') queue.push(v);
      continue;
    }
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === 'object') {
        if (['markets','market','betOffers','betoffers','odds','choices'].includes(k) && Array.isArray(v)) {
          found.push(...v);
        }
        queue.push(v);
      }
    }
  }
  const dedupe = new Map();
  for (const m of found) {
    if (!m || typeof m !== 'object') continue;
    const key = String(pick(m, ['id','key','marketId','market_id','type','name','marketType','marketName']) || JSON.stringify(m).slice(0,180));
    if (!dedupe.has(key)) dedupe.set(key, m);
  }
  return Array.from(dedupe.values());
}


// ── Official settlement info, when the provider supplies it ──
// Only explicit won/lost/void words (or winner flags) count. Anything else
// (e.g. "active", "suspended", a score string) is ignored.
function officialResultOf(obj, marketSettled) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['result', 'outcomeResult', 'settlement', 'settlementResult', 'settlement_result', 'resultStatus', 'result_status', 'settlementStatus', 'settlement_status', 'outcome', 'status']) {
    const v = obj[k];
    if (v == null || typeof v === 'object') continue;
    const t = String(v).trim().toLowerCase();
    if (/^(won|win|winner|winning|success)$/.test(t)) return 'won';
    if (/^(lost|lose|loser|losing|loss)$/.test(t)) return 'lost';
    if (/^(void|voided|cancelled|canceled|refund|refunded|push|returned)$/.test(t)) return 'void';
  }
  for (const k of ['isWinner', 'is_winner', 'winner', 'won']) if (obj[k] === true) return 'won';
  if (marketSettled) for (const k of ['isWinner', 'is_winner', 'winner', 'won']) if (obj[k] === false) return 'lost';
  return null;
}
function marketSettledFlag(m) {
  if (!m || typeof m !== 'object') return false;
  for (const k of ['settled', 'isSettled', 'is_settled', 'resulted', 'isResulted']) if (m[k] === true) return true;
  const st = String(pick(m, ['status', 'state', 'marketStatus', 'market_status']) || '').toLowerCase();
  return /^(settled|resulted|closed|finished|completed)$/.test(st);
}

// A selection/market the provider has locked, suspended or closed must show as unavailable and never accept a bet.
function isSuspendedObj(o) {
  if (!o || typeof o !== 'object') return false;
  for (const k of ['suspended', 'isSuspended', 'is_suspended', 'locked', 'isLocked', 'is_locked', 'disabled', 'isDisabled', 'closed']) if (o[k] === true) return true;
  for (const k of ['active', 'isActive', 'is_active', 'enabled', 'isEnabled', 'available', 'isAvailable', 'open', 'isOpen', 'is_open']) if (o[k] === false) return true;
  const st = String(pick(o, ['status', 'state', 'marketStatus', 'market_status', 'selectionStatus', 'selection_status']) || '').toLowerCase().trim();
  return /^(suspend(ed)?|locked?|disabled|inactive|unavailable|blocked|hidden|off|closed|not[_ ]?available)$/.test(st);
}

function normalizeMarketList(payload) {
  const raw = extractMarketArrays(payload);
  return raw.map((market, index) => {
    const selections = market.outcomes || market.selections || market.options || market.choices || market.bets || market.betOffers || [];
    const normalizedSelections = Array.isArray(selections) ? selections.map((selection, si) => {
      if (!selection || typeof selection !== 'object') return null;
      const price = pick(selection, ['odds','odd','price','value','decimalOdds','decimalValue','decimal_value','oddsDecimal']);
      const n = Number(price);
      const selectionId = pick(selection, ['id','selectionId','selection_id','outcomeId','outcome_id','choiceId']);
      const selectionKey = pick(selection, ['key','selectionKey','selection_key','outcomeKey','outcome_key','name','label']);
      return {
        id: selectionId != null ? String(selectionId) : null,
        key: String(selectionKey != null ? selectionKey : (selectionId != null ? selectionId : ('selection_' + si))),
        name: String(pick(selection, ['name','label','selectionName','selection_name','outcomeName','choiceName','title']) || ('Selection ' + (si + 1))),
        odds: Number.isFinite(n) ? n : null,
        providerResult: officialResultOf(selection, marketSettledFlag(market)),
        suspended: isSuspendedObj(selection) || isSuspendedObj(market),
        bookmaker: pick(selection, ['bookmaker','bookmakerName','bookmaker_name','provider']) || null
      };
    }).filter(Boolean) : [];
    return {
      key: String(pick(market, ['id','key','marketId','market_id','type']) || ('market_' + index)),
      name: String(pick(market, ['label','name','marketType','marketName','market_name','type','title']) || 'Market'),
      selections: normalizedSelections,
      providerSettled: marketSettledFlag(market),
      suspended: isSuspendedObj(market),
      bookmaker: pick(market, ['bookmaker','bookmakerName','bookmaker_name','provider']) || null
    };
  }).filter(m => m.selections.some(s => Number.isFinite(s.odds)));
}

// Two markets with the exact same display name on the same fixture should
// never both be shown — but the per-source dedup elsewhere keys on key+name,
// which doesn't catch SofaBets occasionally surfacing the same conceptual
// market (e.g. "Match Result") under two different internal numeric keys
// when the fixture is looked up through more than one endpoint/host. Dedupe
// by name alone as a final pass, keeping whichever copy has more selections.
function dedupeMarketsByName(markets) {
  const byName = new Map();
  for (const m of (markets || [])) {
    const nameKey0 = String(m?.name || '').trim().toLowerCase();
    if (!nameKey0) continue;
    const nameKey = nameKey0 + '|' + (m.selections || []).map(o => String(o && (o.name || o.key) || '').trim().toLowerCase()).sort().join('/');   // same name AND same selections = the same market
    const existing = byName.get(nameKey);
    if (!existing || (m.selections || []).length > (existing.selections || []).length) {
      byName.set(nameKey, m);
    }
  }
  return Array.from(byName.values());
}

// Find an id-like field on a payload or its most likely nested fixture
// object, WITHOUT assuming any particular shape. Returns null if no id-like
// field can be found (not the same as "matches" — callers must not treat
// "no id found" as a pass).
function findIdInPayload(payload, depth = 0, seen = new Set()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || depth > 4 || seen.has(payload)) return null;
  seen.add(payload);
  const direct = pick(payload, ['id', 'fixtureId', 'fixture_id', 'eventId', 'event_id', 'matchId', 'match_id']);
  if (direct != null) return String(direct).trim();
  // Provider responses commonly wrap the fixture in data/fixture/event/match,
  // sometimes with one additional envelope. Walk only those known wrappers so
  // an unrelated nested object's id can never become the fixture identity.
  for (const key of ['fixture', 'data', 'event', 'match', 'result']) {
    const nested = payload[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const nid = findIdInPayload(nested, depth + 1, seen);
      if (nid != null) return nid;
    }
  }
  return null;
}

const matchMarketsCache = new Map();

const matchMarketsInflight = new Map();
const MARKETS_TTL_MS = 30000;          // served instantly while younger than this
const MARKETS_STALE_MS = 45 * 60000;   // served instantly (and refreshed in the background) up to this age. Bet placement passes its own stricter maxAgeMs, so prices are still re-verified when a bet is placed.
const MARKETS_FAST_TIMEOUT_MS = 6000;  // per-request cap for these per-fixture lookups

// opts.maxAgeMs: the caller will not accept a copy older than this (e.g. placing
// a LIVE bet needs prices younger than ~45s). Older copies are refreshed before
// answering instead of being served stale.
async function getMatchMarkets(providerMatchId, sportName = 'football', opts) {
  const id = String(providerMatchId || '').trim();
  if (!id) return { markets: [], bookmakers: [] };
  const name = String(sportName || 'football').toLowerCase();
  const cacheKey = name + ':' + id;
  const maxAge = opts && Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : MARKETS_STALE_MS;

  const cached = matchMarketsCache.get(cacheKey);
  const age = cached ? Date.now() - cached.ts : Infinity;
  if (cached && cached.data && cached.data.markets.length > 1 && age < maxAge && cached.data.full) {   // a light crawler list is not enough for a customer
    if (age < MARKETS_TTL_MS) return cached.data;
    if (age < MARKETS_STALE_MS) {           // stale-while-revalidate: answer now, refresh behind the scenes
      refreshMatchMarkets(id, name, cacheKey).catch(() => {});
      return cached.data;
    }
  }
  // Only the light crawler list is cached: a default caller (the match page) is answered with it AT ONCE and the full list
  // is fetched behind the scenes. Callers that pass their own maxAgeMs (bet placement, settlement, counts) still wait for the full list.
  if (cached && cached.data && !cached.data.full && cached.data.markets.length > 1 && age < MARKETS_STALE_MS && !(opts && Number.isFinite(opts.maxAgeMs))) {
    refreshMatchMarkets(id, name, cacheKey).catch(() => {});
    return cached.data;
  }
  const releaseCrawler = holdCrawler(8000);
  return refreshMatchMarkets(id, name, cacheKey).finally(releaseCrawler);
}

// A bet is being placed right now: heavy background refreshes elsewhere (fixture feed warmer)
// skip a beat so the server's single CPU is free to answer the bet immediately.
let betBusyUntil = 0;
function noteBetPlacing(ms) { betBusyUntil = Math.max(betBusyUntil, Date.now() + (ms || 4000)); }
function betIsPlacing() { return Date.now() < betBusyUntil; }

// Pauses the background crawler while a customer is waiting (auto-released after
// maxMs at the latest, so a stuck lookup can never freeze the crawler).
function holdCrawler(maxMs) {
  userMarketsActive++;
  let done = false;
  const release = () => {
    if (done) return; done = true; clearTimeout(timer);
    userMarketsActive = Math.max(0, userMarketsActive - 1);
    if (userMarketsActive === 0) { const rt = setTimeout(pumpWarm, 1500); if (rt && typeof rt.unref === 'function') rt.unref(); }   // let the crawler resume shortly after (Workers' setTimeout may not return an object with unref)
  };
  const timer = setTimeout(release, maxMs || 5000); if (timer.unref) timer.unref();
  return release;
}

// Age (ms) of the cached market list for a fixture, Infinity when none/thin.
// How many markets the match page will show for this game (settleable ones with a price), straight from memory.
// null = the full market list for this game is not in memory (yet): nothing is guessed.
function cachedMarketCount(providerMatchId, sportName = 'football') {
  const c = matchMarketsCache.get(String(sportName || 'football').toLowerCase() + ':' + String(providerMatchId || '').trim());
  if (!c || !c.data || !Array.isArray(c.data.markets) || c.data.markets.length < 2) return null;
  const rules = require('../services/marketRules');
  const seen = new Set(); let n = 0;
  for (const mk of c.data.markets) {
    if (!require('../services/marketOffer').canOffer(String(mk.name || mk.label || ''))) continue;
    if (!(mk.selections || []).some(o => Number.isFinite(Number(o.odds)) && Number(o.odds) > 1)) continue;
    const nm = String(mk.name || '').trim().toLowerCase();
    if (nm) { const sig = nm + '|' + (mk.selections || []).map(o => String(o && (o.name || o.key) || '').trim().toLowerCase()).sort().join('/'); if (seen.has(sig)) continue; seen.add(sig); }
    n++;
  }
  return n;
}

function marketsCacheAge(providerMatchId, sportName = 'football') {
  const c = matchMarketsCache.get(String(sportName || 'football').toLowerCase() + ':' + String(providerMatchId || '').trim());
  return (c && c.data && c.data.markets.length > 1) ? Date.now() - c.ts : Infinity;
}

const endpointStats = new Map();   // endpoint -> { tries, useful, last }
// Safety net for the learner below: it judges an endpoint over ALL fixtures together, so an
// endpoint that only serves one kind of game (e.g. not-yet-started ones) can be written off
// while the crawler is busy with live games - and then every game of that kind fails. A fixture
// that comes back with no markets therefore gets ONE more round that asks every endpoint
// (at most once per 45s per fixture); any endpoint that answers is un-skipped for good.
const lastFullRound = new Map();
function fullRoundDue(key) {
  const now = Date.now();
  if (now - (lastFullRound.get(key) || 0) < 45000) return false;
  lastFullRound.set(key, now);
  return true;
}
function shouldSkipEndpoint(st) {
  if (st.tries < 8 || st.useful > 0) return false;
  if (Date.now() - st.last > 20 * 60000) return false;           // time to probe again
  for (const v of endpointStats.values()) if (v.useful > 0) return true;   // only skip once something else works
  return false;
}

// Background market crawler queue: 4 at a time, de-duplicated. A job always does
// a REAL refresh (not "serve stale and refresh later"), so the queue is the true
// throttle on upstream load. maxAgeMs = how fresh the cached copy must be to skip.
const warmQueue = [];
const warmKeys = new Set();
const lastWarmTry = new Map();      // key -> time of last attempt (also for games with no extra markets)
const recentWarm = [];              // last results: true when a rich list came back
let warmActive = 0;
let warmPausedUntil = 0;
// opts.front: this game is on a customer's screen RIGHT NOW -> it jumps the queue (newest request first) and is
// dropped if it has not started within opts.expireMs (the customer has scrolled on by then).
function queueWarmMarkets(providerMatchId, sportName, onDone, maxAgeMs, opts) {
  const id = String(providerMatchId || '').trim();
  const name = String(sportName || 'football').toLowerCase();
  if (!id || Date.now() < warmPausedUntil) return false;
  const key = name + ':' + id;
  const maxAge = Number.isFinite(maxAgeMs) ? maxAgeMs : 9 * 60000;
  const front = !!(opts && opts.front);
  if (marketsCacheAge(id, name) < maxAge || warmKeys.has(key)) return false;
  if (warmQueue.length >= 60) {
    if (!front) return false;
    const dropped = warmQueue.pop();                       // make room: the oldest waiting job is the least useful
    if (dropped) warmKeys.delete(dropped.key);
  }
  if (Date.now() - (lastWarmTry.get(key) || 0) < maxAge) return false;
  warmKeys.add(key);
  lastWarmTry.set(key, Date.now());
  const job = { id, name, key, onDone, expires: front && opts.expireMs ? Date.now() + opts.expireMs : 0 };
  if (front) warmQueue.unshift(job); else warmQueue.push(job);
  pumpWarm();
  return true;
}
// A customer opening a match always outranks the background crawler: while any
// customer-facing markets lookup is in flight the crawler starts no new jobs
// (each job fans out ~14 upstream requests, which starved real users).
let userMarketsActive = 0;
const WARM_CONCURRENCY = Number(process.env.SOFABETS_WARM_CONCURRENCY || 3);
function pumpWarm() {
  while (warmActive < WARM_CONCURRENCY && warmQueue.length && Date.now() >= warmPausedUntil && userMarketsActive === 0) {
    const job = warmQueue.shift();
    // skip jobs the customer has already scrolled past, or whose markets arrived meanwhile (e.g. they tapped the game)
    if ((job.expires && Date.now() > job.expires) || marketsCacheAge(job.id, job.name) < 45000) { warmKeys.delete(job.key); continue; }
    warmActive++;
    refreshMatchMarkets(job.id, job.name, job.key, true)      // background: the light endpoints only, as before
      .then(d => {
        const ok = !!(d && Array.isArray(d.markets) && d.markets.length > 1);
        recentWarm.push(ok); if (recentWarm.length > 30) recentWarm.shift();
        if (ok && job.onDone) job.onDone(d);
        // Everything failing at once = upstream unhappy (rate limit / outage): ease off for a minute.
        if (recentWarm.length >= 30 && !recentWarm.some(Boolean)) { warmPausedUntil = Date.now() + 60000; recentWarm.length = 0; console.warn('[sofaBetsProvider] market crawler paused 60s: no market lists coming back'); }
      })
      .catch(() => {})
      .finally(() => { warmActive--; warmKeys.delete(job.key); pumpWarm(); });
  }
}
function warmQueueSize() { return warmQueue.length + warmActive; }
function marketsCacheSize() { return matchMarketsCache.size; }

// Keep memory bounded: forget market lists / attempt times older than 3 hours.
if (!process.env.SAFARIBET_WORKER_RUNTIME) setInterval(() => {
  const cutoff = Date.now() - 3 * 3600000;
  for (const [k, v] of matchMarketsCache) if (!v || v.ts < cutoff) matchMarketsCache.delete(k);
  for (const [k, t] of lastWarmTry) if (t < cutoff) lastWarmTry.delete(k);
  for (const [k, t] of lastFullRound) if (t < cutoff) lastFullRound.delete(k);
}, 10 * 60000).unref();

function refreshMatchMarkets(id, name, cacheKey, background) {
  const ik = background ? cacheKey + ':bg' : cacheKey;
  if (matchMarketsInflight.has(ik)) return matchMarketsInflight.get(ik);
  const p = fetchMatchMarketsParallel(id, name, cacheKey, !!background).finally(() => matchMarketsInflight.delete(ik));
  matchMarketsInflight.set(ik, p);
  return p;
}

// Every exact-fixture endpoint is asked AT THE SAME TIME (previously one after
// another, each with its own retry/timeout), and the answer is returned as soon
// as one of them yields a real market list. Identity rules are unchanged: a
// payload is only used when the item's own id equals the requested id.
function fetchMatchMarketsParallel(id, name, cacheKey, background) {
  const sportIds = Array.from(new Set([...(SPORT_ID_CANDIDATES[name] || []), SPORT_IDS[name]].filter(Number.isFinite)));
  const result = { markets: [], bookmakers: [], full: !background };   // full: the complete list (a customer opened the game) vs the light crawler list
  const hosts = Array.from(new Set([...BASES, 'https://feed.sofabets.com']));
  // Endpoint learning: some host/path combinations never return markets (404,
  // wrong shape). After enough failed tries they are skipped (re-probed every 20
  // min) so each lookup only asks the endpoints that actually work - far fewer
  // requests, no 429s, quicker answers. The dedicated live endpoint is never skipped.
  const epKey = (base, path) => base + String(path).split(encodeURIComponent(id)).join(':id');
  let ignoreSkip = false, skipped = 0;
  const errs = [];
  const get = async (base, path, query) => {
    const k = epKey(base, path);
    const st = endpointStats.get(k) || { tries: 0, useful: 0, last: 0 };
    if (!ignoreSkip && !String(path).startsWith('/api/live-games/') && !String(path).startsWith('/api/fixture-markets/') && shouldSkipEndpoint(st)) { skipped++; throw new Error('skipped endpoint (no markets so far)'); }
    st.tries++; st.last = Date.now(); endpointStats.set(k, st);
    return sofaFetch(base, path, query || {}, 2, MARKETS_FAST_TIMEOUT_MS);
  };

  // The exact fixture's own details (teams, league, kick-off, status) when the same payload that carried the markets also
  // carries them. Identity rule is unchanged: only accepted when the payload's OWN id equals the requested id. This lets
  // bet placement confirm fixture + markets in ONE round instead of crawling the catalogue for the fixture separately.
  const captureFixture = payload => {
    try {
      const src = payload && payload.fixture && typeof payload.fixture === 'object' ? payload.fixture : payload;
      if (!src || typeof src !== 'object' || Array.isArray(src)) return;
      if (String(findIdInPayload(src) == null ? '' : findIdInPayload(src)).trim() !== String(id)) return;
      const nm = safeNormalizeMatch(src);
      if (nm && String(nm.providerMatchId).trim() === String(id) && nm.homeTeam && nm.awayTeam) result.fixture = nm;
    } catch (_) {}
  };
  let fullListSeen = false;   // a /api/fixture-markets answer with a real market list has arrived

  const saveIfRicher = (payload, source) => {
    try {
      captureFixture(payload);
      const markets = normalizeMarketList(payload && payload.fixture || payload);
      if (Array.isArray(markets) && markets.length > 1) {
        const k = String(source).split(String(id)).join(':id').replace(/:item$/, '');
        const st = endpointStats.get(k) || { tries: 0, useful: 0, last: 0 };
        st.useful++; endpointStats.set(k, st);
      }
      if (!Array.isArray(markets) || markets.length <= result.markets.length) return;
      result.markets = markets;
      result.bookmakers = Array.from(new Set(markets.flatMap(m => [m.bookmaker, ...((m.selections || []).map(x => x.bookmaker))].filter(Boolean))));
      matchMarketsCache.set(cacheKey, { ts: Date.now(), data: result });   // visible to other requests immediately
      console.log(`[sofaBetsProvider] rich markets ${id}: ${markets.length} via ${source}`);
    } catch (err) {
      console.warn(`[sofaBetsProvider] market normalize failed ${id} via ${source}: ${err.message}`);
    }
  };

  const runRound = () => {
  const tasks = [];
  let fmPending = 0;     // /api/fixture-markets requests still running: the round does not end on the first (light) list while these are out
  // Dedicated live endpoint first in the list (path carries the exact fixture id)
  for (const base of hosts) {
    tasks.push((async () => {
      const payload = await get(base, `/api/live-games/markets/${encodeURIComponent(id)}`);
      const items = extractItems(payload);
      if (items.length > 1) return;
      const candidate = items.find(it => findIdInPayload(it) === id) || payload;
      const foundId = findIdInPayload(candidate) || findIdInPayload(payload);
      if (foundId === id) saveIfRicher(candidate, `${base}/api/live-games/markets/${id}`);
    })());
  }
  // The endpoint the SofaBets website itself uses for a game's FULL market list (found in its page code).
  // /api/live-games/markets/<id> returns only the first ~15 markets of a game that really has 100+, so this one is asked
  // as well and the richest list wins. The id is in the path; a payload that names a different fixture is rejected.
  if (!background) for (const base of hosts) {
    fmPending++;
    tasks.push((async () => {
      try {
        const payload = await get(base, `/api/fixture-markets/${encodeURIComponent(id)}`);
        const foundId = findIdInPayload(payload && payload.fixture || payload);
        if (foundId != null && String(foundId) !== String(id)) return;
        saveIfRicher(payload, `${base}/api/fixture-markets/${id}`);
        try { const ml = normalizeMarketList(payload && payload.fixture || payload); if (Array.isArray(ml) && ml.length > 1) fullListSeen = true; } catch (_) {}
      } finally { fmPending--; }
    })());
  }
  // Exact fixture on the catalogue endpoint
  for (const sportId of sportIds) for (const base of BASES) {
    tasks.push((async () => {
      const payload = await get(base, '/api/fixtures-by-sport', { sportId: String(sportId), fixtureId: id, page: '1', limit: '1' });
      for (const item of extractItems(payload)) {
        const itemId = String(pick(item, ['id', 'fixtureId', 'fixture_id', 'eventId', 'event_id', 'matchId', 'match_id'])).trim();
        if (itemId === id) saveIfRicher(item, `${base}/api/fixtures-by-sport:item`);
      }
    })());
  }
  // Direct per-fixture endpoints
  const directPaths = [`/api/fixtures/${encodeURIComponent(id)}/markets`, `/api/events/${encodeURIComponent(id)}/markets`,
    `/api/fixtures/${encodeURIComponent(id)}`, `/api/matches/${encodeURIComponent(id)}`, `/api/events/${encodeURIComponent(id)}`];
  for (const base of BASES) for (const path of directPaths) {
    tasks.push((async () => {
      const payload = await get(base, path);
      const items = extractItems(payload);
      if (items.length > 1) return;   // a list echo, not a per-fixture endpoint
      const candidate = items.find(it => findIdInPayload(it) === id) || payload;
      const foundId = findIdInPayload(candidate) || findIdInPayload(payload);
      if (foundId == null || foundId !== id) return;
      saveIfRicher(candidate, `${base}${path}`);
    })());
  }

  return new Promise(resolve => {
    let pending = tasks.length, done = false, graceTimer = null;
    const finish = () => {
      if (done) return; done = true; if (graceTimer) clearTimeout(graceTimer);
      // A refresh that came back thin (provider hiccup) must never replace a good market list already in memory.
      const prev = matchMarketsCache.get(cacheKey);
      if (!(prev && prev.data && Array.isArray(prev.data.markets) && prev.data.markets.length > 1 && result.markets.length <= 1 && Date.now() - prev.ts < 3 * 3600000)) {
        matchMarketsCache.set(cacheKey, { ts: Date.now(), data: result });
      }
      console.log(`[sofaBetsProvider] final rich markets ${id}: ${result.markets.length}`);
      if (result.markets.length <= 1) console.warn(`[sofaBetsProvider] NO rich markets ${id} (${name}${ignoreSkip ? ', all endpoints asked' : ''}): ${tasks.length} requests, ${skipped} skipped; errors: ${Array.from(new Set(errs)).slice(0, 5).join(' | ') || 'none (endpoints answered but nothing matched this fixture)'}`);
      resolve(result);
    };
    const check = () => {
      // Once ONE host has delivered the full list there is no reason to wait for the other host (a dead/slow secondary host
      // used to hold every lookup for its whole 6 s timeout).
      if (result.markets.length > 1 && !graceTimer && !done && (fmPending <= 0 || fullListSeen)) graceTimer = setTimeout(finish, 350);  // brief window for a richer copy
      if (pending === 0) finish();
    };
    tasks.forEach(t => t.then(() => {}, e => { if (errs.length < 40) errs.push(String(e && e.message || e).replace(/https?:\/\/[^ ]+/g, '').slice(0, 70)); }).then(() => { pending--; check(); }));
    if (!tasks.length) finish();
  });
  };   // end runRound

  return runRound().then(r => {
    if (r.markets.length > 1 || !skipped || !fullRoundDue(cacheKey)) return r;
    ignoreSkip = true;   // second chance: ask every endpoint, including the ones the learner wrote off
    return runRound();
  });
}

// Single source of truth for resolving a SofaBets fixture by its exact
// provider id, used by every route instead of each one deciding for itself
// whether to check the live feed or the prematch catalogue. This matters
// because SafariBet's main football pipeline uses the exact same bare
// `sofabets_<id>` id whether a fixture is upcoming or has already kicked
// off — there is no "live_" marker to go by — so a naive "only check the
// live feed when the id says live" check silently breaks the moment a
// fixture the user is looking at goes live. Both getMatchById and
// getLiveMatchById already enforce exact-id identity on their own, so
// whichever one confirms the fixture is trusted as-is; this function only
// decides which order to try them in.
const resolveInflight = new Map();
function resolveExactFixture(providerId, sportName, options = {}) {
  const key = [providerId, sportName, !!(options && options.rich), !!(options && options.preferLive)].join(':');
  if (resolveInflight.has(key)) return resolveInflight.get(key);
  const p = resolveExactFixtureUncached(providerId, sportName, options).finally(() => resolveInflight.delete(key));
  resolveInflight.set(key, p);
  return p;
}
async function resolveExactFixtureUncached(providerId, sportName, options = {}) {
  const rich = !!(options && options.rich);
  const preferLive = !!(options && options.preferLive);

  const tryLive = () => getLiveMatchById(providerId, sportName, { rich }).catch(() => null);
  const tryPrematch = () => getMatchById(providerId, sportName, { rich }).catch(() => null);

  // Both lookups enforce exact provider-id identity on their own. They are
  // started together (the prematch catalogue crawl can be slow, and waiting for
  // it before even asking the live feed was a big part of the delay). The live
  // feed answer wins when it confirms the fixture; otherwise the prematch
  // answer is used. preferLive only affects which is awaited first.
  const livePromise = tryLive();
  const prePromise = tryPrematch();
  prePromise.catch(() => {}); livePromise.catch(() => {});
  const live = await livePromise;
  if (live) return live;
  return await prePromise;
}

async function getLiveMatchById(providerMatchId, sportName = 'football', options = {}) {
  const id = String(providerMatchId || '').trim();
  if (!id) return null;

  // Live IDs are resolved from the live feed by exact provider identity.
  // Never substitute a first, nearest, or team-name-matched fixture.
  try {
    const liveMatches = await fetchLiveFootballFixtures(sportName, options && options.maxStaleMs != null ? { maxStaleMs: options.maxStaleMs } : undefined);
    const exact = liveMatches.find(m => String(m?.providerMatchId || '').trim() === id);
    if (!exact) return null;

    if (options && options.rich === true &&
        (!Array.isArray(exact.markets) || exact.markets.length <= 1)) {
      try {
        const details = await getMatchMarkets(id, sportName);
        if (details && Array.isArray(details.markets) && details.markets.length > (exact.markets || []).length) {
          const merged = new Map();
          for (const m of (exact.markets || [])) merged.set(String(m.key) + ':' + String(m.name), m);
          for (const m of details.markets) {
            const k = String(m.key) + ':' + String(m.name);
            if (!merged.has(k)) merged.set(k, m);
          }
          exact.markets = dedupeMarketsByName(Array.from(merged.values()));
          exact.bookmakers = Array.from(new Set([...(exact.bookmakers || []), ...(details.bookmakers || [])]));
          exact.odds = exact.odds || {};
          exact.odds.markets = exact.markets;
          exact.odds.bookmakers = exact.bookmakers;
        }
      } catch (_) {}
    }

    return String(exact.providerMatchId) === id ? exact : null;
  } catch (_) {
    return null;
  }
}

async function getMatchById(providerMatchId, sportName = 'football', options = {}) {
  const rich = options && options.rich === true;
  const id = String(providerMatchId || '').trim();
  if (!id) return null;

  const sport = String(sportName || 'football').toLowerCase();
  const candidates = Array.from(new Set([
    ...(SPORT_ID_CANDIDATES[sport] || []),
    SPORT_IDS[sport]
  ].filter(Number.isFinite)));

  // STEP 1 — resolve the EXACT fixture. Prefer provider endpoints that are
  // explicitly keyed by the requested fixture id, then use the paginated
  // catalogue as a strict exact-id fallback. Never accept a payload merely
  // because it came from an endpoint containing the requested id in the URL.
  // The returned object's own id must match the requested provider id.
  let best = null;
  let bestMarketCount = -1;

  const acceptExact = (item, source) => {
    if (!item || typeof item !== 'object') return;
    const itemId = findIdInPayload(item);
    if (itemId !== id) return;
    const normalized = safeNormalizeMatch(item);
    if (!normalized || String(normalized.providerMatchId).trim() !== id) return;
    const marketCount = Array.isArray(normalized.markets) ? normalized.markets.length : 0;
    if (!best || marketCount > bestMarketCount) {
      best = normalized;
      bestMarketCount = marketCount;
      console.log(`[sofaBetsProvider] exact fixture ${id} via ${source}`);
    }
  };

  // These endpoints are the most reliable way to resolve a known provider
  // fixture. Some installations expose one or more of them; unsuccessful or
  // shape-mismatched responses are simply ignored.
  const directPaths = [
    `/api/fixtures/${encodeURIComponent(id)}`,
    `/api/matches/${encodeURIComponent(id)}`,
    `/api/events/${encodeURIComponent(id)}`
  ];

  // FAST MODE (bet placement): a customer is waiting, so every exact-id endpoint is asked AT THE SAME TIME with a short
  // timeout and no retry sleeps, and the multi-page catalogue crawl is skipped. The sequential walk below needs
  // 6 round trips (12 s timeout + retry each) before it even starts crawling, which can never fit a placement budget.
  // Identity is unchanged: acceptExact() only keeps an item whose OWN id equals the requested id.
  if (options && options.fast === true) {
    const tasks = [];
    for (const base of BASES) {
      for (const path of directPaths) {
        tasks.push(sofaFetch(base, path, {}, 2, MARKETS_FAST_TIMEOUT_MS).then(payload => {
          const items = extractItems(payload);
          if (items.length > 1) return;
          if (items.length === 1) acceptExact(items[0], `${base}${path}`);
          else if (payload && typeof payload === 'object' && !Array.isArray(payload)) acceptExact(payload.fixture || payload.event || payload.match || payload, `${base}${path}`);
        }));
      }
      for (const sportId of candidates) {
        tasks.push(sofaFetch(base, '/api/fixtures-by-sport', { sportId: String(sportId), fixtureId: id, page: '1', limit: '1' }, 2, MARKETS_FAST_TIMEOUT_MS).then(payload => {
          for (const item of extractItems(payload)) acceptExact(item, `${base}/api/fixtures-by-sport:fixtureId`);
        }));
      }
    }
    // Return the moment the first exact fixture is confirmed (or when every request has failed).
    await new Promise(resolve => {
      let pending = tasks.length;
      if (!pending) return resolve();
      for (const t of tasks) t.then(() => {}, () => {}).then(() => { pending--; if (best || pending === 0) resolve(); });
    });
    return best;
  }
  for (const base of BASES) {
    for (const path of directPaths) {
      try {
        const payload = await sofaFetch(base, path, {});
        const items = extractItems(payload);
        if (items.length > 1) continue;
        if (items.length === 1) acceptExact(items[0], `${base}${path}`);
        else if (payload && typeof payload === 'object' && !Array.isArray(payload)) acceptExact(payload.fixture || payload.event || payload.match || payload, `${base}${path}`);
      } catch (_) {}
    }
  }

  // Catalogue fallback: still exact-id only, and every candidate sport is
  // checked so a generic/mistaken sport parameter can never substitute a
  // different fixture.
  for (const sportId of candidates) {
    for (const base of BASES) {
      try {
        for (let page = 1; page <= 100; page++) {
          const payload = await sofaFetch(
            base,
            '/api/fixtures-by-sport',
            {
              sportId: String(sportId),
              page: String(page),
              limit: '100'
            }
          );

          const items = extractItems(payload);
          if (!items.length) break;

          const item = items.find(x =>
            String(pick(x, [
              'id',
              'fixtureId',
              'fixture_id',
              'eventId',
              'event_id',
              'matchId',
              'match_id'
            ])).trim() === id
          );

          if (item) acceptExact(item, `${base}/api/fixtures-by-sport:${sportId}:page${page}`);

          // Exact fixture handled for this host. Continue with other hosts
          // in case one of them carries a richer, still-validated, copy.
          if (item) break;

          const more =
            payload &&
            (
              payload.hasMore ??
              payload.has_more ??
              payload.pagination?.hasMore ??
              payload.pagination?.has_more
            );

          if (more === false) break;
          if (items.length < 100) break;
        }
      } catch (_) {}
    }
  }

  // The exact fixture could not be confirmed anywhere. Per policy, never
  // fabricate a match record or hand back markets with no verified owner.
  if (!best) return null;

  // STEP 2 — only reach for the supplementary lookup when this fixture's own
  // embedded data didn't already carry more than the basic Match Result
  // market. This keeps the common case fast (no extra requests needed) and,
  // more importantly, means the riskier lookup is never given the chance to
  // clobber markets we've already confirmed belong to this exact fixture.
  if (rich && bestMarketCount <= 1) {
    try {
      const details = await getMatchMarkets(id, sport);
      if (details && Array.isArray(details.markets) && details.markets.length > bestMarketCount) {
        // Merge, never replace: keep every market already confirmed for this
        // fixture and only add markets that aren't already present.
        const merged = new Map();
        for (const m of (best.markets || [])) merged.set(m.key + ':' + m.name, m);
        for (const m of details.markets) {
          const k = m.key + ':' + m.name;
          if (!merged.has(k)) merged.set(k, m);
        }
        const mergedMarkets = dedupeMarketsByName(Array.from(merged.values()));
        const mergedBookmakers = Array.from(new Set([...(best.bookmakers || []), ...(details.bookmakers || [])]));

        best.markets = mergedMarkets;
        best.bookmakers = mergedBookmakers;
        best.odds = best.odds || {};
        best.odds.markets = mergedMarkets;
        best.odds.bookmakers = mergedBookmakers;

        console.log(`[sofaBetsProvider] getMatchById enriched ${id}: ${bestMarketCount} -> ${mergedMarkets.length} markets`);
      }
    } catch (_) {}
  }

  return best;
}

// SofaBets sends `total_markets` on every fixture of its lists: the exact number its own site shows. Kept per fixture id.
const TOTAL_MARKETS = new Map();
function normalizeMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const nestedFixture = raw.fixture && typeof raw.fixture === 'object' ? raw.fixture : {};
  const nestedTeams = raw.teams && typeof raw.teams === 'object' ? raw.teams : {};
  const nestedLeague = raw.league && typeof raw.league === 'object' ? raw.league : {};
  const source = Object.assign({}, nestedFixture, raw);

  const externalId = pick(source, ['id', 'fixtureId', 'fixture_id', 'externalId', 'eventId', 'event_id', 'matchId', 'match_id'])
    || pick(nestedFixture, ['id', 'fixtureId', 'fixture_id']);
  if (externalId == null) return null;

  let home = teamName(pick(source, ['homeTeam', 'home_team', 'home']))
    || teamName(nestedTeams.home) || teamName(nestedTeams.Home);
  let away = teamName(pick(source, ['awayTeam', 'away_team', 'away']))
    || teamName(nestedTeams.away) || teamName(nestedTeams.Away);

  // SofaBets' public fixture payload commonly uses fixture_name:
  // "Home Team v Away Team" rather than separate home/away fields.
  const fixtureName = pick(source, ['fixture_name', 'fixtureName', 'match_name', 'matchName']);
  if ((!home || !away) && fixtureName) {
    const parts = String(fixtureName).split(/\s+v\s+|\s+vs\.?\s+/i);
    if (parts.length >= 2) {
      home = home || parts[0].trim();
      away = away || parts.slice(1).join(' v ').trim();
    }
  }
  if (!home || !away) return null;

  try { harvestTeamLogos(raw, source, nestedTeams, home, away); } catch (_) {}

  const competition = teamName(pick(source, ['competition', 'league', 'competitionName', 'competition_name', 'tournament', 'championship', 'league_name', 'leagueName']))
    || teamName(nestedLeague);

  const kickoff = pick(source, [
    'startTime', 'start_time', 'date', 'kickoff', 'kickoffTime', 'kickoff_time',
    'scheduled', 'scheduledAt', 'startDate', 'start_date', 'eventDate', 'event_date', 'start_time_utc', 'startTimeUtc'
  ]);

  let utcDate = null;
  if (kickoff != null) {
    // SofaBets feeds may expose kickoff as ISO text OR Unix epoch seconds.
    // Date(number) interprets numbers as milliseconds, which can turn a valid
    // 2026 kickoff into a 1970 date and makes getMatchesForDate() return 0.
    let d;
    if (typeof kickoff === 'number' || (typeof kickoff === 'string' && /^\d{9,13}$/.test(kickoff.trim()))) {
      const n = Number(kickoff);
      d = new Date(n < 100000000000 ? n * 1000 : n);
    } else {
      // A date-time with no zone ("2026-11-02 20:00:00") would be read in the SERVER's own timezone, shifting every
      // kick-off by the host's offset. The feed's times are UTC, so say so explicitly.
      let k = kickoff;
      if (typeof k === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(k.trim())) k = k.trim().replace(' ', 'T') + 'Z';
      d = new Date(k);
    }
    if (Number.isFinite(d.getTime())) utcDate = d.toISOString();
  }

  const status = parseStatus(source, utcDate);
  // SofaBets live payloads are not always shaped like the fixture payload.
  // Scores can arrive under score/liveScore/scores/scoreboard/result or as
  // flat home_score/away_score fields. Normalize all common forms here so
  // the UI receives the REAL live score instead of only the LIVE label.
  function numericScore(value, depth = 0) {
    if (value == null || depth > 4) return null;
    if (typeof value === 'number' && Number.isFinite(value)) return Number(value);
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text) return null;
      // Some live SofaBets payloads expose a score as a compact string such as
      // "1", "1.0", or "1 - 0". The pair form is handled by scorePair.
      const n = Number(text);
      return Number.isFinite(n) ? n : null;
    }
    if (typeof value === 'object' && !Array.isArray(value)) {
      const nested = pick(value, [
        'current', 'value', 'score', 'goals', 'goal', 'total', 'display',
        'currentScore', 'current_score', 'number'
      ]);
      return numericScore(nested, depth + 1);
    }
    return null;
  }
  function scorePair(node) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    const hRaw = pick(node, ['home', 'Home', 'homeScore', 'home_score', 'scoreHome', 'score_home', 'home_score_live', 'live_home_score', 'homeGoals', 'home_goals', 'home_score_current']);
    const aRaw = pick(node, ['away', 'Away', 'awayScore', 'away_score', 'scoreAway', 'score_away', 'away_score_live', 'live_away_score', 'awayGoals', 'away_goals', 'away_score_current']);
    const h = numericScore(hRaw);
    const a = numericScore(aRaw);
    if (h != null && a != null) return { home: h, away: a };

    // Also accept a score string/object with a compact result like "2-1".
    for (const key of ['score', 'liveScore', 'live_score', 'currentScore', 'current_score', 'result']) {
      const value = node[key];
      if (typeof value === 'string') {
        const m = value.match(/(\d+)\s*[-:]\s*(\d+)/);
        if (m) return { home: Number(m[1]), away: Number(m[2]) };
      }
    }
    return null;
  }
  function findScore(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 5) return null;
    const direct = scorePair(node);
    if (direct) return direct;
    const preferred = ['score', 'liveScore', 'live_score', 'scores', 'scoreboard', 'currentScore', 'current_score', 'result', 'live', 'inPlay', 'in_play'];
    for (const key of preferred) {
      if (node[key] && typeof node[key] === 'object') {
        const found = findScore(node[key], depth + 1);
        if (found) return found;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (preferred.includes(key)) continue;
      if (value && typeof value === 'object') {
        const found = findScore(value, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }
  const parsedScore = findScore(source);
  const homeScore = parsedScore ? parsedScore.home : null;
  const awayScore = parsedScore ? parsedScore.away : null;
  const hasScore = !!parsedScore;

  // Explicit first-half score, only from clearly named fields (never guessed).
  function findHalfTime(node) {
    if (!node || typeof node !== 'object') return null;
    const keys = ['halfTimeScore', 'half_time_score', 'halftimeScore', 'htScore', 'ht_score', 'halfTime', 'half_time', 'halftime', 'ht', 'firstHalfScore', 'first_half_score'];
    for (const holder of [node, node.score, node.scores, node.result]) {
      if (!holder || typeof holder !== 'object') continue;
      for (const k of keys) {
        const v = holder[k];
        if (v == null) continue;
        if (typeof v === 'string') { const m = v.match(/(\d+)\s*[-:]\s*(\d+)/); if (m) return { home: Number(m[1]), away: Number(m[2]) }; continue; }
        const pair = scorePair(v);
        if (pair) return pair;
      }
    }
    for (const holder of [node, node.score, node.scores]) {
      if (!holder || typeof holder !== 'object') continue;
      const arr = holder.periods || holder.periodScores || holder.period_scores || holder.byPeriod;
      if (Array.isArray(arr)) {
        const first = arr.find(x => x && /^(1h|1|first|1st|ht|first[\s_-]?half|1st[\s_-]?half|half[\s_-]?time)$/i.test(String(pick(x, ['period', 'name', 'label', 'type', 'key', 'number']) ?? '')));
        const pair = first && scorePair(first);
        if (pair) return pair;
      }
    }
    return null;
  }
  const halfTimeScore = findHalfTime(source);
  if (!global.__sbRawKeysLogged) {
    global.__sbRawKeysLogged = true;
    try { console.log('[sofaBetsProvider] raw fixture keys:', Object.keys(source).slice(0, 60).join(','), '| score object:', source.score && typeof source.score === 'object' ? Object.keys(source.score).join(',') : typeof source.score); } catch (e) {}
  }
  const statusRaw = String(pick(source, ['status', 'matchStatus', 'match_status', 'gameStatus', 'eventStatus', 'state', 'period', 'phase']) || '');

  const odds = parseOdds(source, home, away);
  const rawMarkets = extractMarketArrays(source);
  const markets = rawMarkets.map((market, index) => {
    if (!market || typeof market !== 'object') return null;
    const selections = market.outcomes || market.selections || market.options || market.choices || market.bets || market.betOffers || [];
    const normalizedSelections = Array.isArray(selections) ? selections.map((selection, si) => {
      if (!selection || typeof selection !== 'object') return null;
      const price = pick(selection, ['odds', 'odd', 'price', 'value', 'decimalOdds', 'decimalValue', 'decimal_value', 'oddsDecimal']);
      const selectionId = pick(selection, ['id', 'selectionId', 'selection_id', 'outcomeId', 'outcome_id', 'choiceId']);
      const selectionKey = pick(selection, ['key', 'selectionKey', 'selection_key', 'outcomeKey', 'outcome_key', 'name', 'label']);
      return {
        id: selectionId != null ? String(selectionId) : null,
        key: String(selectionKey != null ? selectionKey : (selectionId != null ? selectionId : ('selection_' + si))),
        name: String(pick(selection, ['name', 'label', 'selectionName', 'selection_name', 'outcomeName']) || ('Selection ' + (si + 1))),
        odds: Number.isFinite(Number(price)) ? Number(price) : null,
        providerResult: officialResultOf(selection, marketSettledFlag(market)),
        suspended: isSuspendedObj(selection) || isSuspendedObj(market),
        bookmaker: pick(selection, ['bookmaker', 'bookmakerName', 'bookmaker_name', 'provider']) || null
      };
    }).filter(Boolean) : [];
    const marketId = pick(market, ['id', 'marketId', 'market_id']);
    const marketKey = pick(market, ['key', 'type', 'marketType', 'market_type']);
    return {
      id: marketId != null ? String(marketId) : null,
      key: String(marketKey != null ? marketKey : (marketId != null ? marketId : ('market_' + index))),
      name: String(pick(market, ['label', 'name', 'marketType', 'marketName', 'market_name', 'type']) || 'Market'),
      selections: normalizedSelections,
      providerSettled: marketSettledFlag(market),
      suspended: isSuspendedObj(market),
      bookmaker: pick(market, ['bookmaker', 'bookmakerName', 'bookmaker_name', 'provider']) || null
    };
  }).filter(Boolean);
  const bookmakers = Array.from(new Set(markets.flatMap(m => [m.bookmaker, ...m.selections.map(s => s.bookmaker)].filter(Boolean))));
  const marketOdds = odds || (markets.length ? { markets, bookmakers } : null);
  if (marketOdds && !marketOdds.markets) {
    marketOdds.markets = markets;
    marketOdds.bookmakers = bookmakers;
  }
  let minute = pick(source, ['minute', 'liveMinute', 'matchMinute', 'elapsed', 'elapsedMinutes']);
  const sportRaw = teamName(pick(source, ['sport', 'sportName', 'sport_name', 'sportSlug', 'sport_slug', 'sportType'])) || teamName(source.sport) || null;
  // SofaBets sends the real football clock as live_clock "60:23" (counting UP). Without reading it the app only had an
  // estimate ("1H ~28"). Football only: basketball and others count DOWN inside each period, which is not "the minute".
  let liveClockSec = null;
  if ((status === 'IN_PLAY' || status === 'PAUSED') &&
      (/soccer|football/i.test(String(sportRaw || '')) || Number(pick(source, ['sport_id', 'sportId'])) === 1)) {
    const lc = /^\s*(\d{1,3})\s*:\s*(\d{2})/.exec(String(pick(source, ['live_clock', 'liveClock']) || ''));
    if (lc) { liveClockSec = Number(lc[1]) * 60 + Number(lc[2]); if (minute == null) minute = Number(lc[1]); }
  }
  const clockRunRaw = pick(source, ['is_clock_running', 'isClockRunning']);
  const livePeriod = pick(source, ['current_phase', 'currentPhase', 'periodName', 'period_name', 'currentPeriod', 'current_period', 'matchPeriod', 'period', 'phase', 'statusText', 'status_text', 'statusDescription', 'matchStatus', 'status']);

  try {
    const tm = Number(pick(source, ['total_markets', 'totalMarkets']));
    if (Number.isFinite(tm) && tm >= 1) { TOTAL_MARKETS.set(String(externalId), { n: tm, ts: Date.now() }); if (TOTAL_MARKETS.size > 20000) TOTAL_MARKETS.delete(TOTAL_MARKETS.keys().next().value); }
  } catch (_) {}

  return {
    provider: 'sofabets',
    sportRaw: sportRaw ? String(sportRaw) : null,
    periodText: livePeriod != null && typeof livePeriod !== 'object' ? String(livePeriod) : null,
    providerMatchId: String(externalId),
    competition: competition || 'Unknown Competition',
    season: pick(source, ['season', 'seasonName']),
    homeTeam: home,
    awayTeam: away,
    utcDate,
    status,
    score: { fullTime: hasScore ? { home: Number(homeScore), away: Number(awayScore) } : null, halfTime: halfTimeScore },
    statusRaw,
    venue: teamName(pick(source, ['venue', 'stadium'])),
    minute: minute != null && Number.isFinite(Number(minute)) ? Number(minute) : null,
    minuteIsEstimated: minute == null,
    // Exact football clock for the match page's live panel (it ticks every second between refreshes)
    liveClockSec,
    liveClockAt: liveClockSec != null ? new Date() : null,
    clockRunning: clockRunRaw == null ? null : (clockRunRaw === true || String(clockRunRaw).toLowerCase() === 'true' || Number(clockRunRaw) === 1),
    // SofaBets is the authoritative odds source when odds are present.
    // Expose them directly as well as under the provider-specific field so
    // the canonical merge layer can carry them through without AI odds
    // generation overwriting them.
    // REAL SOFABETS BOOKMAKER ODDS
    // These are the authoritative market prices.
    // AI must never replace or reprice them.
    // Canonical football aliases are kept for existing JuanAi consumers.
    // `markets` below remains the source of truth for all non-football/other markets.
    odds: marketOdds,
    providerOdds: marketOdds,
    _sofaProviderOdds: marketOdds,
    _oddsSource: odds ? 'sofabets' : null,
    oddsSource: marketOdds ? 'sofabets' : null,
    realOddsSource: marketOdds ? 'SofaBets' : null,
    isRealMarketOdds: !!marketOdds,
    aiGenerated: false,
    _hasProviderOdds: !!marketOdds,
    _skipAiOddsGeneration: !!marketOdds,
    _directProviderOdds: !!marketOdds,
    _sofaMarkets: markets,
    markets,
    bookmakers,
    _sofaRawId: String(externalId)
  };
}

function safeNormalizeMatch(raw) {
  try { return normalizeMatch(raw); }
  catch (e) {
    console.error('[sofaBetsProvider] normalize failed:', e.message);
    return null;
  }
}

// PERFORMANCE: building an Intl.DateTimeFormat is very slow (milliseconds). This used to run once per match per date on every
// request, which froze the whole server for up to 50 s (it is what made bets take 30-60 s). Nairobi has no daylight saving
// (always UTC+3) so it is plain arithmetic; any other zone reuses ONE cached formatter.
const __dtf = new Map();
function dateInTimeZone(iso, timeZone) {
  if (!iso) return null;
  try {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return String(iso).slice(0, 10);
    if (timeZone === 'Africa/Nairobi') return new Date(ms + 3 * 3600000).toISOString().slice(0, 10);
    let f = __dtf.get(timeZone);
    if (!f) { f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }); __dtf.set(timeZone, f); }
    const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  } catch (_) { return String(iso).slice(0, 10); }
}

function sameRequestedDate(iso, dateStr) {
  if (!iso || !dateStr) return false;
  const value = String(iso);
  // Preserve date-only values if a provider supplied them.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value === dateStr;
  // JuanAi is used in Kenya; accept both Nairobi and UTC calendar dates so a
  // late-night/early-morning kickoff is never silently lost.
  return dateInTimeZone(value, 'Africa/Nairobi') === dateStr || value.slice(0, 10) === dateStr;
}


// ── Sport identity ─────────────────────────────────────────────────────────
// Some SofaBets sport ids differ per deployment, so a fixture list asked for
// "tennis" could actually be ice hockey. Decide the sport from what the fixture
// says about itself and never show a fixture under the wrong tab.
const SPORT_PROVIDER_NAME = { tabletennis: 'table tennis', hockey: 'ice hockey', football: 'football' };
const SPORT_TEXT_RULES = [
  ['tabletennis', /table[\s-]*tennis|\bttcup|tt cup|setka|liga pro/i],
  ['hockey', /ice[\s-]*hockey|\bhockey\b|\bnhl\b|\bkhl\b|\bahl\b|\bshl\b|liiga|\bdel\b|\bnla\b|extraliga|hockeyallsvenskan/i],
  ['tennis', /\btennis\b|\batp\b|\bwta\b|\bitf\b|challenger|davis cup|billie jean|grand slam|wimbledon|roland garros|us open|australian open/i],
  ['basketball', /basket|\bnba\b|\bwnba\b|euroleague|eurocup|\bfiba\b|\bbbl\b|\bacb\b/i],
  ['volleyball', /volley/i],
  ['handball', /handball/i],
  ['rugby', /rugby/i],
  ['cricket', /cricket|\bipl\b|t20|odi\b|big bash/i],
  ['football', /soccer|football|\bfifa\b|\buefa\b|premier league|la liga|serie a|bundesliga/i]
];
function canonicalSport(text) {
  const t = String(text || '');
  if (!t) return null;
  for (const [key, re] of SPORT_TEXT_RULES) if (re.test(t)) return key;
  return null;
}
function detectSport(m) {
  return canonicalSport(m && m.sportRaw) || canonicalSport(m && m.competition) || null;
}
// Keep fixtures that belong to `sportName` (or whose sport can't be told).
function filterBySport(matches, sportName) {
  const want = String(sportName || '').toLowerCase();
  if (!want || want === 'football') return matches;
  return matches.filter(m => { const got = detectSport(m); return !got || got === want; });
}
// Reject a whole feed when it is clearly another sport.
function feedIsWrongSport(matches, sportName) {
  const want = String(sportName || '').toLowerCase();
  if (!want || !matches.length) return false;
  let other = 0, same = 0;
  matches.forEach(m => { const got = detectSport(m); if (!got) return; if (got === want) same++; else other++; });
  return other > 0 && same === 0;
}
// 2-way sports never have a Draw outcome in the main market.
const TWO_WAY_SPORTS = new Set(['tennis', 'tabletennis', 'basketball', 'volleyball', 'baseball', 'cricket', 'hockeyus']);

const allFixturesCache = new Map();
const allFixturesInFlight = new Map();

async function fetchAllFixturesForSport(sportId, sportName, options) {
  options = options || {};
  const name = String(sportName || '').toLowerCase();
  const candidates = Array.from(new Set([
    Number(sportId),
    ...(SPORT_ID_CANDIDATES[name] || [])
  ].filter(Number.isFinite)));
  const key = name || String(sportId);
  const cache = allFixturesCache.get(key) || { fetchedAt: 0, matches: [], base: null, path: null };
  if (cache.matches.length && Date.now() - cache.fetchedAt < ALL_FIXTURES_CACHE_TTL_MS) return cache.matches;
  if (allFixturesInFlight.has(key)) return allFixturesInFlight.get(key);

  const run = (async () => {
    let lastError = null;
    const passes = name === 'football' ? candidates.map(c => [c, false]) : [...candidates.map(c => [c, false]), [candidates[0], true]];
    for (const [candidateId, slugOnly] of passes) {
      for (const base of BASES) {
        for (const path of FIXTURE_PATHS) {
          try {
            const rawItems = await fetchPages(base, path, candidateId, name, options.maxPages, slugOnly);
            let matches = rawItems
              .map(safeNormalizeMatch)
              .filter(Boolean)
              .map(m => {
                const normalizedStatus = String(m.status || '').toUpperCase();

                return {
                  ...m,
                  status:
                    normalizedStatus === 'IN_PLAY' ||
                    normalizedStatus === 'LIVE'
                      ? 'live'
                      : normalizedStatus === 'FINISHED' ||
                        normalizedStatus === 'ENDED' ||
                        normalizedStatus === 'FT'
                      ? 'finished'
                      : 'upcoming',
                  matchId: `sofabets_${name || String(candidateId)}_${String(m.providerMatchId)}`,
                  commenceTime: m.commenceTime || m.utcDate || null
                };
              });
            if (!matches.length && rawItems.length) {
              throw new Error('SofaBets returned ' + rawItems.length + ' records but none could be normalized');
            }
            if (name !== 'football' && matches.length && feedIsWrongSport(matches, name)) {
              lastError = new Error('sport id ' + candidateId + ' returned ' + (detectSport(matches[0]) || 'other') + ' fixtures, not ' + name);
              console.warn('[sofaBetsProvider] ' + name + ': ' + lastError.message + ' - skipping');
              continue;
            }
            if (!matches.length) {
              lastError = new Error('SofaBets endpoint returned 0 fixtures for sport ' + name + ' (id ' + candidateId + '): ' + base + path);
              continue;
            }
            matches = filterBySport(matches, name);
            allFixturesCache.set(key, { fetchedAt: Date.now(), matches, base, path });
            const oddsCount = matches.filter(m => m._sofaProviderOdds).length;
            const leaguesCount = new Set(matches.map(m => m.competition).filter(Boolean)).size;
            recordSuccess(matches.length, 0, oddsCount, leaguesCount, base, path);
            console.log(`[sofaBetsProvider] synced ${matches.length} ${name || candidateId} fixtures from ${base}${path} (sportId ${candidateId})`);
            return matches;
          } catch (e) {
            lastError = e;
          }
        }
      }
    }
    recordFailure(lastError || new Error('No SofaBets endpoint succeeded for ' + name));
    if (cache.matches.length) return cache.matches;
    return [];
  })();

  allFixturesInFlight.set(key, run);
  try { return await run; }
  finally { allFixturesInFlight.delete(key); }
}

const liveFeedCache = new Map();     // sport -> { ts, data }
const liveFeedInflight = new Map();  // sport -> Promise
const LIVE_FEED_TTL_MS = 6000;

// opts.maxStaleMs: latency-critical callers (placing a bet, loading a shared slip)
// accept a live list up to that old and get it INSTANTLY; an older-than-fresh
// copy is refreshed in the background. Without the option the behaviour is the
// original one: fresh (<= LIVE_FEED_TTL_MS) or fetch.
async function fetchLiveFootballFixtures(sportName = 'football', opts) {
  const key = String(sportName || 'football').toLowerCase();
  // opts.strict: a provider FAILURE throws instead of looking like "no live games". Only the Live tab refresher
  // uses it, so it can keep its last complete list. Every other caller keeps the old behaviour (failure -> []).
  const strict = !!(opts && opts.strict);
  const settle = p => strict ? p : p.catch(() => []);
  const hit = liveFeedCache.get(key);
  const age = hit ? Date.now() - hit.ts : Infinity;
  if (hit && age < LIVE_FEED_TTL_MS) return hit.data;
  const refresh = () => {
    if (liveFeedInflight.has(key)) return liveFeedInflight.get(key);
    const p = fetchLiveFootballFixturesUncached(sportName).then(data => {
      // A confirmed answer (even an empty one) replaces the cache; a failure never reaches here.
      liveFeedCache.set(key, { ts: Date.now(), data: Array.isArray(data) ? data : [] });
      return data;
    }).finally(() => liveFeedInflight.delete(key));
    p.catch(() => {});          // the shared promise may have no other listener: never an unhandled rejection
    liveFeedInflight.set(key, p);
    return p;
  };
  if (hit && opts && Number.isFinite(opts.maxStaleMs) && age < opts.maxStaleMs) {
    refresh().catch(() => {});
    return hit.data;
  }
  return settle(refresh());
}

// A live endpoint that answers 404 for a sport (some hosts only serve football) is remembered
// for 30 minutes, so we neither retry it every refresh nor spam the logs.
const liveEmptyUntil = new Map();
const liveGoodVariant = new Map();
const liveDead = new Map();
const LIVE_DEAD_MS = 30 * 60 * 1000;
const liveDeadLogged = new Set();

async function fetchLiveFootballFixturesUncached(sportName = 'football') {
  const livePaths = ['/api/live-games'];
  const sport = String(sportName || 'football').toLowerCase();
  const providerSport = SPORT_PROVIDER_NAME[sport] || sport;
  const ids = Array.from(new Set([SPORT_IDS[sport], ...(SPORT_ID_CANDIDATES[sport] || [])].filter(Number.isFinite)));
  // Query shapes tried in order until one returns this sport's live games.
  const variants = [
    { sport: providerSport, marketType: 'match result' },
    { sport: providerSport },
    ...ids.map(id => ({ sportId: String(id), marketType: 'match result' })),
    ...ids.map(id => ({ sportId: String(id) }))
  ];
  if (sport === 'football') variants.length = 1;
  // Non-football sports with nothing live are re-probed only every 90s, and the
  // variant that worked last time is tried first. Keeps the extra live probing
  // from competing with market lookups for SofaBets' rate limit.
  if (sport !== 'football') {
    if (Date.now() < (liveEmptyUntil.get(sport) || 0)) return [];
    const good = liveGoodVariant.get(sport);
    if (good != null && good < variants.length) variants.unshift(variants.splice(good, 1)[0]);
  }
  let lastError = null;
  let anyTried = false;
  let confirmedEmpty = false;      // a COMPLETE, successful pagination run that held zero fixtures
  const PAGE_LIMIT = 100;

  for (const base of BASES) {
    for (const path of livePaths) {
      for (let vi = 0; vi < variants.length; vi += 1) {
        const deadKey = base + path + '|' + sport + '|' + vi;
        const deadAt = liveDead.get(deadKey);
        if (deadAt && Date.now() - deadAt < LIVE_DEAD_MS) continue;
        anyTried = true;
        try {
          // Every page is fetched and combined; de-duplicated by the provider's own fixture id.
          // ANY page that fails aborts this whole run (thrown), so a half-read list is never returned as if it were complete.
          const byId = new Map();
          let completed = false;
          for (let page = 1; page <= MAX_PAGES_PER_FETCH; page += 1) {
            const payload = await sofaFetch(base, path, Object.assign({ page: String(page), limit: String(PAGE_LIMIT) }, variants[vi]));
            const rawItems = extractItems(payload);
            if (!rawItems.length) { completed = true; break; }
            let added = 0;
            for (const it of rawItems) {
              const k = it ? String(it.id ?? it.fixtureId ?? it.fixture_id ?? it.eventId ?? it.event_id ?? it.matchId ?? it.match_id ?? '') : '';
              if (k) { if (byId.has(k)) continue; byId.set(k, it); added += 1; }
              else { byId.set('#' + byId.size + ':' + page, it); added += 1; }
            }
            const pg = paginationInfo(payload);
            if (pg.hasMore === false) { completed = true; break; }
            if (pg.totalPages && page >= Number(pg.totalPages)) { completed = true; break; }
            if (!added) { completed = true; break; }                      // the provider repeated a page: nothing new left
            if (pg.nextPage != null && Number(pg.nextPage) > page) {
              page = Number(pg.nextPage) - 1;
            } else if (!(pg.hasMore === true || pg.totalPages || pg.nextPage != null)) {
              // No pagination metadata at all: a FULL page means there may be more, a short page means that was the last one.
              if (rawItems.length < PAGE_LIMIT) { completed = true; break; }
            }
            await sleep(PAGE_FETCH_GAP_MS);
          }
          if (!completed) throw new Error('live feed pagination did not finish within ' + MAX_PAGES_PER_FETCH + ' pages');
          const all = Array.from(byId.values());

          let matches = all.map(safeNormalizeMatch).filter(Boolean);
          if (sport !== 'football') {
            if (feedIsWrongSport(matches, sport)) { matches = []; }
            else matches = filterBySport(matches, sport);
          }
          // The live endpoint also lists games that are only SCHEDULED (virtual/SRL and pre-listed fixtures that carry
          // an "upcoming" phase or a kick-off still in the future). Forcing those to IN_PLAY made them show as LIVE.
          // A game whose kick-off has not arrived (2 min tolerance for clock drift) is never live.
          matches = matches.map(m => Object.assign(m, { status: isNotYetStarted(m) ? 'SCHEDULED' : 'IN_PLAY' }));

          if (matches.length) {
            if (sport !== 'football') liveGoodVariant.set(sport, vi);
            console.log(`[sofaBetsProvider] live sync: ${matches.length} live ${sport} fixtures from ${base}${path} (variant ${vi})`);
            return matches;
          }
          confirmedEmpty = true;
        } catch (e) {
          if (/HTTP 404/.test(String(e.message))) {
            liveDead.set(deadKey, Date.now());
            if (!liveDeadLogged.has(deadKey)) { liveDeadLogged.add(deadKey); console.log('[sofaBetsProvider] ' + base + path + ' variant ' + vi + ' has no live feed for ' + sport + ' (will not retry for 30 min)'); }
          } else {
            lastError = e;
            console.warn('[sofaBetsProvider] live ' + sport + ' ' + base + path + ' failed: ' + e.message);
          }
        }
      }
    }
  }

  // Nothing usable came back. Tell a real "no live games" (a request completed and was empty) apart from a FAILURE
  // (errors, timeouts, rate limits): a failure is thrown so callers keep their last complete list instead of treating it as empty.
  if (!confirmedEmpty && lastError) {
    console.warn('[sofaBetsProvider] live feed unavailable (' + sport + '): ' + lastError.message);
    throw lastError;
  }
  if (sport !== 'football' && !lastError) liveEmptyUntil.set(sport, Date.now() + 90000);
  return [];
}

async function getMatchesForDate(dateStr, options) {
  options = options || {};
  const sportName = String(options.sport || 'football').toLowerCase();
  const sportId = Number(options.sportId || SPORT_IDS[sportName] || FOOTBALL_SPORT_ID);
  const all = await fetchAllFixturesForSport(sportId, sportName, options.fast ? { maxPages: 2 } : {});
  let result = all.filter(m => sameRequestedDate(m.utcDate, dateStr));

  // SofaBets exposes live matches through a separate endpoint. Always merge
  // the live feed for today's date so matches that have already started are
  // not lost when the normal fixtures feed is date/upcoming oriented.
  const todayNairobi = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  if (sportId === FOOTBALL_SPORT_ID && dateStr === todayNairobi && !options.fast) {
    const live = await fetchLiveFootballFixtures();
    const seen = new Set(result.map(m => String(m.providerMatchId)));
    const liveById = new Map(live.map(m => [String(m.providerMatchId), m]));
    for (let i = 0; i < result.length; i += 1) {
      const fresh = liveById.get(String(result[i].providerMatchId));
      if (fresh) result[i] = Object.assign({}, result[i], fresh, {
        odds: fresh.odds || result[i].odds,
        providerOdds: fresh.odds || result[i].providerOdds || result[i]._sofaProviderOdds,
        _sofaProviderOdds: fresh.odds || result[i]._sofaProviderOdds,
        _oddsSource: (fresh.odds || result[i]._sofaProviderOdds) ? 'sofabets' : null,
        _hasProviderOdds: !!(fresh.odds || result[i]._sofaProviderOdds),
        _skipAiOddsGeneration: !!(fresh.odds || result[i]._sofaProviderOdds),
        markets: fresh.markets && fresh.markets.length ? fresh.markets : result[i].markets,
        bookmakers: fresh.bookmakers && fresh.bookmakers.length ? fresh.bookmakers : result[i].bookmakers
      });
    }
    for (const m of live) {
      if (!seen.has(String(m.providerMatchId))) {
        result.push(m);
        seen.add(String(m.providerMatchId));
      }
    }
  }

  health.fixturesForRequestedDate = result.length;
  return result;
}

// ONE catalogue crawl, filtered locally to several calendar dates (instead of one
// full crawl per date).
async function getMatchesForDates(dates, options) {
  options = options || {};
  const sportName = String(options.sport || 'football').toLowerCase();
  const sportId = Number(options.sportId || SPORT_IDS[sportName] || FOOTBALL_SPORT_ID);
  const all = await fetchAllFixturesForSport(sportId, sportName, options.fast ? { maxPages: 2 } : {});
  return all.filter(m => (dates || []).some(d => sameRequestedDate(m.utcDate, d)));
}

// ── Virtual games feed ─────────────────────────────────────────────────────
// SofaBets lists its virtual games (Kiron, Pascal ...) on its own site. The exact API path is not
// documented, so the likely ones are tried and the first that returns a list of games wins.
// Override/extend with SOFABETS_VIRTUAL_PATHS="/api/xyz,/api/abc" (tried first).
const VIRTUAL_PATHS = Array.from(new Set([
  ...String(process.env.SOFABETS_VIRTUAL_PATHS || '').split(',').map(x => x.trim()).filter(Boolean),
  '/api/virtual-games', '/api/virtual/games', '/api/virtuals', '/api/virtual', '/api/virtual-sports',
  '/api/games/virtual', '/api/games?category=virtual', '/api/casino/virtual', '/api/virtual-games/list', '/api/games/virtuals'
]));
function findGameArray(node, depth) {
  depth = depth || 0;
  if (!node || depth > 4) return null;
  if (Array.isArray(node)) {
    const objs = node.filter(x => x && typeof x === 'object');
    if (objs.length && objs.some(o => pick(o, ['name', 'title', 'gameName', 'game_name', 'displayName']) != null)) return objs;
    for (const x of node) { const r = findGameArray(x, depth + 1); if (r) return r; }
    return null;
  }
  if (typeof node === 'object') {
    for (const k of ['games', 'data', 'items', 'results', 'virtuals', 'list', 'rows']) {
      if (node[k] != null) { const r = findGameArray(node[k], depth + 1); if (r) return r; }
    }
    for (const k of Object.keys(node)) { const r = findGameArray(node[k], depth + 1); if (r) return r; }
  }
  return null;
}
async function fetchVirtualRaw(opts) {
  opts = opts || {};
  const tried = [];
  for (const path of VIRTUAL_PATHS) {
    for (const base of BASES) {
      const qIdx = path.indexOf('?');
      const purePath = qIdx >= 0 ? path.slice(0, qIdx) : path;
      const query = {};
      if (qIdx >= 0) new URLSearchParams(path.slice(qIdx + 1)).forEach((v, k) => { query[k] = v; });
      const t = { base, path };
      try {
        const payload = await sofaFetch(base, purePath, Object.assign({ page: '1', limit: '200' }, query), 1, 8000);
        const items = findGameArray(payload);
        t.status = 'ok'; t.items = items ? items.length : 0;
        if (opts.probe) t.sampleKeys = items && items[0] ? Object.keys(items[0]).slice(0, 25) : (payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 15) : typeof payload);
        tried.push(t);
        if (items && items.length && !opts.probe) return { base, path, items, tried };
      } catch (e) { t.status = String(e.message || e).slice(0, 60); tried.push(t); }
    }
  }
  return { base: null, path: null, items: [], tried };
}

module.exports = { fetchVirtualRaw, VIRTUAL_BASES: BASES, cachedMarketCount, holdCrawler, noteBetPlacing, betIsPlacing, providerName: 'sofabets', detectSport, canonicalSport, TWO_WAY_SPORTS, marketsCacheAge, queueWarmMarkets, warmQueueSize, marketsCacheSize, getMatchesForDates, isConfigured, getMatchesForDate, getStatus, normalizeMatch, parseOdds, SPORT_IDS, getMatchMarkets, getMatchById, getLiveMatchById, resolveExactFixture, getLiveFixtures: fetchLiveFootballFixtures, getLiveFootballFixtures: fetchLiveFootballFixtures };

// ── STATS / EVENTS PROBE (added) ──
// Asks every plausible SofaBets endpoint for one fixture and reports what each returns (status, top-level keys, and where
// words like corner / card / event / statistic / result appear). Read-only: it changes nothing. Used to find out whether the
// feed carries corners, cards and events, and under which endpoint.
async function probeStats(providerMatchId, sportName = 'football') {
  const id = encodeURIComponent(String(providerMatchId || '').trim());
  const sportId = String(SPORT_IDS[String(sportName).toLowerCase()] || 1);
  const targets = [];
  const paths = [
    `/api/live-games/${id}`, `/api/live-games/statistics/${id}`, `/api/live-games/stats/${id}`, `/api/live-games/events/${id}`,
    `/api/live-games/incidents/${id}`, `/api/live-games/timeline/${id}`, `/api/live-games/markets/${id}`, `/api/fixture-markets/${id}`,
    `/api/fixtures/${id}`, `/api/fixtures/${id}/statistics`, `/api/fixtures/${id}/stats`, `/api/fixtures/${id}/events`,
    `/api/fixtures/${id}/incidents`, `/api/fixtures/${id}/timeline`, `/api/fixtures/${id}/result`,
    `/api/events/${id}`, `/api/events/${id}/statistics`, `/api/events/${id}/incidents`,
    `/api/matches/${id}`, `/api/matches/${id}/statistics`, `/api/matches/${id}/events`,
    `/api/statistics/${id}`, `/api/stats/${id}`, `/api/results/${id}`, `/api/scoreboard/${id}`
  ];
  const hosts = Array.from(new Set([...BASES, 'https://feed.sofabets.com']));
  for (const base of hosts) {
    for (const p of paths) targets.push({ base, path: p, query: {} });
    targets.push({ base, path: '/api/fixtures-by-sport', query: { sportId, fixtureId: String(providerMatchId), page: '1', limit: '1' } });
    targets.push({ base, path: '/api/live-games', query: { fixtureId: String(providerMatchId) } });
  }
  const WORDS = /corner|yellow|red.?card|card|booking|offside|foul|shots?|possession|incident|event|statistic|stats|timeline|result|winner/i;
  const scan = (node, path, hits, depth) => {
    if (!node || typeof node !== 'object' || depth > 6 || hits.length >= 25) return;
    for (const k of Object.keys(node)) {
      if (WORDS.test(k) && hits.length < 25) hits.push(path + '.' + k);
      if (node[k] && typeof node[k] === 'object') scan(node[k], path + '.' + k, hits, depth + 1);
    }
  };
  const out = [];
  let i = 0;
  const worker = async () => {
    while (i < targets.length) {
      const t = targets[i++];
      const url = t.base + t.path + (Object.keys(t.query).length ? '?' + new URLSearchParams(t.query).toString() : '');
      try {
        const payload = await sofaFetch(t.base, t.path, t.query, 2, 6000);
        const hits = []; scan(payload, '$', hits, 0);
        const text = JSON.stringify(payload) || '';
        out.push({ url, ok: true, bytes: text.length, topKeys: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 25) : [], mentions: {
          corner: (text.match(/corner/gi) || []).length, card: (text.match(/card|booking/gi) || []).length, event: (text.match(/event|incident/gi) || []).length, stat: (text.match(/statistic|possession|shots/gi) || []).length }, keyHits: hits });
      } catch (e) { out.push({ url, ok: false, error: String(e && e.message || e).replace(/https?:\/\/\S+/g, '').slice(0, 60) }); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  out.sort((a, b) => (b.ok === true) - (a.ok === true) || ((b.mentions ? b.mentions.corner + b.mentions.card + b.mentions.stat : 0) - (a.mentions ? a.mentions.corner + a.mentions.card + a.mentions.stat : 0)));
  return out;
}
module.exports.probeStats = probeStats;

module.exports.totalMarketsOf = function totalMarketsOf(providerId) {
  const k = TOTAL_MARKETS.get(String(providerId));
  return k && Date.now() - k.ts < 6 * 3600000 ? k.n : null;
};

// true when the FULL market list of this fixture is cached and younger than maxAgeMs (the light crawler list does not count)
module.exports.marketsCacheFull = function marketsCacheFull(providerMatchId, sportName = 'football', maxAgeMs = 10 * 60000) {
  const c = matchMarketsCache.get(String(sportName || 'football').toLowerCase() + ':' + String(providerMatchId || '').trim());
  return !!(c && c.data && c.data.full && c.data.markets.length > 1 && Date.now() - c.ts < maxAgeMs);
};

// ── TEAM LOGOS FROM THE FEED ──
// If the odds feed itself carries a crest / image for a team (any field that looks like one), keep it by team name so the
// site can show it. FEED_SAMPLE records which logo-looking fields the feed really has (read at /api/sports/team-logos?debug=1).
const FEED_LOGOS = new Map();
const FEED_SAMPLE = { fixtures: 0, topKeys: null, logoFields: {}, example: null };
const LOGO_KEY = /(logo|image|img|icon|crest|badge|emblem|shield|photo|avatar)/i;
function absLogo(u) {
  u = String(u || '').trim(); if (!u || u.length > 400) return '';
  if (/^https:\/\//i.test(u)) return u;
  if (/^\/\//.test(u)) return 'https:' + u;
  if (/^\//.test(u) && BASES && BASES[0]) return String(BASES[0]).replace(/\/+$/, '') + u;
  return '';
}
function logoFrom(obj, side) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (typeof v === 'string' && LOGO_KEY.test(k) && (k.toLowerCase().includes(side) || obj.__own)) { const a = absLogo(v); if (a) return a; }
  }
  return '';
}
function harvestTeamLogos(raw, source, nestedTeams, home, away) {
  FEED_SAMPLE.fixtures++;
  const noFeedLogos = FEED_SAMPLE.fixtures > 300 && FEED_LOGOS.size === 0;       // the feed has none: stop paying for the search
  if (!/tennis|table/i.test(String(raw.sport_name || raw.sport || ''))) require('../services/teamLogos').warm([home, away]);   // look crests up before anyone asks
  if (!FEED_SAMPLE.topKeys) FEED_SAMPLE.topKeys = Object.keys(raw).slice(0, 60);
  if (noFeedLogos) return;
  const sides = [['home', home, [source.homeTeam, source.home_team, source.home, nestedTeams.home, nestedTeams.Home]], ['away', away, [source.awayTeam, source.away_team, source.away, nestedTeams.away, nestedTeams.Away]]];
  for (const [side, name, objs] of sides) {
    if (!name) continue;
    let url = logoFrom(source, side);                                   // flat fields: home_logo, homeImage, home_team_logo ...
    if (!url) for (const o of objs) { if (o && typeof o === 'object') { o.__own = 1; try { url = logoFrom(o, side); } finally { delete o.__own; } if (url) break; } }
    for (const o of [source].concat(objs)) if (o && typeof o === 'object') for (const k of Object.keys(o)) if (LOGO_KEY.test(k) || /team_?id|home_?id|away_?id/i.test(k)) FEED_SAMPLE.logoFields[k] = (FEED_SAMPLE.logoFields[k] || 0) + 1;
    if (url) {
      const key = require('../services/teamLogos').norm(name);
      if (key) { FEED_LOGOS.set(key, url); if (FEED_LOGOS.size > 20000) FEED_LOGOS.delete(FEED_LOGOS.keys().next().value); }
      if (!FEED_SAMPLE.example) FEED_SAMPLE.example = { team: name, url };
    }
  }
}
module.exports.feedLogoFor = function (name) { return FEED_LOGOS.get(require('../services/teamLogos').norm(name)) || ''; };
module.exports.feedLogoStats = function () { return { teamsWithFeedLogo: FEED_LOGOS.size, sample: FEED_SAMPLE }; };

// ── LIST QUICK PICKS ──
// Double Chance, Both Teams To Score and Over/Under 2.5 prices for the home list, taken from the game's REAL market list
// (the same prices the More Markets page shows) once that list is in memory. Nothing is calculated or guessed: a game
// whose list is not in memory (or has no such market) simply returns nothing. Each pick carries the provider market and
// selection ids, so a bet placed from the list is checked exactly like one placed from More Markets.
const QUICK_MEMO = new Map();            // last good quick picks per game: survives a thin refresh or a cache clean-up
const QUICK_MEMO_MS = 12 * 3600000;
module.exports.quickPicks = function quickPicks(providerMatchId, sportName, home, away) {
  const key = String(sportName || 'football').toLowerCase() + ':' + String(providerMatchId || '').trim();
  const fresh = quickPicksFromCache(key, home, away);
  if (fresh && Object.keys(fresh).length) {
    QUICK_MEMO.set(key, { at: Date.now(), q: fresh });
    if (QUICK_MEMO.size > 6000) QUICK_MEMO.delete(QUICK_MEMO.keys().next().value);
    return fresh;
  }
  const m = QUICK_MEMO.get(key);
  if (m && Date.now() - m.at < QUICK_MEMO_MS) return m.q;
  return fresh;
};
function quickPicksFromCache(key, home, away) {
  const c = matchMarketsCache.get(key);
  if (!c || !c.data || !Array.isArray(c.data.markets) || c.data.markets.length < 2) return null;
  if (c.__quick && c.__quickFor === home + '|' + away) return c.__quick;
  const rules = require('../services/marketRules');
  const offer = require('../services/marketOffer');
  const hn = String(home || '').toLowerCase().trim(), an = String(away || '').toLowerCase().trim();
  const out = {};
  const put = (pick, mk, o) => {
    if (out[pick]) return;
    out[pick] = { o: Number(o.odds), mid: mk.id != null ? String(mk.id) : null, mk: mk.key != null ? String(mk.key) : null,
      sid: o.id != null ? String(o.id) : null, sk: o.key != null ? String(o.key) : String(o.name || ''), ml: String(mk.name || mk.label || ''), pl: String(o.name || o.key || '') };
  };
  for (const mk of c.data.markets) {
    try {
      if (!mk || mk.suspended) continue;
      const name = String(mk.name || mk.label || '');
      if (!offer.canOffer(name)) continue;
      const pm = rules.parseMarket(name);
      if (!pm || pm.period !== 'FULL_MATCH') continue;
      const lower = name.toLowerCase();
      const sels = (mk.selections || []).filter(o => o && !o.suspended && Number.isFinite(Number(o.odds)) && Number(o.odds) > 1);
      if (!sels.length) continue;
      if (pm.type === 'DOUBLE_CHANCE') {
        for (const o of sels) {
          const lab = String(o.name || o.key || '').replace(/\s+/g, '').toUpperCase();
          const set = lab === '1X' ? new Set(['home', 'draw']) : lab === 'X2' ? new Set(['draw', 'away']) : lab === '12' ? new Set(['home', 'away']) : rules.outcomeSet(String(o.name || o.key || ''), home, away);
          if (!set || set.size !== 2) continue;
          if (set.has('home') && set.has('draw')) put('dc_1x', mk, o);
          else if (set.has('draw') && set.has('away')) put('dc_x2', mk, o);
          else if (set.has('home') && set.has('away')) put('dc_12', mk, o);
        }
      } else if (pm.type === 'BTTS') {
        for (const o of sels) {
          const lab = String(o.name || o.key || '').trim().toLowerCase();
          if (/^(yes|gg)$/.test(lab)) put('btts', mk, o); else if (/^(no|ng)$/.test(lab)) put('btts_no', mk, o);
        }
      } else if (pm.type === 'OVER_UNDER') {
        if (/home|away|team|exact|range|odd|even|corner|card/.test(lower) || (hn && lower.includes(hn)) || (an && lower.includes(an))) continue;
        for (const o of sels) {
          const m = String(o.name || o.key || '').trim().match(/^(over|under)\s*(\d+(?:\.\d+)?)$/i) || (pm.line === 2.5 ? String(o.name || o.key || '').trim().match(/^(over|under)$/i) && [null, String(o.name || o.key).trim(), '2.5'] : null);
          if (!m || Number(m[2]) !== 2.5) continue;
          put(/^over/i.test(m[1]) ? 'over25' : 'under25', mk, o);
        }
      }
    } catch (_) {}
  }
  c.__quick = out; c.__quickFor = home + '|' + away;
  return out;
}
module.exports.__setMarketsForTest = function (key, data) { matchMarketsCache.set(key, { ts: Date.now(), data }); };

module.exports.feedLogoAll = function () { return Object.fromEntries(FEED_LOGOS); };
