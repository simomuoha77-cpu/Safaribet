// Run: node server/tests/settlement.test.js   (no database / network needed: models and wallet are simulated)
const Module = require('module'); const orig = Module._load;
const store = new Map();                    // bet _id -> doc
const walletCalls = [], wallet = { credits: [], failNext: 0 }, history = [];
let countGate = null;
const Bet = {
  countDocuments: async () => {
    if (countGate) {
      const gate = countGate;
      countGate = null;
      gate.entered();
      await gate.promise;
    }
    return 0;
  },
  find: q => ({ limit: async () => [...store.values()].filter(d => d.payoutState === q.payoutState && q.status.$in.includes(d.status) && d.settledAt && d.settledAt <= q.settledAt.$lte).map(d => Object.assign(d, { save: async () => {} })) }),
  findOneAndUpdate: async (q, u) => { const d = store.get(q._id); if (!d || d.status !== q.status) return null; Object.assign(d, u.$set); return d; },
  updateOne: async (q, u) => { const d = store.get(q._id); if (d && (q.status === undefined || d.status === q.status)) { Object.assign(d, u.$set || {}); for (const k in (u.$unset || {})) delete d[k]; } return {}; }
};
Module._load = function (r, p, i) {
  if (r.endsWith('models/Bet')) return Bet;
  if (r.endsWith('models/WalletHistory')) return { exists: async q => history.some(h => h.userId === q.userId && h.reference === q.reference && h.reason === q.reason) ? { _id: 1 } : null };
  if (r.endsWith('models/Match') || r.endsWith('models/User')) return { findByIdAndUpdate: () => ({ catch() {} }), findById: () => ({ lean: async () => ({ username: 'u' }) }) };
  if (r.endsWith('models/Transaction')) return { create: async () => ({}) };
  if (r.endsWith('services/walletService')) return { payoutWin: async (uid, amt, ref) => { if (wallet.failNext > 0) { wallet.failNext--; throw new Error('db down'); } wallet.credits.push(amt); history.push({ userId: uid, reference: ref, reason: 'bet_payout' }); return { main: 1000 }; } };
  if (r.endsWith('./apifootball')) return { getFixtures: async () => [] };
  if (r.endsWith('services/finalResultService')) return {};
  if (r.endsWith('providers/sofaBetsProvider')) return {};
  if (r.endsWith('services/notificationService')) return { notify: async () => {} };
  return orig.apply(this, arguments);
};
const { runSettlement, whenIdle, _test } = require('../engine/settlementEngine.js');
const mkBet = (id, sels, stake = 100) => { const d = { _id: id, userId: 'u1', betCode: 'BET' + id, stake, status: 'pending', selections: sels, save: async function () { const s = store.get(id); Object.assign(s, { status: this.status, payout: this.payout, netPayout: this.netPayout }); } }; store.set(id, d); return d; };
let pass = 0, fail = 0;
const check = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? 'PASS ' : 'FAIL ') + name); };
(async () => {
  // 1) a winning single pays exactly once, even when settlement runs twice (repeated provider update / overlapping run)
  let b = mkBet(1, [{ result: 'won', odds: 2.0 }]);
  const r1 = await _test.finalizeBet(b);
  const b1b = mkBet(1, [{ result: 'won', odds: 2.0 }]); store.get(1).status = 'won';          // second runner sees it already settled
  const r2 = await _test.finalizeBet(Object.assign({}, b1b, { status: 'pending', save: async () => {} }));
  check('win pays once (net of 20% tax on winnings: 100 -> 180)', wallet.credits.length === 1 && wallet.credits[0] === 180);
  check('second settlement of the same bet is skipped', r2.status === 'skipped');
  // 2) concurrent finalize of the same pending bet: only one wins the claim
  wallet.credits.length = 0; history.length = 0;
  b = mkBet(2, [{ result: 'won', odds: 3.0 }]);
  const clone = () => ({ _id: 2, userId: 'u1', betCode: 'BET2', stake: 100, status: 'pending', selections: [{ result: 'won', odds: 3.0 }], save: async () => {} });
  const rs = await Promise.all([_test.finalizeBet(clone()), _test.finalizeBet(clone())]);
  check('two concurrent runs -> exactly one payout', wallet.credits.length === 1);
  // 3) wallet failure: bet is reopened, next run pays it once
  wallet.credits.length = 0; history.length = 0; wallet.failNext = 1;
  mkBet(3, [{ result: 'won', odds: 2.0 }]);
  const mk3 = () => ({ _id: 3, userId: 'u1', betCode: 'BET3', stake: 100, status: store.get(3).status, selections: [{ result: 'won', odds: 2.0 }], save: async () => {} });
  const f1 = await _test.finalizeBet(mk3());
  check('payout failure -> bet reopened as pending for retry', f1.status === 'retry' && store.get(3).status === 'pending' && wallet.credits.length === 0);
  const f2 = await _test.finalizeBet(mk3());
  check('retry pays once and marks won', f2.status === 'won' && wallet.credits.length === 1 && store.get(3).status === 'won');
  const f3 = await _test.finalizeBet(Object.assign(mk3(), { status: 'pending' }));
  check('further runs never pay again', f3.status === 'skipped' && wallet.credits.length === 1);
  // 4) losing bet: no payout
  wallet.credits.length = 0; history.length = 0;
  mkBet(4, [{ result: 'lost', odds: 2.0 }]);
  const l = await _test.finalizeBet({ _id: 4, userId: 'u1', betCode: 'BET4', stake: 100, status: 'pending', selections: [{ result: 'lost', odds: 2.0 }], save: async () => {} });
  check('losing bet pays nothing', l.status === 'lost' && wallet.credits.length === 0);
  // 5) VOID stays pending for 24 hours, then refunds the original stake once.
  const oldVoid = new Date(Date.now() - 24 * 60 * 60 * 1000 - 1000);
  mkBet(5, [{ result: 'void', odds: 2.0 }]);
  const voidSelection = { result: 'void', odds: 2.0, voidFirstSeenAt: new Date() };
  const voidBet = { _id: 5, userId: 'u1', betCode: 'BET5', stake: 100, status: 'pending', selections: [voidSelection], save: async () => {} };
  const freshVoid = await _test.finalizeBet(voidBet);
  check('fresh all-void bet remains pending during correction window', freshVoid.status === 'pending' && wallet.credits.length === 0);
  voidSelection.voidFirstSeenAt = oldVoid;
  const v = await _test.finalizeBet(voidBet);
  check('matured all-void bet refunds the stake once', v.status === 'void' && wallet.credits.length === 1 && wallet.credits[0] === 100);
  wallet.credits.length = 0; history.length = 0;
  mkBet(6, [{ result: 'won', odds: 2.0 }, { result: 'void', odds: 5.0 }]);
  const acc = await _test.finalizeBet({ _id: 6, userId: 'u1', betCode: 'BET6', stake: 100, status: 'pending', selections: [{ result: 'won', odds: 2.0 }, { result: 'void', odds: 5.0, voidFirstSeenAt: oldVoid }], save: async () => {} });
  check('matured accumulator VOID refunds the full original stake', acc.status === 'void' && wallet.credits[0] === 100);
  wallet.credits.length = 0; history.length = 0;
  mkBet(8, [{ result: 'void', odds: 2.0 }, { result: 'lost', odds: 3.0 }]);
  const vl = await _test.finalizeBet({ _id: 8, userId: 'u1', betCode: 'BET8', stake: 100, status: 'pending', selections: [{ result: 'void', odds: 2.0 }, { result: 'lost', odds: 3.0 }], save: async () => {} });
  check('lost leg takes precedence over a void leg', vl.status === 'lost' && wallet.credits.length === 0);
  // 6) different markets on one match are independent selections: one lost kills only through its own result
  mkBet(7, [{ result: 'won', odds: 1.5 }, { result: 'lost', odds: 2.0 }]);
  const mix = await _test.finalizeBet({ _id: 7, userId: 'u1', betCode: 'BET7', stake: 100, status: 'pending', selections: [{ result: 'won', odds: 1.5 }, { result: 'lost', odds: 2.0 }], save: async () => {} });
  check('accumulator with one lost leg loses', mix.status === 'lost');
  // 7) a win paid normally ends as payoutState 'paid'
  check('a paid win is marked payoutState=paid', store.get(1).payoutState === 'paid' || store.get(3).payoutState === 'paid');
  // 8) the server was stopped by a deploy right after the bet was claimed (status won, payout still owed)
  wallet.credits.length = 0; history.length = 0;
  store.set(20, { _id: 20, userId: 'u1', betCode: 'BET20', stake: 100, status: 'won', payoutState: 'pending', netPayout: 180, settledAt: new Date(Date.now() - 5 * 60000), selections: [] });
  const fixed = await _test.recoverUnpaidPayouts();
  check('recovery pays a payout interrupted by a restart', fixed === 1 && wallet.credits.length === 1 && wallet.credits[0] === 180 && store.get(20).payoutState === 'paid');
  const fixed2 = await _test.recoverUnpaidPayouts();
  check('running recovery again pays nothing more', fixed2 === 0 && wallet.credits.length === 1);
  // 9) payout had actually been credited but the server died before the state update: still never paid twice
  store.set(21, { _id: 21, userId: 'u1', betCode: 'BET21', stake: 100, status: 'won', payoutState: 'pending', netPayout: 180, settledAt: new Date(Date.now() - 5 * 60000), selections: [] });
  history.push({ userId: 'u1', reference: 'BET21', reason: 'bet_payout' });
  const before = wallet.credits.length; await _test.recoverUnpaidPayouts();
  check('already-credited payout is not credited again by recovery', wallet.credits.length === before && store.get(21).payoutState === 'paid');
  // 10) too fresh to be considered stuck (a payout is probably still running)
  store.set(22, { _id: 22, userId: 'u1', betCode: 'BET22', stake: 100, status: 'won', payoutState: 'pending', netPayout: 180, settledAt: new Date(), selections: [] });
  const before2 = wallet.credits.length; await _test.recoverUnpaidPayouts();
  check('a just-claimed payout is left alone for 90s', wallet.credits.length === before2 && store.get(22).payoutState === 'pending');
  // 11) concurrent settlement runs cannot overlap
  let signalEntered, releaseCount;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  const held = new Promise(resolve => { releaseCount = resolve; });
  countGate = { entered: signalEntered, promise: held };

  const firstRun = runSettlement(false);
  await entered;
  const duplicateRun = await runSettlement(false);
  check('overlapping settlement run is skipped', duplicateRun.skipped === true);
  check('whenIdle reports settlement is running', await whenIdle(10) === false);

  releaseCount();
  const firstResult = await firstRun;
  check('first settlement run completes normally', firstResult.skipped !== true);
  check('whenIdle reports settlement is idle afterward', await whenIdle(10) === true);

  const nextRun = await runSettlement(false);
  check('new settlement run starts after previous run completes', nextRun.skipped !== true);

  console.log('\n' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})();
