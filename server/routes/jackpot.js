const express = require('express');
const auth = require('../middleware/auth');
const { requireAdmin } = require('../utils/adminAuth');
const safeError = require('../utils/safeError');
const { JackpotRound, JackpotEntry } = require('../models/Jackpot');
const Match = require('../models/Match');
const walletService = require('../services/walletService');
const router = express.Router();

// ── GET CURRENT OPEN ROUND ──
router.get('/current', async (req, res) => {
  try {
    const round = await JackpotRound.findOne({ status: { $in: ['open','locked'] }, kind: req.query.kind === 'midweek' ? 'midweek' : { $ne: 'midweek' } }).sort({ createdAt: -1 }).lean();
    if (!round) return res.json({ success: true, round: null });
    if (round.status === 'open' && round.fixtures.some(f => new Date(f.commenceTime) <= new Date())) round.status = 'locked'; // jp-kickoff-lock
    const entryCount = await JackpotEntry.countDocuments({ roundId: round._id });
    res.json({ success: true, round: { ...round, entryCount } });
  } catch (e) { return safeError(res, e, 'jackpot/current'); }
});

// ── GET MY ENTRY FOR THE CURRENT ROUND ──
router.get('/my-entry/:roundId', auth, async (req, res) => {
  try {
    const entry = await JackpotEntry.findOne({ roundId: req.params.roundId, userId: req.user._id }).lean();
    res.json({ success: true, entry: entry || null });
  } catch (e) { return safeError(res, e, 'jackpot/my-entry'); }
});

// ── MY MOST RECENT ENTRY, ANY ROUND STATUS ──
// /current only ever returns an open/locked round — the moment a round the
// user entered moves to awaiting_approval or settled, it stops showing up
// there at all. Without this, results (win/lose, correct count, payout)
// become permanently invisible the instant a round finishes — the user just
// sees "no active jackpot" with zero indication of how their entry did. This
// finds their latest entry regardless of round status, so the page can show
// real results for as long as it takes them to check back.
router.get('/my-latest-entry', auth, async (req, res) => {
  try {
    const mine = await JackpotEntry.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(30).lean();
    const ofKind = await JackpotRound.find({ _id: { $in: mine.map(e => e.roundId) }, kind: req.query.kind === 'midweek' ? 'midweek' : { $ne: 'midweek' } }).lean();
    const entry = mine.find(e => ofKind.some(r => String(r._id) === String(e.roundId)));
    if (!entry) return res.json({ success: true, entry: null, round: null });
    const round = await JackpotRound.findById(entry.roundId).lean();
    res.json({ success: true, entry, round: round || null });
  } catch (e) { return safeError(res, e, 'jackpot/my-latest-entry'); }
});

// ── ENTER JACKPOT ──
router.post('/enter', auth, async (req, res) => {
  try {
    const { roundId, predictions } = req.body;
    const round = await JackpotRound.findById(roundId);
    if (!round) return res.status(404).json({ success: false, message: 'Jackpot round not found' });
    if (round.status !== 'open') return res.status(400).json({ success: false, message: 'This round is no longer accepting entries — the first fixture has kicked off' });
    if (round.fixtures.some(f => new Date(f.commenceTime) <= new Date())) return res.status(400).json({ success: false, message: 'Jackpot has started. Entries are closed.' }); // jp-kickoff-lock

    if (!Array.isArray(predictions) || predictions.length !== round.fixtures.length) {
      return res.status(400).json({ success: false, message: `You must predict all ${round.fixtures.length} fixtures` });
    }
    const fixtureIds = new Set(round.fixtures.map(f => f.matchId));
    for (const p of predictions) {
      if (!fixtureIds.has(p.matchId)) return res.status(400).json({ success: false, message: 'Invalid fixture in prediction' });
      if (!['home','draw','away'].includes(p.pick)) return res.status(400).json({ success: false, message: 'Invalid pick' });
    }

    const existing = await JackpotEntry.findOne({ roundId, userId: req.user._id });
    if (existing) return res.status(400).json({ success: false, message: 'You have already entered this round' });

    // Deduct entry fee from real wallet — same atomic, anti-double-spend path used everywhere else
    const wallet = await walletService.debit(req.user._id, 'main', round.entryFee, 'jackpot_entry', `jackpot_${roundId}_${req.user._id}`, { roundId });
    if (!wallet) return res.status(400).json({ success: false, message: 'Insufficient balance for entry fee' });

    await JackpotEntry.create({ roundId, userId: req.user._id, predictions });
    await JackpotRound.findByIdAndUpdate(roundId, { $inc: { poolAmount: round.entryFee } });

    res.json({ success: true, message: 'Entered! Good luck.', newBalance: wallet.main });
  } catch (e) {
    if (e.code === 11000) return res.status(400).json({ success: false, message: 'You have already entered this round' });
    return safeError(res, e, 'jackpot/enter', 500, 'Failed to enter jackpot');
  }
});

