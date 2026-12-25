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

const getConfig = () => Config.findOneAndUpdate({ key: 'main' }, { $setOnInsert: { key: 'main' } }, { upsert: true, new: true }).lean();
async function note(cfg, status) {
  const set = { status, lastRunAt: new Date() };
  const update = cfg.status === status ? { $set: set } : { $set: set, $push: { logs: { $each: [{ at: new Date(), message: status }], $slice: -50 } } };
  await Config.updateOne({ key: 'main' }, update);
  return status;
}

async function findFixtures(cfg) {
  const { resolveOdds } = require('../services/marketResolver');
  const now = Date.now();
  const recent = await JackpotRound.find().sort({ createdAt: -1 }).limit(5).lean();
  const used = new Set(recent.flatMap(r => r.fixtures.map(f => f.matchId)));
  const allowed = String(cfg.leagues || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  const found = await Match.find({ status: 'upcoming', sport: /^(football|soccer)/i,
    commenceTime: { $gte: new Date(now + Math.max(cfg.leadHours, 1) * 36e5), $lte: new Date(now + (cfg.windowDays || 7) * 864e5) } })
    .sort({ commenceTime: 1 }).limit(1500).lean();
  const seen = new Set(), out = [];
  for (const m of found) {
    const key = (m.homeTeam + '|' + m.awayTeam).toLowerCase();
    if (used.has(m.matchId) || seen.has(key)) continue;
    if (/virtual|simulated|\bsrl\b|e-?soccer|e-?football/i.test([m.league, m.homeTeam, m.awayTeam].join(' '))) continue;
    if (allowed.length && !allowed.some(l => String(m.league).toLowerCase().includes(l))) continue;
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

async function tick() {
  await getConfig();
  const cfg = await Config.findOneAndUpdate(
    { key: 'main', enabled: true, $or: [{ lockUntil: null }, { lockUntil: { $lt: new Date() } }] },
    { $set: { lockUntil: new Date(Date.now() + 120000) } }, { new: true }).lean();
  if (!cfg) return 'Paused or already running';
  try {
    if (!(cfg.entryFee > 0) || !(cfg.matches >= 2)) return await note(cfg, 'Set an entry fee and match count first');
    const busy = await JackpotRound.findOne({ status: { $in: ['open', 'locked', 'awaiting_approval'] } }).lean();
    if (busy) return await note(cfg, `Waiting: "${busy.name}" is ${busy.status}`);
    const fixtures = await findFixtures(cfg);
    if (fixtures.length < cfg.matches) return await note(cfg, `Waiting for fixtures: ${fixtures.length} of ${cfg.matches} available`);
    let poolAmount = 0, carriedOverFrom = null;
    const prev = await JackpotRound.findOne({ status: 'settled' }).sort({ settledAt: -1 }).lean();
    if (prev && prev.poolAmount > 0) {
      const { JackpotEntry } = require('../models/Jackpot');
      const taken = await JackpotRound.findOne({ carriedOverFrom: prev._id }).lean();
      if (!taken && !(await JackpotEntry.countDocuments({ roundId: prev._id, isWinner: true }))) { poolAmount = prev.poolAmount; carriedOverFrom = prev._id; }
    }
    const round = await JackpotRound.create({ name: `SafariBet Jackpot ${new Date().toISOString().slice(0, 10)}`,
      entryFee: cfg.entryFee, guaranteedPrize: cfg.guaranteedPrize, poolAmount, carriedOverFrom, fixtures });
    await Config.updateOne({ key: 'main' }, { $set: { lastCreatedAt: new Date() } });
    await Picks.create({ roundId: round._id, picks: fixtures.map(predict) });
    return await note(cfg, `Published ${round.name} with ${fixtures.length} matches`);
  } catch (e) {
    return await note(cfg, 'Error: ' + e.message);
  } finally {
    await Config.updateOne({ key: 'main' }, { $set: { lockUntil: null } });
  }
}

const router = express.Router();
router.get('/', requireAdmin, async (req, res) => {
  try {
    const config = await getConfig();
    const history = await Picks.find().sort({ createdAt: -1 }).limit(10).lean();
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
    await getConfig();
    const b = req.body || {}, set = {};
    if (typeof b.enabled === 'boolean') set.enabled = b.enabled;
    for (const k of ['matches', 'entryFee', 'guaranteedPrize', 'leadHours', 'windowDays']) {
      if (b[k] === undefined) continue;
      const n = Number(b[k]);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ success: false, message: 'Invalid ' + k });
      set[k] = n;
    }
    if (typeof b.leagues === 'string') set.leagues = b.leagues.slice(0, 1000);
    await Config.updateOne({ key: 'main' }, { $set: set });
    res.json({ success: true, status: await tick() });
  } catch (e) { return safeError(res, e, 'jackpot/bot'); }
});
module.exports = { router, tick };
