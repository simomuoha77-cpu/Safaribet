// Automatic jackpot rounds. Uses the existing JackpotRound model; never pays anyone.
const express = require('express');
const mongoose = require('mongoose');
const { requireAdmin } = require('../utils/adminAuth');
const safeError = require('../utils/safeError');
const { JackpotRound } = require('../models/Jackpot');
const Match = require('../models/Match');

const Config = mongoose.model('JackpotBotConfig', new mongoose.Schema({
  key: { type: String, unique: true }, enabled: { type: Boolean, default: false },
  matches: { type: Number, default: 17 }, entryFee: { type: Number, default: 0 },
  guaranteedPrize: { type: Number, default: 0 }, leagues: { type: String, default: '' },
  leadHours: { type: Number, default: 12 }, windowDays: { type: Number, default: 7 },
  lockUntil: Date, lastRunAt: Date, lastCreatedAt: Date, status: String,
  logs: [{ at: Date, message: String }]
}));
const Picks = mongoose.model('JackpotBotPicks', new mongoose.Schema({
  roundId: { type: mongoose.Schema.Types.ObjectId, unique: true },
  picks: [{ matchId: String, pick: String, probability: Number }], createdAt: { type: Date, default: Date.now }
}));

const getConfig = (key = 'main') => Config.findOneAndUpdate({ key }, { $setOnInsert: key === 'midweek' ? { key, matches: 15 } : { key } }, { upsert: true, new: true }).lean();
const kindOf = k => (k === 'midweek' ? 'midweek' : 'main');
const ofKind = k => (k === 'midweek' ? 'midweek' : { $ne: 'midweek' });
const TOP = /^(english )?premier league$|champions league|europa league|la ?liga|serie a|bundesliga|ligue 1|championship|premiership|liga portugal/i;
async function note(cfg, status) {
  const set = { status, lastRunAt: new Date() };
  const update = cfg.status === status ? { $set: set } : { $set: set, $push: { logs: { $each: [{ at: new Date(), message: status }], $slice: -50 } } };
  await Config.updateOne({ key: cfg.key }, update);
  return status;
}