// ── PAST ROUNDS (results) ──
router.get('/history', async (req, res) => {
  try {
    const rounds = await JackpotRound.find({ status: 'settled' }).sort({ settledAt: -1 }).limit(10).lean();
    res.json({ success: true, data: rounds });
  } catch (e) { return safeError(res, e, 'jackpot/history'); }
});

// ── ADMIN: CREATE ROUND FROM REAL FIXTURES ──
// Fixtures must already exist in the Match collection (i.e. real matches Juan AI
// has sent us) — this never accepts a fabricated match, only matchIds that
// actually resolve to real Match documents.
router.post('/admin/create', requireAdmin, async (req, res) => {
  try {
    const { name, entryFee, matchIds, carryOverFromRoundId, guaranteedPrize } = req.body;
    if (!name || !entryFee || !Array.isArray(matchIds) || matchIds.length < 2) {
      return res.status(400).json({ success: false, message: 'name, entryFee, and at least 2 matchIds are required' });
    }
    if (guaranteedPrize != null && (isNaN(guaranteedPrize) || guaranteedPrize < 0)) {
      return res.status(400).json({ success: false, message: 'guaranteedPrize must be a non-negative number' });
    }
    const matches = await Match.find({ matchId: { $in: matchIds } }).lean();
    if (matches.length !== matchIds.length) {
      return res.status(400).json({ success: false, message: 'One or more matchIds do not correspond to a real fixture' });
    }

    // Snapshot real 1X2 odds for the price board — same resolver used
    // everywhere else on the site, so these are genuine current prices, not
    // invented numbers. A match missing odds entirely just shows no price
    // (frontend falls back to team-name-only buttons for that one fixture).
    const { resolveOdds } = require('../services/marketResolver');
    const oddsFor = (m) => ({
      home: resolveOdds(m, '1x2', 'home')?.odds ?? null,
      draw: resolveOdds(m, '1x2', 'draw')?.odds ?? null,
      away: resolveOdds(m, '1x2', 'away')?.odds ?? null
    });

    let poolAmount = 0;
    let carriedOverFrom = null;
    if (carryOverFromRoundId) {
      const prev = await JackpotRound.findById(carryOverFromRoundId).lean();
      if (prev && prev.status === 'settled') {
        const winners = await JackpotEntry.countDocuments({ roundId: prev._id, isWinner: true });
        if (winners === 0) { poolAmount = prev.poolAmount; carriedOverFrom = prev._id; }
      }
    }

    const round = await JackpotRound.create({
      name, entryFee, poolAmount, carriedOverFrom,
      guaranteedPrize: guaranteedPrize ? Number(guaranteedPrize) : 0,
      fixtures: matches.map(m => ({
        matchId: m.matchId, homeTeam: m.homeTeam, awayTeam: m.awayTeam,
        league: m.league, commenceTime: m.commenceTime, odds: oddsFor(m)
      }))
    });
    res.json({ success: true, round });
  } catch (e) { return safeError(res, e, 'jackpot/admin/create'); }
});

router.get('/admin/rounds', requireAdmin, async (req, res) => {
  try {
    const rounds = await JackpotRound.find().sort({ createdAt: -1 }).limit(20).lean();
    res.json({ success: true, data: rounds });
  } catch (e) { return safeError(res, e, 'jackpot/admin/rounds'); }
});

// ── ADMIN: ROUNDS AWAITING APPROVAL (all fixtures finished, graded, but not yet paid) ──
router.get('/admin/pending-approval', requireAdmin, async (req, res) => {
  try {
    const rounds = await JackpotRound.find({ status: 'awaiting_approval' }).sort({ createdAt: -1 }).lean();
    // Attach winner details so the admin can see exactly who/what will be paid before approving
    const withWinners = await Promise.all(rounds.map(async r => {
      const winners = await JackpotEntry.find({ roundId: r._id, isWinner: true })
        .populate('userId', 'phone username').lean();
      return { ...r, winners: winners.map(w => ({ userId: w.userId?._id, phone: w.userId?.phone, username: w.userId?.username, payout: w.payout })) };
    }));
    res.json({ success: true, data: withWinners });
  } catch (e) { return safeError(res, e, 'jackpot/admin/pending-approval'); }
});

// ── ADMIN: APPROVE A GRADED ROUND — this is the only place jackpot money actually moves ──
router.post('/admin/approve/:roundId', requireAdmin, async (req, res) => {
  try {
    const round = await JackpotRound.findById(req.params.roundId);
    if (!round) return res.status(404).json({ success:false, message:'Round not found' });
    if (round.status !== 'awaiting_approval') {
      return res.status(400).json({ success:false, message:`This round is '${round.status}', not awaiting approval.` });
    }

    const winners = await JackpotEntry.find({ roundId: round._id, isWinner: true, creditedAt: null });
    for (const w of winners) {
      // Atomic wallet credit, same trusted path used for every other real payout on the platform
      await walletService.credit(w.userId, 'main', w.payout, 'jackpot_win', `jackpot_win_${round._id}_${w.userId}`, { roundId: round._id });
      w.creditedAt = new Date();
      await w.save();
      require('../services/notificationService')
        .notify(w.userId, 'system', { title: '🎉 Jackpot Winner!', message: `You won KES ${w.payout.toLocaleString()} in the "${round.name}" jackpot!` })
        .catch(() => {});
    }

    round.status = 'settled';
    round.settledAt = new Date();
    await round.save();

    require('../services/auditService').log('admin.jackpot.approve', { targetType:'JackpotRound', targetId: round._id, meta:{ winners: winners.length } }).catch(()=>{});
    res.json({ success:true, message: `Approved — ${winners.length} winner(s) paid out.`, winnersCount: winners.length });
  } catch (e) { return safeError(res, e, 'jackpot/admin/approve'); }
});

module.exports = router;

router.use('/admin/bot', require('./jackpotBot').router);

// Admin: who entered each jackpot round (read only)
router.get('/admin/entries', requireAdmin, async (req, res) => {
  try {
    const rounds = await JackpotRound.find().sort({ createdAt: -1 }).limit(30).lean();
    const id = String(req.query.roundId || '');
    const round = rounds.find(x => String(x._id) === id) || rounds[0];
    if (!round) return res.json({ success: true, rounds: [], round: null, entries: [] });
    const rows = await JackpotEntry.find({ roundId: round._id }).sort({ createdAt: -1 }).limit(5000).lean();
    const User = require('../models/User');
    const users = await User.find({ _id: { $in: rows.map(e => e.userId) } }, { username: 1, phone: 1 }).lean();
    const who = new Map(users.map(u => [String(u._id), u]));
    const games = await require('../models/Match').find({ matchId: { $in: round.fixtures.map(f => f.matchId) } }, { matchId: 1, status: 1, score: 1 }).lean();
    const done = new Map(games.filter(g => g.status === 'finished' && g.score && g.score.home != null).map(g => [g.matchId, g.score]));
    round.fixtures.forEach(f => { const s = done.get(f.matchId); if (s) f.score = { home: s.home, away: s.away }; });
    res.json({ success: true,
      rounds: rounds.map(x => ({ id: x._id, name: x.name, status: x.status })),
      round,
      entries: rows.map(e => ({ code: 'JP' + String(e._id).slice(-8).toUpperCase(), username: who.get(String(e.userId))?.username || 'deleted user', phone: who.get(String(e.userId))?.phone || '',
        createdAt: e.createdAt, correctCount: e.correctCount, isWinner: e.isWinner, payout: e.payout, paid: !!e.creditedAt, predictions: e.predictions })) });
  } catch (e) { return safeError(res, e, 'jackpot/admin/entries'); }
});