async function findFixtures(cfg) {
  const { resolveOdds } = require('../services/marketResolver');
  const now = Date.now();
  const recent = await JackpotRound.find().sort({ createdAt: -1 }).limit(5).lean();
  const used = new Set(recent.flatMap(r => r.fixtures.map(f => f.matchId)));
  const allowed = String(cfg.leagues || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  const from = now + Math.max(cfg.leadHours, 1) * 36e5, to = now + (cfg.windowDays || 7) * 864e5;
  const saved = await Match.find({ status: 'upcoming', sport: /^(football|soccer)/i, commenceTime: { $gte: new Date(from), $lte: new Date(to) } })
    .sort({ commenceTime: 1 }).limit(3000).lean();
  let feed = []; // jp-feed: the list the site itself shows
  try { // jp-source: same list as /api/sports/football
    const src = require('../engine/apifootball');
    let last = src.getLastFixtures();
    if (!last.data.length) { await Promise.race([src.getFixtures(7), new Promise(done => setTimeout(done, 15000))]); last = src.getLastFixtures(); }
    feed = last.data || [];
  } catch (e) { console.error('[jackpot-bot] game list:', e.message); }
  const byId = new Map(saved.map(m => [m.matchId, m]));
  for (const m of feed) {
    const t = new Date(m.commenceTime).getTime();
    if (m.matchId && m.status !== 'live' && m.status !== 'finished' && t >= from && t <= to) byId.set(m.matchId, m);
  }
  const found = [...byId.values()].sort((a, b) => new Date(a.commenceTime) - new Date(b.commenceTime));
  const tt = found.filter(m => { const d = new Date(new Date(m.commenceTime).getTime() + 3 * 36e5).getUTCDay(); return d >= 2 && d <= 4; }); // jp-diag
  cfg.diag = `saved ${saved.length}, feed ${feed.length}, in window ${found.length}, Tue-Thu ${tt.length}, with odds ${tt.filter(m => Number(resolveOdds(m, '1x2', 'home')?.odds) > 1).length}`;
  const seen = new Set(), out = [];
  for (const m of found) {
    const key = (m.homeTeam + '|' + m.awayTeam).toLowerCase();
    if (used.has(m.matchId) || seen.has(key)) continue;
    if (/virtual|simulated|\bsrl\b|e-?soccer|e-?football/i.test([m.league, m.homeTeam, m.awayTeam].join(' '))) continue;
    if (allowed.length && !allowed.some(l => String(m.league).toLowerCase().includes(l))) continue;
    if (cfg.key === 'midweek') {
      const day = new Date(new Date(m.commenceTime).getTime() + 3 * 36e5).getUTCDay(); // Kenya time
      if (day < 2 || day > 4 || (!allowed.length && !TOP.test(String(m.league).trim()))) continue;
    }
    const odds = {};
    for (const s of ['home', 'draw', 'away']) odds[s] = Number(resolveOdds(m, '1x2', s)?.odds) || 0;
    if (!(odds.home > 1 && odds.draw > 1 && odds.away > 1)) continue;
    seen.add(key);
    out.push({ matchId: m.matchId, homeTeam: m.homeTeam, awayTeam: m.awayTeam, league: m.league, commenceTime: m.commenceTime, odds });
    if (out.length === cfg.matches) break;
  }
  return out;
}

// Prediction from the odds themselves (implied probability). Not a guarantee.
function predict(f) {
  const raw = ['home', 'draw', 'away'].map(s => [s, 1 / f.odds[s]]);
  const total = raw.reduce((a, x) => a + x[1], 0);
  const best = raw.sort((a, b) => b[1] - a[1])[0];
  return { matchId: f.matchId, pick: best[0], probability: Math.round(best[1] / total * 100) };
}

async function run(key) {
  await getConfig(key);
  const cfg = await Config.findOneAndUpdate(
    { key, enabled: true, $or: [{ lockUntil: null }, { lockUntil: { $lt: new Date() } }] },
    { $set: { lockUntil: new Date(Date.now() + 120000) } }, { new: true }).lean();
  if (!cfg) return 'Paused or already running';
  try {
    if (!(cfg.entryFee > 0) || !(cfg.matches >= 2)) return await note(cfg, 'Set an entry fee and match count first');
    const busy = await JackpotRound.findOne({ status: { $in: ['open', 'locked', 'awaiting_approval'] }, kind: ofKind(key) }).lean();
    if (busy) return await note(cfg, `Waiting: "${busy.name}" is ${busy.status}`);
    const fixtures = await findFixtures(cfg);
    if (fixtures.length < cfg.matches) return await note(cfg, `Waiting for fixtures: ${fixtures.length} of ${cfg.matches} available (${cfg.diag})`);
    let poolAmount = 0, carriedOverFrom = null;
    const prev = await JackpotRound.findOne({ status: 'settled', kind: ofKind(key) }).sort({ settledAt: -1 }).lean();
    if (prev && prev.poolAmount > 0) {
      const { JackpotEntry } = require('../models/Jackpot');
      const taken = await JackpotRound.findOne({ carriedOverFrom: prev._id }).lean();
      if (!taken && !(await JackpotEntry.countDocuments({ roundId: prev._id, isWinner: true }))) { poolAmount = prev.poolAmount; carriedOverFrom = prev._id; }
    }
    for (const f of fixtures) await Match.updateOne({ matchId: f.matchId }, { $setOnInsert: { matchId: f.matchId, sport: 'football', league: f.league,
      homeTeam: f.homeTeam, awayTeam: f.awayTeam, commenceTime: f.commenceTime, status: 'upcoming', odds: f.odds } }, { upsert: true });
    const round = await JackpotRound.create({ kind: key, name: `SafariBet ${key === 'midweek' ? 'Midweek ' : ''}Jackpot ${new Date().toISOString().slice(0, 10)}`,
      entryFee: cfg.entryFee, guaranteedPrize: cfg.guaranteedPrize, poolAmount, carriedOverFrom, fixtures });
    await Config.updateOne({ key }, { $set: { lastCreatedAt: new Date() } });
    await Picks.create({ roundId: round._id, picks: fixtures.map(predict) });
    return await note(cfg, `Published ${round.name} with ${fixtures.length} matches`);
  } catch (e) {
    return await note(cfg, 'Error: ' + e.message);
  } finally {
    await Config.updateOne({ key }, { $set: { lockUntil: null } });
  }
}

async function tick() { await run('main'); await run('midweek'); }

const router = express.Router();
router.get('/', requireAdmin, async (req, res) => {
  try {
    const config = await getConfig(kindOf(req.query.kind));
    const mineIds = (await JackpotRound.find({ kind: ofKind(config.key) }).sort({ createdAt: -1 }).limit(10).lean()).map(r => r._id);
    const history = await Picks.find({ roundId: { $in: mineIds } }).sort({ createdAt: -1 }).lean();
    const rounds = await JackpotRound.find({ _id: { $in: history.map(h => h.roundId) } }).lean();
    let right = 0, total = 0;
    for (const h of history) for (const f of (rounds.find(r => String(r._id) === String(h.roundId))?.fixtures || [])) {
      const p = h.picks.find(x => x.matchId === f.matchId);
      if (p && f.result) { total++; if (p.pick === f.result) right++; }
    }
    const available = (await findFixtures(config)).length;
    res.json({ success: true, available: available, config, accuracy: total ? `${right}/${total}` : 'no results yet', latest: history[0]?.picks || [] });
  } catch (e) { return safeError(res, e, 'jackpot/bot'); }
});
router.post('/', requireAdmin, async (req, res) => {
  try {
    const key = kindOf(req.query.kind);
    await getConfig(key);
    const b = req.body || {}, set = {};
    if (typeof b.enabled === 'boolean') set.enabled = b.enabled;
    for (const k of ['matches', 'entryFee', 'guaranteedPrize', 'leadHours', 'windowDays']) {
      if (b[k] === undefined) continue;
      const n = Number(b[k]);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ success: false, message: 'Invalid ' + k });
      set[k] = n;
    }
    if (typeof b.leagues === 'string') set.leagues = b.leagues.slice(0, 1000);
    await Config.updateOne({ key }, { $set: set });
    res.json({ success: true, status: await run(key) });
  } catch (e) { return safeError(res, e, 'jackpot/bot'); }
});
module.exports = { router, tick };
