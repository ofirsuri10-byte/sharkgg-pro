/**
 * Independent adversarial tests for the poker engine (refuter pass).
 *
 * Own helpers / own rules oracle / own brute-force evaluator. Only the
 * rigged-deck + PRNG utilities are borrowed from `engineTestKit`.
 *
 * Tests whose name starts with "BUG" are EXPECTED TO FAIL: they pin a
 * confirmed defect. Everything else is a passing regression test.
 */
import { describe, expect, it } from 'vitest';
import {
  type Card,
  createDeck,
  evaluateHand,
  evaluateOmahaHand,
  HandPhase,
  PlayerActionType as A,
  PokerTable,
  type PokerTableConfig,
  SeatStatus,
} from '../../src/poker';
import {
  type BlindSpots,
  deadButtonDeal,
  forgiveMissedBlinds,
  mulberry32,
  riggedDeck,
  seededShuffle,
} from './engineTestKit';

/* ------------------------------------------------------------------ */
/*  tiny helpers                                                      */
/* ------------------------------------------------------------------ */

function mk(stacks: readonly number[], cfg: Partial<PokerTableConfig> = {}): PokerTable {
  const t = new PokerTable({
    smallBlind: 50,
    bigBlind: 100,
    maxSeats: Math.max(2, stacks.length),
    rakePercent: 0,
    rakeCap: 0,
    ...cfg,
  });
  stacks.forEach((s, i) => t.sitDown(`p${i}`, i, s));
  return t;
}
/** Act for seat `i`; throws if it is not that seat's turn. */
function go(t: PokerTable, i: number, a: A, amount = 0): void {
  if (t.currentTurn !== i) throw new Error(`expected seat ${i} to act, engine says ${t.currentTurn}`);
  t.playerAction(`p${i}`, a, amount);
}
const stacks = (t: PokerTable): number[] => t.seats.map((s) => s.stack);
const snap = (t: PokerTable): string =>
  JSON.stringify({ s: t.getState(), turnSeq: t.turnSeq, dep: t.departedContributions });
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const isLive = (st: SeatStatus): boolean => st === SeatStatus.ACTIVE || st === SeatStatus.ALL_IN;

/* ------------------------------------------------------------------ */
/*  own brute-force evaluator                                         */
/* ------------------------------------------------------------------ */

const ORDER = '23456789TJQKA';
function rank5(h: readonly Card[]): number[] {
  const v = h.map((c) => ORDER.indexOf(c.rank) + 2).sort((a, b) => b - a);
  const cnt = new Map<number, number>();
  for (const x of v) cnt.set(x, (cnt.get(x) ?? 0) + 1);
  const g = [...cnt.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const flush = h.every((c) => c.suit === h[0]!.suit);
  let st = 0;
  if (g.length === 5) {
    if (v[0]! - v[4]! === 4) st = v[0]!;
    else if (v[0] === 14 && v[1] === 5 && v[4] === 2) st = 5;
  }
  const vals = g.map((x) => x[0]);
  if (st && flush) return [8, st];
  if (g[0]![1] === 4) return [7, ...vals];
  if (g[0]![1] === 3 && g[1]![1] === 2) return [6, ...vals];
  if (flush) return [5, ...v];
  if (st) return [4, st];
  if (g[0]![1] === 3) return [3, ...vals];
  if (g[0]![1] === 2 && g[1]![1] === 2) return [2, ...vals];
  if (g[0]![1] === 2) return [1, ...vals];
  return [0, ...v];
}
function cmp(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 6; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
function combos<T>(xs: readonly T[], k: number): T[][] {
  const out: T[][] = [];
  const rec = (start: number, acc: T[]): void => {
    if (acc.length === k) {
      out.push([...acc]);
      return;
    }
    for (let i = start; i < xs.length; i++) {
      acc.push(xs[i]!);
      rec(i + 1, acc);
      acc.pop();
    }
  };
  rec(0, []);
  return out;
}
function myBest(hole: readonly Card[], board: readonly Card[], omaha: boolean): number[] {
  let best: number[] = [-1];
  const cands = omaha
    ? combos(hole, 2).flatMap((two) => combos(board, 3).map((three) => [...two, ...three]))
    : combos([...hole, ...board], 5);
  for (const c of cands) {
    const r = rank5(c);
    if (cmp(r, best) > 0) best = r;
  }
  return best;
}
const CAT = [
  'HIGH_CARD',
  'PAIR',
  'TWO_PAIR',
  'THREE_OF_A_KIND',
  'STRAIGHT',
  'FLUSH',
  'FULL_HOUSE',
  'FOUR_OF_A_KIND',
  'STRAIGHT_FLUSH',
];
const cd = (s: string): Card[] =>
  s
    .trim()
    .split(/\s+/)
    .map((x) => ({ rank: x[0] as Card['rank'], suit: x[1] as Card['suit'] }));

/* ------------------------------------------------------------------ */
/*  own settlement oracle (rake 0, nobody left mid-hand)              */
/* ------------------------------------------------------------------ */

interface EndSeat {
  index: number;
  commit: number;
  live: boolean;
  hole: Card[];
}
/** Returns chips paid back to each seat index (uncalled + winnings) and the uncalled amount. */
function oracle(
  seats: EndSeat[],
  board: Card[],
  button: number,
  nSeats: number,
  omaha: boolean,
): { paid: Map<number, number>; uncalled: number } {
  const paid = new Map<number, number>();
  const give = (i: number, x: number): void => void paid.set(i, (paid.get(i) ?? 0) + x);
  const inHand = seats.filter((s) => s.commit > 0);
  const levels = [...new Set(inHand.map((s) => s.commit))].sort((a, b) => a - b);
  const pots: { amount: number; elig: number[] }[] = [];
  let prev = 0;
  let uncalled = 0;
  for (const L of levels) {
    const reached = inHand.filter((s) => s.commit >= L);
    const amount = (L - prev) * reached.length;
    prev = L;
    if (reached.length === 1) {
      // nobody matched this layer
      give(reached[0]!.index, amount);
      uncalled += amount;
      continue;
    }
    const elig = reached.filter((s) => s.live).map((s) => s.index).sort((a, b) => a - b);
    const last = pots[pots.length - 1];
    if (elig.length === 0 || (last && last.elig.join() === elig.join())) {
      if (!last) throw new Error('oracle: dead layer with no pot');
      last.amount += amount;
    } else pots.push({ amount, elig });
  }
  const liveSeats = seats.filter((s) => s.live);
  const dist = (i: number): number => (i - button - 1 + nSeats) % nSeats;
  for (const pot of pots) {
    let winners: number[];
    if (liveSeats.length === 1) winners = pot.elig;
    else {
      const scored = pot.elig.map((i) => ({
        i,
        r: myBest(seats.find((s) => s.index === i)!.hole, board, omaha),
      }));
      let best = scored[0]!.r;
      for (const s of scored) if (cmp(s.r, best) > 0) best = s.r;
      winners = scored.filter((s) => cmp(s.r, best) === 0).map((s) => s.i);
    }
    winners.sort((a, b) => dist(a) - dist(b));
    const base = Math.floor(pot.amount / winners.length);
    let odd = pot.amount - base * winners.length;
    for (const w of winners) {
      give(w, base + (odd > 0 ? 1 : 0));
      if (odd > 0) odd--;
    }
  }
  return { paid, uncalled };
}

/* ================================================================== */
/*  CONFIRMED BUGS (these tests fail on purpose)                      */
/* ================================================================== */

describe('refuter — confirmed bugs (expected to FAIL)', () => {
  it('BUG-1a: all-in over-shove then stand-up — opponent wins chips he could never have covered (uncalled bet not returned)', () => {
    // Heads-up. p0 (button/SB) has 10,000; p1 (BB) has 200 in total.
    const t = mk([10_000, 200]);
    t.startHand();
    go(t, 0, A.RAISE, 10_000); // shove; only 200 of it can ever be matched
    expect(t.currentTurn).toBe(1); // p1 is thinking
    t.standUp('p0'); // p0 leaves (disconnect / Leave Table)
    expect(t.handInProgress).toBe(false);
    // Rule: an unmatched bet always goes back to the bettor; a player can
    // never win more from an opponent than his own stack. p1 started with 200.
    expect(t.seats[1]!.stack).toBeLessThanOrEqual(400);
  });

  it('BUG-1b: same with a normal (not all-in) bet bigger than the opponent stack', () => {
    const t = mk([10_000, 200]);
    t.startHand();
    go(t, 0, A.RAISE, 5_000);
    const p0StackLeft = t.seats[0]!.stack; // 5,000 behind — leaves the table with him
    t.standUp('p0');
    expect(p0StackLeft).toBe(5_000);
    expect(t.handInProgress).toBe(false);
    expect(t.seats[1]!.stack).toBeLessThanOrEqual(400); // engine pays 5,200
  });

  it('BUG-1c: three-way — the leaver\'s unmatchable excess is handed to the bigger all-in stack', () => {
    // Flop: p1 bets 5,000; p2 calls all-in for 200; p0 calls all-in for 100. p1 then leaves.
    const t = mk([200, 10_000, 300]);
    t.startHand(); // button 0, SB 1, BB 2
    go(t, 0, A.CALL);
    go(t, 1, A.CALL);
    go(t, 2, A.CHECK);
    expect(t.phase).toBe(HandPhase.FLOP);
    go(t, 1, A.RAISE, 5_000);
    go(t, 2, A.CALL); // all-in 200
    go(t, 0, A.CALL); // all-in 100
    // In instant mode the board already ran out; use paced to get a window instead.
    expect(t.handInProgress).toBe(false);
    // (sanity for the instant path: p1 got 4,800 back)
    expect(sum(stacks(t))).toBe(10_500);

    const p = mk([200, 10_000, 300], { pacedRunout: true });
    p.startHand();
    go(p, 0, A.CALL);
    go(p, 1, A.CALL);
    go(p, 2, A.CHECK);
    go(p, 1, A.RAISE, 5_000);
    go(p, 2, A.CALL);
    go(p, 0, A.CALL);
    expect(p.awaitingAdvance).toBe(true);
    const behind = p.seats[1]!.stack;
    p.standUp('p1'); // leaves during the runout pause
    while (p.handInProgress) p.continueRunout();
    // p0 and p2 together started the hand with 500; the most they can hold now
    // is their own 500 + what p1 actually had matched (100 preflop + 200 flop).
    expect(p.seats[0]!.stack + p.seats[2]!.stack).toBeLessThanOrEqual(500 + 300);
    expect(behind).toBe(4_900);
  });

  it('BUG-2 (fixed): the constructor rejects 3 hole cards (only 2, 4, 5, 6 are playable)', () => {
    expect(() => mk([1_000, 1_000], { holeCardsPerPlayer: 3 })).toThrow(/holeCardsPerPlayer/);
  });
});

/* ================================================================== */
/*  Re-open rule                                                      */
/* ================================================================== */

describe('refuter — re-opening the betting', () => {
  /** 4 players reach the flop having put in 100 each. Flop order: 1,2,3,0. */
  function flop4(st: number[]): PokerTable {
    const t = mk(st);
    t.startHand();
    go(t, 3, A.CALL);
    go(t, 0, A.CALL);
    go(t, 1, A.CALL);
    go(t, 2, A.CHECK);
    expect(t.phase).toBe(HandPhase.FLOP);
    return t;
  }

  it('two short all-ins from different seats add up to a full raise: the original bettor may re-raise, the in-between caller may not', () => {
    // seat1 = A (deep), seat2 = B (150 left), seat3 = C (deep), seat0 = D (200 left)
    const t = flop4([300, 10_000, 250, 10_000]);
    go(t, 1, A.RAISE, 100); // A bets 100
    go(t, 2, A.RAISE, 150); // B all-in 150 (short)
    expect(t.getState().canRaise).toBe(true); // C has not acted yet
    go(t, 3, A.CALL); // C calls 150
    go(t, 0, A.RAISE, 200); // D all-in 200 (short)
    // A faces 100 more = one full raise → open again. Minimum raise-to 300.
    expect(t.currentTurn).toBe(1);
    expect(t.getState().canRaise).toBe(true);
    expect(t.getState().minRaiseTo).toBe(300);
    go(t, 1, A.CALL);
    // C faces only 50 since calling → call or fold.
    expect(t.currentTurn).toBe(3);
    expect(t.getState().canRaise).toBe(false);
    expect(t.getState().minRaiseTo).toBeNull();
    const before = snap(t);
    expect(() => t.playerAction('p3', A.RAISE, 400)).toThrow();
    expect(() => t.playerAction('p3', A.RAISE, 9_900)).toThrow(); // shoving is a raise too
    expect(snap(t)).toBe(before);
    go(t, 3, A.CALL);
    expect(t.phase).toBe(HandPhase.TURN);
    // Nothing leaks to the next street: both deep players may bet again.
    expect(t.currentTurn).toBe(1);
    expect(t.getState().canRaise).toBe(true);
    go(t, 1, A.CHECK);
    expect(t.getState().canRaise).toBe(true);
  });

  it('if the original bettor does re-raise, the in-between caller is re-opened too', () => {
    const t = flop4([300, 10_000, 250, 10_000]);
    go(t, 1, A.RAISE, 100);
    go(t, 2, A.RAISE, 150);
    go(t, 3, A.CALL);
    go(t, 0, A.RAISE, 200);
    expect(() => t.playerAction('p1', A.RAISE, 299)).toThrow(); // below the minimum
    go(t, 1, A.RAISE, 300);
    expect(t.currentTurn).toBe(3);
    expect(t.getState().canRaise).toBe(true);
    expect(t.getState().minRaiseTo).toBe(400);
    go(t, 3, A.RAISE, 400);
    expect(t.currentTurn).toBe(1);
    expect(t.getState().canRaise).toBe(true);
  });

  it('one short all-in does not reopen; the lone remaining caller cannot raise', () => {
    const t = flop4([10_000, 10_000, 250, 10_000]);
    go(t, 1, A.RAISE, 100);
    go(t, 2, A.RAISE, 150); // short all-in
    go(t, 3, A.FOLD);
    go(t, 0, A.FOLD);
    expect(t.currentTurn).toBe(1);
    expect(t.amountToCall('p1')).toBe(50);
    expect(t.getState().canRaise).toBe(false);
    const before = snap(t);
    expect(() => t.playerAction('p1', A.RAISE, 1_000)).toThrow();
    expect(snap(t)).toBe(before);
    go(t, 1, A.CALL);
    expect(t.handInProgress).toBe(false);
    expect(sum(stacks(t))).toBe(30_250);
  });

  it('after a big raise, a short all-in over it does not reopen the raiser but a second one that completes the raise does', () => {
    // flop: seat1 bets 100, seat2 raises to 400 (step 300), seat3 all-in 500, seat0 all-in 700
    const t = flop4([800, 10_000, 10_000, 600]);
    go(t, 1, A.RAISE, 100);
    go(t, 2, A.RAISE, 400);
    go(t, 3, A.RAISE, 500); // short (+100 < 300)
    go(t, 0, A.RAISE, 700); // short (+200), cumulative +300 over seat2's 400
    // seat1 has not acted since the 400 raise → open.
    expect(t.currentTurn).toBe(1);
    expect(t.getState().canRaise).toBe(true);
    expect(t.getState().minRaiseTo).toBe(1_000);
    go(t, 1, A.CALL);
    // seat2 raised to 400 and now faces 300 more = his own raise size → reopened.
    expect(t.currentTurn).toBe(2);
    expect(t.getState().canRaise).toBe(true);
    go(t, 2, A.CALL);
    expect(t.phase).toBe(HandPhase.TURN);
  });

  it('BB option: limpers cannot close the round; BB may raise and that reopens everyone', () => {
    const t = mk([10_000, 10_000, 10_000, 10_000]);
    t.startHand();
    go(t, 3, A.CALL);
    go(t, 0, A.CALL);
    go(t, 1, A.CALL);
    expect(t.phase).toBe(HandPhase.PRE_FLOP);
    expect(t.currentTurn).toBe(2);
    expect(t.getState().canRaise).toBe(true);
    expect(t.getState().minRaiseTo).toBe(200);
    go(t, 2, A.RAISE, 400);
    expect(t.currentTurn).toBe(3);
    expect(t.getState().canRaise).toBe(true);
    expect(t.getState().minRaiseTo).toBe(700);
    go(t, 3, A.CALL);
    go(t, 0, A.CALL);
    go(t, 1, A.CALL);
    expect(t.phase).toBe(HandPhase.FLOP);
  });

  it('preflop: short all-in over the blind — BB (not acted) may raise, an earlier limper may not', () => {
    const t = mk([150, 10_000, 10_000, 10_000]);
    t.startHand();
    go(t, 3, A.CALL); // UTG limps
    go(t, 0, A.RAISE, 150); // button all-in 150 (short)
    go(t, 1, A.FOLD);
    expect(t.currentTurn).toBe(2);
    expect(t.getState().canRaise).toBe(true);
    expect(t.getState().minRaiseTo).toBe(250);
    go(t, 2, A.CALL);
    expect(t.currentTurn).toBe(3);
    expect(t.getState().canRaise).toBe(false);
    expect(() => t.playerAction('p3', A.RAISE, 500)).toThrow();
    go(t, 3, A.CALL);
    expect(t.phase).toBe(HandPhase.FLOP);
    // new street: reopened for both
    expect(t.getState().canRaise).toBe(true);
  });

  it('reopen state does not leak into the next hand', () => {
    const t = flop4([10_000, 10_000, 250, 10_000]);
    go(t, 1, A.RAISE, 100);
    go(t, 2, A.RAISE, 150);
    go(t, 3, A.FOLD);
    go(t, 0, A.FOLD);
    go(t, 1, A.CALL);
    expect(t.handInProgress).toBe(false);
    for (const s of t.seats) if (s.stack === 0) s.stack = 5_000;
    t.startHand();
    for (let i = 0; i < 4 && t.phase === HandPhase.PRE_FLOP; i++) {
      expect(t.getState().canRaise).toBe(true);
      t.playerAction(`p${t.currentTurn}`, A.CALL);
    }
  });
});

/* ================================================================== */
/*  Lone actor / short blinds                                         */
/* ================================================================== */

describe('refuter — lone player facing all-in blinds', () => {
  it('heads-up, BB all-in for 60: SB owes 10, cannot be charged 50; raise control is off', () => {
    const t = mk([1_000, 60]);
    const s = t.startHand();
    expect(s.currentTurn).toBe(0);
    expect(t.amountToCall('p0')).toBe(10);
    expect(s.canRaise).toBe(false);
    go(t, 0, A.CALL);
    expect(t.handInProgress).toBe(false);
    expect(sum(stacks(t))).toBe(1_060);
    expect(t.seats[0]!.stack === 940 || t.seats[0]!.stack === 1_060 || t.seats[0]!.stack === 1_000).toBe(true);
  });

  it('heads-up, BB all-in for 60: SB may fold and loses only the 50', () => {
    const t = mk([1_000, 60]);
    t.startHand();
    go(t, 0, A.FOLD);
    expect(stacks(t)).toEqual([950, 110]);
  });

  it('heads-up, BB all-in for 60: a RAISE from the SB is only an over-shove — extra comes straight back', () => {
    const t = mk([1_000, 60]);
    t.startHand();
    go(t, 0, A.RAISE, 1_000);
    expect(t.handInProgress).toBe(false);
    expect(sum(stacks(t))).toBe(1_060);
    expect([940, 1_000, 1_060]).toContain(t.seats[0]!.stack);
  });

  it('heads-up, SB all-in for 20: BB is never asked to act and gets 80 back', () => {
    const t = mk([20, 1_000], {
      shuffle: riggedDeck([1, 0], { 1: 'As Ah', 0: '7c 2d' }, 'Kd Qd 9s 5h 3c'),
    });
    t.startHand();
    expect(t.handInProgress).toBe(false);
    expect(stacks(t)).toEqual([0, 1_020]);
  });

  it('lone actor IS the big blind (SB all-in 30, button folds): no action owed, 70 uncalled returned', () => {
    const t = mk([1_000, 30, 1_000], {
      shuffle: riggedDeck([1, 2, 0], { 1: 'As Ah', 2: '7c 2d', 0: '9c 9d' }, 'Kd Qd 8s 5h 3c'),
    });
    t.startHand();
    go(t, 0, A.FOLD);
    expect(t.handInProgress).toBe(false);
    expect(stacks(t)).toEqual([1_000, 60, 970]);
  });

  it('unequal short blinds, 4-handed: SB all-in 20, BB all-in 60 — last player owes 60, not 100', () => {
    const t = mk([1_000, 20, 60, 1_000]);
    t.startHand();
    expect(t.currentTurn).toBe(3);
    expect(t.amountToCall('p3')).toBe(100); // two players can still act: a call is the full blind
    go(t, 3, A.FOLD);
    expect(t.currentTurn).toBe(0);
    expect(t.amountToCall('p0')).toBe(60);
    go(t, 0, A.CALL);
    expect(t.handInProgress).toBe(false);
    expect(sum(stacks(t))).toBe(2_080);
    expect(t.seats[0]!.stack).toBeGreaterThanOrEqual(940);
  });

  it('unequal short blinds: first caller pays 100, then gets 40 back when the other folds', () => {
    const t = mk([1_000, 20, 60, 1_000], {
      shuffle: riggedDeck(
        [1, 2, 3, 0],
        { 1: '2c 3d', 2: '4c 9h', 3: 'As Ah', 0: '9c 9d' },
        'Kd Qd 8s 5h 6c',
      ),
    });
    t.startHand();
    go(t, 3, A.CALL);
    go(t, 0, A.FOLD);
    expect(t.handInProgress).toBe(false);
    expect(stacks(t)).toEqual([1_000, 0, 0, 1_080]);
  });

  it('a third player with a bigger live all-in keeps currentBet up (SB must call 500, not 60)', () => {
    const t = mk([1_000, 1_000, 60, 500]);
    t.startHand();
    go(t, 3, A.RAISE, 500); // UTG all-in 500
    go(t, 0, A.FOLD);
    expect(t.currentTurn).toBe(1);
    expect(t.currentBet).toBe(500);
    expect(t.amountToCall('p1')).toBe(450);
    go(t, 1, A.CALL);
    expect(t.handInProgress).toBe(false);
    expect(sum(stacks(t))).toBe(2_560);
  });

  it('short BB (60) with two deep players: both pay the full 100 and play a side pot', () => {
    const t = mk([1_000, 1_000, 60], {
      shuffle: riggedDeck([1, 2, 0], { 1: 'Ks Kh', 2: 'As Ah', 0: '7c 2d' }, 'Qd Jd 8s 5h 3c'),
    });
    t.startHand();
    go(t, 0, A.CALL);
    go(t, 1, A.CALL);
    expect(t.phase).toBe(HandPhase.FLOP);
    while (t.handInProgress) t.playerAction(`p${t.currentTurn}`, A.CHECK);
    // main 180 → BB (aces); side 80 → SB (kings)
    expect(stacks(t)).toEqual([900, 980, 180]);
  });
});

/* ================================================================== */
/*  Uncalled bets, side pots, dead money                              */
/* ================================================================== */

describe('refuter — pots', () => {
  it('folded player put in more than the all-in player; river bet uncalled', () => {
    const t = mk([5_000, 5_000, 300], {
      shuffle: riggedDeck([1, 2, 0], { 1: 'Ks Kh', 2: 'As Ah', 0: 'Qc Qd' }, '7d 2d 8s 5h 3c'),
    });
    t.startHand();
    go(t, 0, A.RAISE, 300);
    go(t, 1, A.RAISE, 900);
    go(t, 2, A.CALL); // all-in 300
    go(t, 0, A.CALL);
    expect(t.phase).toBe(HandPhase.FLOP);
    go(t, 1, A.RAISE, 1_000);
    go(t, 0, A.FOLD);
    expect(t.handInProgress).toBe(false);
    // main 900 → seat2; side 1,200 → seat1; 1,000 back to seat1
    expect(stacks(t)).toEqual([4_100, 5_300, 900]);
    expect(t.lastSettlement?.uncalledReturned).toEqual({ seatIndex: 1, amount: 1_000 });
  });

  it('walk: BB gets the SB only, 50 of his own blind is "uncalled", nothing raked', () => {
    const t = mk([1_000, 1_000, 1_000], { rakePercent: 5 });
    t.startHand();
    go(t, 0, A.FOLD);
    go(t, 1, A.FOLD);
    expect(stacks(t)).toEqual([1_000, 950, 1_050]);
    expect(t.lastRake).toBe(0);
  });

  it('dead-money-only pot: both blinds leave 3-handed → the button (0 in) takes the 150', () => {
    const t = mk([1_000, 1_000, 1_000]);
    t.startHand();
    t.standUp('p1');
    expect(t.handInProgress).toBe(true);
    t.standUp('p2');
    expect(t.handInProgress).toBe(false);
    expect(t.seats[0]!.stack).toBe(1_150);
    expect(t.lastHandResult?.potAwarded).toBe(150);
    expect(t.pot).toBe(0);
  });

  it('dead-money-only pot with two live seats that put in 0: hand goes on and chips are conserved', () => {
    const t = mk([1_000, 1_000, 1_000, 1_000]);
    t.startHand();
    t.standUp('p1');
    t.standUp('p2');
    expect(t.handInProgress).toBe(true);
    expect(t.currentTurn).toBe(3);
    go(t, 3, A.FOLD);
    expect(t.handInProgress).toBe(false);
    expect(stacks(t)).toEqual([1_150, 0, 0, 1_000]);
  });

  it('odd chips: 350 split three ways goes 117/117/116 clockwise from the button', () => {
    const t = mk([1_000, 1_000, 1_000, 1_000], {
      shuffle: riggedDeck(
        [1, 2, 3, 0],
        { 1: '2c 3d', 2: '4c 4d', 3: '5c 5d', 0: '6c 6d' },
        'As Ks Qs Js Ts',
      ),
    });
    t.startHand();
    go(t, 3, A.CALL);
    go(t, 0, A.CALL);
    go(t, 1, A.FOLD);
    go(t, 2, A.CHECK);
    while (t.handInProgress) t.playerAction(`p${t.currentTurn}`, A.CHECK);
    expect(stacks(t)).toEqual([1_016, 950, 1_017, 1_017]);
  });
});

/* ================================================================== */
/*  Rake                                                              */
/* ================================================================== */

describe('refuter — rake', () => {
  it('preflop all-in that runs the board IS raked; cap applies once per hand', () => {
    const t = mk([10_000, 10_000], {
      rakePercent: 5,
      rakeCap: 300,
      shuffle: riggedDeck([1, 0], { 1: 'As Ah', 0: '7c 2d' }, 'Kd Qd 9s 5h 3c'),
    });
    t.startHand();
    go(t, 0, A.RAISE, 10_000);
    go(t, 1, A.CALL);
    expect(t.lastRake).toBe(300);
    expect(stacks(t)).toEqual([0, 19_700]);
  });

  it('flop bet, everyone folds: the returned bet is not raked, the pot is', () => {
    const t = mk([10_000, 10_000], { rakePercent: 5, rakeCap: 0 });
    t.startHand();
    go(t, 0, A.CALL);
    go(t, 1, A.CHECK);
    go(t, 1, A.RAISE, 1_000);
    go(t, 0, A.FOLD);
    expect(t.lastRake).toBe(10); // 5% of 200
    expect(stacks(t)).toEqual([9_900, 10_090]);
  });

  it('preflop all-in, opponent leaves during the paced pause before the flop: no flop, no drop', () => {
    const t = mk([1_000, 1_000], { rakePercent: 5, pacedRunout: true });
    t.startHand();
    go(t, 0, A.RAISE, 1_000);
    go(t, 1, A.CALL);
    expect(t.awaitingAdvance).toBe(true);
    t.standUp('p0');
    expect(t.handInProgress).toBe(false);
    expect(t.lastRake).toBe(0);
    expect(t.seats[1]!.stack).toBe(2_000);
    const before = snap(t);
    t.continueRunout(); // must be a no-op now
    expect(snap(t)).toBe(before);
  });

  it('odd-cent rake across a main and a side pot balances to the cent', () => {
    const t = mk([333, 1_777, 1_777], {
      rakePercent: 3.33,
      rakeCap: 0,
      shuffle: riggedDeck([1, 2, 0], { 1: 'Ks Kh', 2: 'Kc Kd', 0: 'As Ah' }, 'Qd Jd 8s 5h 3c'),
    });
    t.startHand();
    go(t, 0, A.RAISE, 333);
    go(t, 1, A.RAISE, 1_777);
    go(t, 2, A.CALL);
    expect(t.handInProgress).toBe(false);
    const pot = 333 + 1_777 * 2;
    const rake = Math.floor((pot * 333) / 10_000);
    expect(t.lastRake).toBe(rake);
    expect(sum(stacks(t)) + rake).toBe(pot);
    for (const p of t.lastSettlement!.payouts) expect(p.rake).toBeGreaterThanOrEqual(0);
  });
});

/* ================================================================== */
/*  Pot-limit                                                         */
/* ================================================================== */

describe('refuter — PLO limits', () => {
  const plo = { holeCardsPerPlayer: 4 };

  it('preflop pot-size: UTG 350, SB 300, BB after SB completes 300', () => {
    const t = mk([10_000, 10_000, 10_000], plo);
    let s = t.startHand();
    expect(s.currentTurn).toBe(0);
    expect(s.maxRaiseTo).toBe(350);
    expect(s.minRaiseTo).toBe(200);
    go(t, 0, A.FOLD);
    s = t.getState();
    expect(s.maxRaiseTo).toBe(300);
    go(t, 1, A.CALL);
    s = t.getState();
    expect(s.currentTurn).toBe(2);
    expect(s.maxRaiseTo).toBe(300);
    const before = snap(t);
    expect(() => t.playerAction('p2', A.RAISE, 301)).toThrow();
    expect(() => t.playerAction('p2', A.RAISE, 10_000)).toThrow(); // all-in above pot
    expect(snap(t)).toBe(before);
    go(t, 2, A.RAISE, 300);
    expect(t.getState().maxRaiseTo).toBe(300 + 400 + 200); // SB: call 200 → pot 600 → to 900
  });

  it('after two limps the SB may make it 500', () => {
    const t = mk([10_000, 10_000, 10_000, 10_000], plo);
    t.startHand();
    go(t, 3, A.CALL);
    go(t, 0, A.CALL);
    expect(t.getState().maxRaiseTo).toBe(500);
    go(t, 1, A.RAISE, 500);
    expect(t.getState().maxRaiseTo).toBe(500 + 800 + 400); // BB: call 400 → 1,200 → to 1,700
  });

  it('after a short all-in (150): next player min 250, max 600', () => {
    const t = mk([10_000, 10_000, 10_000, 150], plo);
    t.startHand();
    go(t, 3, A.RAISE, 150);
    const s = t.getState();
    expect(s.minRaiseTo).toBe(250);
    expect(s.maxRaiseTo).toBe(600);
  });

  it('stack smaller than a min raise: all-in is the only raise and min ≤ max', () => {
    const t = mk([180, 10_000, 10_000], plo);
    const s = t.startHand();
    expect(s.canRaise).toBe(true);
    expect(s.minRaiseTo).toBe(180);
    expect(s.minRaiseTo!).toBeLessThanOrEqual(s.maxRaiseTo!);
    expect(() => t.playerAction('p0', A.RAISE, 150)).toThrow(); // not all-in, below min
    go(t, 0, A.RAISE, 180);
    expect(t.seats[0]!.status).toBe(SeatStatus.ALL_IN);
  });

  it('postflop: opening bet is capped at the pot', () => {
    const t = mk([10_000, 10_000], plo);
    t.startHand();
    go(t, 0, A.CALL);
    go(t, 1, A.CHECK);
    const s = t.getState();
    expect(s.maxRaiseTo).toBe(200);
    expect(s.minRaiseTo).toBe(100);
    expect(() => t.playerAction('p1', A.RAISE, 201)).toThrow();
    go(t, 1, A.RAISE, 200);
    expect(t.getState().maxRaiseTo).toBe(200 + 400 + 200); // call 200 → pot 600 → to 800
  });

  it('PLO6 fills a 7-seat table from one deck; 8 seats are refused', () => {
    expect(() => mk([1, 1], { holeCardsPerPlayer: 6, maxSeats: 8 })).toThrow();
    const t = mk([1_000, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000], { holeCardsPerPlayer: 6 });
    t.startHand();
    let guard = 0;
    while (t.handInProgress && guard++ < 200) {
      t.playerAction(`p${t.currentTurn}`, A.CALL);
    }
    expect(t.handInProgress).toBe(false);
    expect(t.communityCards).toHaveLength(5);
    const seen = new Set<string>();
    for (const s of t.seats) for (const c of s.holeCards) seen.add(c.rank + c.suit);
    for (const c of t.communityCards) seen.add(c.rank + c.suit);
    expect(seen.size).toBe(47);
    expect(sum(stacks(t))).toBe(7_000);
  });
});

/* ================================================================== */
/*  Illegal input                                                     */
/* ================================================================== */

describe('refuter — illegal input leaves the table untouched', () => {
  it('bad raise amounts, wrong user, unknown action, checking into a bet', () => {
    const t = mk([1_000, 1_000, 1_000]);
    t.startHand();
    const before = snap(t);
    for (const bad of [NaN, Infinity, -Infinity, -100, 0, 150.5, 100, 199, 2 ** 53, '300' as unknown as number]) {
      expect(() => t.playerAction('p0', A.RAISE, bad), String(bad)).toThrow();
      expect(snap(t)).toBe(before);
    }
    expect(() => t.playerAction('p1', A.CALL)).toThrow();
    expect(() => t.playerAction('nobody', A.FOLD)).toThrow();
    expect(() => t.playerAction('p0', 'SHOVE' as unknown as A)).toThrow();
    expect(() => t.playerAction('p0', A.CHECK)).toThrow();
    expect(snap(t)).toBe(before);
    // a huge but valid integer is just an all-in
    t.playerAction('p0', A.RAISE, Number.MAX_SAFE_INTEGER);
    expect(t.seats[0]!.status).toBe(SeatStatus.ALL_IN);
    expect(t.currentBet).toBe(1_000);
  });

  it('acting after the hand ended, bad sit-downs, and a refused startHand change nothing', () => {
    const t = mk([1_000, 1_000]);
    t.startHand();
    go(t, 0, A.FOLD);
    const before = snap(t);
    expect(() => t.playerAction('p1', A.CHECK)).toThrow();
    expect(() => t.playerAction('p0', A.RAISE, 500)).toThrow();
    expect(() => t.advancePhase()).toThrow();
    t.continueRunout();
    expect(() => t.sitDown('p0', 1, 500)).toThrow();
    expect(snap(t)).toBe(before);

    const e = new PokerTable({ smallBlind: 50, bigBlind: 100, maxSeats: 3 });
    for (const bad of [NaN, -1, 0, 10.5, Infinity]) {
      expect(() => e.sitDown('x', 0, bad), String(bad)).toThrow();
    }
    expect(() => e.sitDown('x', 7, 100)).toThrow();
    expect(e.seats.every((s) => s.status === SeatStatus.EMPTY && s.userId === null)).toBe(true);

    // one willing player: refused, nothing moved (button, hand number, stacks)
    t.setSittingOut('p0', true);
    const b2 = snap(t);
    expect(() => t.startHand()).toThrow();
    expect(snap(t)).toBe(b2);
    t.setSittingOut('p0', false);
    t.startHand();
    expect(t.handInProgress).toBe(true);
  });

  it('a broken shuffle is refused before anything moves', () => {
    let broken = true;
    const t = mk([1_000, 1_000], { shuffle: (d) => (broken ? d.slice(1) : d) });
    const before = snap(t);
    expect(() => t.startHand()).toThrow();
    expect(snap(t)).toBe(before);
    broken = false;
    t.startHand();
    expect(t.handNumber).toBe(1);
  });
});

/* ================================================================== */
/*  Seating / button / heads-up                                       */
/* ================================================================== */

describe('refuter — button and heads-up order', () => {
  it('heads-up: button posts SB and acts first preflop, BB first on later streets; button alternates', () => {
    const t = mk([10_000, 10_000]);
    for (let h = 0; h < 4; h++) {
      t.startHand();
      const b = t.dealerButtonPosition;
      expect(b).toBe(h % 2);
      expect(t.seats[b]!.committedThisHand).toBe(50);
      expect(t.currentTurn).toBe(b);
      go(t, b, A.CALL);
      expect(t.phase).toBe(HandPhase.PRE_FLOP); // BB option
      go(t, 1 - b, A.CHECK);
      for (const ph of [HandPhase.FLOP, HandPhase.TURN, HandPhase.RIVER]) {
        expect(t.phase).toBe(ph);
        go(t, 1 - b, A.CHECK);
        go(t, b, A.CHECK);
      }
      expect(t.handInProgress).toBe(false);
    }
  });

  it('3-handed → heads-up after a bust / sit-out / stand-up keeps heads-up order and skips the hole', () => {
    const t = mk([10_000, 10_000, 10_000]);
    t.startHand(); // button 0
    go(t, 0, A.FOLD);
    go(t, 1, A.FOLD);
    t.setSittingOut('p1', true);
    t.startHand();
    expect(t.dealerButtonPosition).toBe(2);
    expect(t.seats[1]!.holeCards).toHaveLength(0);
    expect(t.seats[2]!.committedThisHand).toBe(50);
    expect(t.seats[0]!.committedThisHand).toBe(100);
    expect(t.currentTurn).toBe(2);
    go(t, 2, A.CALL);
    go(t, 0, A.CHECK);
    expect(t.currentTurn).toBe(0); // BB first postflop
    go(t, 0, A.RAISE, 100);
    go(t, 2, A.FOLD);
    t.startHand();
    expect(t.dealerButtonPosition).toBe(0);
    expect(t.currentTurn).toBe(0);
    go(t, 0, A.FOLD);
    t.standUp('p2');
    t.setSittingOut('p1', false);
    t.startHand();
    expect([0, 1]).toContain(t.dealerButtonPosition);
    expect(t.seats[2]!.holeCards).toHaveLength(0);
    expect(t.currentTurn).toBe(t.dealerButtonPosition);
  });

  it('a busted seat is never dealt in; a player who sits down mid-hand waits', () => {
    const t = mk([100, 10_000, 10_000], {
      shuffle: riggedDeck([1, 2, 0], { 1: 'Ks Kh', 2: 'As Ah', 0: '7c 2d' }, 'Qd Jd 8s 5h 3c'),
    });
    t.startHand();
    go(t, 0, A.CALL); // all-in 100
    go(t, 1, A.FOLD);
    expect(t.handInProgress).toBe(false);
    expect(t.seats[0]!.stack).toBe(0);
    t.startHand();
    expect(t.seats[0]!.holeCards).toHaveLength(0);
    expect(t.seats[0]!.status).toBe(SeatStatus.SITTING_OUT);
    expect(t.dealerButtonPosition).not.toBe(0);
    t.standUp('p0');
    t.sitDown('late', 0, 5_000);
    expect(t.seats[0]!.status).toBe(SeatStatus.SITTING_OUT);
    expect(t.seats[0]!.holeCards).toHaveLength(0);
  });
});

/* ================================================================== */
/*  Stand-ups                                                         */
/* ================================================================== */

describe('refuter — stand-up mid-hand', () => {
  it('on your turn as last to act: the round closes and the street is dealt', () => {
    const t = mk([1_000, 1_000, 1_000, 1_000]);
    t.startHand();
    go(t, 3, A.CALL);
    go(t, 0, A.CALL);
    go(t, 1, A.CALL);
    expect(t.currentTurn).toBe(2); // BB option
    t.standUp('p2');
    expect(t.phase).toBe(HandPhase.FLOP);
    expect(t.currentTurn).toBe(1);
    expect(t.pot).toBe(400);
    expect(sum(stacks(t)) + t.pot).toBe(3_100);
  });

  it('out of turn, leaving two players who are already square: street advances, turn is valid', () => {
    const t = mk([1_000, 1_000, 1_000]);
    t.startHand();
    go(t, 0, A.CALL);
    go(t, 1, A.CALL);
    go(t, 2, A.CHECK);
    go(t, 1, A.CHECK);
    go(t, 2, A.RAISE, 200);
    // seat0 to act; seat1 (already checked, owes 200) walks away
    t.standUp('p1');
    expect(t.currentTurn).toBe(0);
    go(t, 0, A.CALL);
    expect(t.phase).toBe(HandPhase.TURN);
    expect(t.currentTurn).toBe(2);
  });

  it('the bettor leaves out of turn while two others still owe: they are not left acting against nobody forever', () => {
    const t = mk([1_000, 1_000, 1_000]);
    t.startHand();
    go(t, 0, A.CALL);
    go(t, 1, A.CALL);
    go(t, 2, A.CHECK);
    go(t, 1, A.RAISE, 300);
    t.standUp('p1');
    expect(t.handInProgress).toBe(true);
    let guard = 0;
    while (t.handInProgress && guard++ < 50) {
      const i = t.currentTurn;
      expect(t.seats[i]!.status).toBe(SeatStatus.ACTIVE);
      t.playerAction(`p${i}`, t.amountToCall(`p${i}`) > 0 ? A.CALL : A.CHECK);
    }
    expect(t.handInProgress).toBe(false);
    expect(sum(stacks(t))).toBe(3_000 - 600 - 0 + 0); // seat1 left with 600 behind
  });

  it('paced runout: leaving during every pause conserves chips and ends cleanly', () => {
    for (const leaveAt of [HandPhase.PRE_FLOP, HandPhase.FLOP, HandPhase.TURN, HandPhase.RIVER]) {
      const t = mk([500, 800, 1_200], { pacedRunout: true, rakePercent: 5 });
      t.startHand();
      go(t, 0, A.RAISE, 500);
      go(t, 1, A.RAISE, 800);
      go(t, 2, A.CALL);
      expect(t.awaitingAdvance).toBe(true);
      expect(t.getState().canRaise).toBe(false);
      expect(() => t.playerAction('p2', A.CHECK)).toThrow();
      while (t.phase !== leaveAt) t.continueRunout();
      const left = t.seats[2]!.stack;
      t.standUp('p2');
      expect(t.handInProgress).toBe(true); // two all-ins still contest
      let guard = 0;
      while (t.handInProgress && guard++ < 10) t.continueRunout();
      expect(t.handInProgress).toBe(false);
      expect(sum(stacks(t)) + left + t.lastRake).toBe(2_500);
      expect(t.pot).toBe(0);
    }
  });

  it('paced: river pause after real betting, one of two leaves → other wins, raked once', () => {
    const t = mk([1_000, 1_000], { pacedRunout: true, rakePercent: 5, rakeCap: 0 });
    t.startHand();
    go(t, 0, A.CALL);
    go(t, 1, A.CHECK);
    for (let i = 0; i < 3; i++) {
      go(t, 1, A.CHECK);
      go(t, 0, A.CHECK);
    }
    expect(t.awaitingAdvance).toBe(true);
    expect(t.phase).toBe(HandPhase.RIVER);
    t.standUp('p1');
    expect(t.handInProgress).toBe(false);
    expect(t.lastRake).toBe(10);
    expect(t.seats[0]!.stack).toBe(1_090);
  });
});

/* ================================================================== */
/*  Evaluator vs own brute force                                      */
/* ================================================================== */

describe('refuter — evaluator', () => {
  const full = createDeck();
  const lowStub = full.filter((c) => 'A2345K'.includes(c.rank));
  const twoSuit = full.filter((c) => c.suit === 's' || c.suit === 'h');
  const highStub = full.filter((c) => '9TJQKA'.includes(c.rank));

  function draw(rand: () => number, from: readonly Card[], n: number): Card[] {
    const d = [...from];
    for (let i = d.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [d[i], d[j]] = [d[j]!, d[i]!];
    }
    return d.slice(0, n);
  }

  for (const [label, hole] of [
    ['holdem', 2],
    ['PLO4', 4],
    ['PLO5', 5],
    ['PLO6', 6],
  ] as const) {
    it(`${label}: category and ordering match a brute-force evaluator (random + skewed decks)`, () => {
      const rand = mulberry32(0xbeef + hole);
      const omaha = hole > 2;
      const iters = omaha ? 2_500 : 8_000;
      for (let n = 0; n < iters; n++) {
        const src = [full, lowStub, twoSuit, highStub][n % 4]!;
        const c = draw(rand, src, 5 + 2 * hole);
        const board = c.slice(0, 5);
        const h1 = c.slice(5, 5 + hole);
        const h2 = c.slice(5 + hole);
        const e1 = omaha ? evaluateOmahaHand(h1, board) : evaluateHand(h1, board);
        const e2 = omaha ? evaluateOmahaHand(h2, board) : evaluateHand(h2, board);
        const m1 = myBest(h1, board, omaha);
        const m2 = myBest(h2, board, omaha);
        const ctx = `${JSON.stringify(board)} ${JSON.stringify(h1)} ${JSON.stringify(h2)}`;
        const name = (e: { rankName: string }): string =>
          e.rankName === 'ROYAL_FLUSH' ? 'STRAIGHT_FLUSH' : e.rankName;
        expect(name(e1), ctx).toBe(CAT[m1[0]!]);
        expect(name(e2), ctx).toBe(CAT[m2[0]!]);
        expect(Math.sign(e1.score - e2.score), ctx).toBe(Math.sign(cmp(m1, m2)));
        expect(e1.cards).toHaveLength(5);
        if (omaha) {
          const hk = new Set(h1.map((x) => x.rank + x.suit));
          expect(e1.cards.filter((x) => hk.has(x.rank + x.suit)), ctx).toHaveLength(2);
        }
      }
    });
  }

  it('Omaha traps: four-flush / four-straight / quads / full house on board need exactly two from hand', () => {
    const name = (h: string, b: string): string => evaluateOmahaHand(cd(h), cd(b)).rankName;
    expect(name('As Kd Qc Jh', '2s 5s 9s Ts 3d')).toBe('HIGH_CARD'); // one spade: no flush, no straight
    expect(name('As Ks Qc Jh', '2s 5s 9s Td 3d')).toBe('FLUSH');
    expect(name('Ah Kd 2c 2d', '5s 6h 7c 8d Js')).toBe('PAIR'); // lone 9 would not help either
    expect(name('9h Kd 2c 3d', '5s 6h 7c 8d Js')).toBe('HIGH_CARD'); // one-card straight not allowed
    expect(name('9h 4d 2c 3d', '5s 6h 7c 8d Js')).toBe('STRAIGHT');
    expect(name('Ah Kd Qc Jd', '7s 7h 7c 7d 2s')).toBe('THREE_OF_A_KIND'); // quads on board
    expect(name('Ah Ad Qc Jd', '7s 7h 7c 7d 2s')).toBe('FULL_HOUSE');
    expect(name('Ah Kd Qc Jd', '7s 7h 7c 2d 2s')).toBe('THREE_OF_A_KIND'); // board boat does not play
    expect(name('As Ad Ac Ah', 'Ks Qh 7c 2d 3s')).toBe('PAIR'); // four aces in hand = a pair
    expect(name('As Ks Qs Js', 'Ts 2h 7c 2d 3s')).toBe('PAIR'); // 4 to a royal in hand, 2 spades on board
    expect(name('Ah 2d Kc Qd', '3s 4h 5c 9d 9s')).toBe('STRAIGHT'); // wheel with A2
    // 5/6-card hands
    expect(name('As Kd Qc Jh Tc', '2s 5s 9s 8s 3d')).toBe('HIGH_CARD');
    expect(name('2c 2d 2h 9c 9d 4s', 'Ks Qh 7c 8d 3s')).toBe('PAIR');
  });

  it('hold\'em kickers: board plays, quads/trips/two pair on board, wheel vs six-high', () => {
    const ev = (h: string, b: string): number => evaluateHand(cd(h), cd(b)).score;
    expect(ev('Ah 2d', 'Ks Kh Kc Kd 3s')).toBeGreaterThan(ev('Qh Qd', 'Ks Kh Kc Kd 3s'));
    expect(ev('3h 2d', 'Ks Kh Kc Kd As')).toBe(ev('Qh Qd', 'Ks Kh Kc Kd As'));
    expect(ev('Ah 2d', 'Ks Kh Qc Qd 3s')).toBeGreaterThan(ev('Jh Jd', 'Ks Kh Qc Qd 3s'));
    expect(ev('5h 5d', 'Ks Kh Qc Qd As')).toBe(ev('Jh 2d', 'Ks Kh Qc Qd As'));
    expect(ev('Ah 2d', '7s 7h 7c Kd 3s')).toBeGreaterThan(ev('Qh Jd', '7s 7h 7c Kd 3s'));
    expect(ev('Ah Qd', '7s 7h 7c 4d 3s')).toBeGreaterThan(ev('Ac Jd', '7s 7h 7c 4d 3s'));
    expect(ev('6h 9d', '2s 3h 4c 5d Ks')).toBeGreaterThan(ev('Ah Ad', '2s 3h 4c 5d Ks'));
    expect(ev('2h 3d', 'As Ks Qs Js Ts')).toBe(ev('Ah Ad', 'As Ks Qs Js Ts'));
    expect(ev('9s 2d', 'As Ks Qs Js 3s')).toBeGreaterThan(ev('8s Ad', 'As Ks Qs Js 3s'));
    expect(ev('7h 7d', '7s Kh Kc Kd 2s')).toBeLessThan(ev('Ah 2d', '7s Kh Kc Kd As')); // KKK77 < KKKAA
    expect(() => evaluateHand(cd('Ah Ah'), cd('2s 3s 4s 5s 6s'))).toThrow();
  });
});

/* ================================================================== */
/*  Fuzz with my own invariants + oracle                              */
/* ================================================================== */

interface FuzzOpts {
  hole: number;
  paced: boolean;
  standUps: boolean;
  rake: number;
  hands: number;
}

/** Coverage counters — the last fuzz test asserts the interesting paths were really hit. */
const hit = { closedRaiseBounced: 0, showdowns: 0, sidePotHands: 0, uncalled: 0, splitPots: 0, loneActorCalls: 0, hands: 0 };

function fuzz(seed: number, o: FuzzOpts): void {
  const rand = mulberry32(seed);
  const ri = (n: number): number => Math.floor(rand() * n);
  const maxN = Math.min(6, Math.floor(44 / o.hole));
  const n = 2 + ri(maxN - 1);
  const omaha = o.hole > 2;
  const t = new PokerTable({
    smallBlind: 50,
    bigBlind: 100,
    maxSeats: n,
    holeCardsPerPlayer: o.hole,
    rakePercent: o.rake,
    rakeCap: o.rake ? 250 : 0,
    pacedRunout: o.paced,
    shuffle: seededShuffle(rand),
  });
  const BUY = [30, 60, 99, 100, 149, 250, 777, 1_001, 5_000, 20_000];
  let uid = 0;
  let total = 0;
  let gone = 0;
  let rakeSum = 0;
  let rakeBooked = true;
  let lastBlinds: BlindSpots | null = null;
  const sit = (i: number): void => {
    const b = BUY[ri(BUY.length)]! + ri(3);
    t.sitDown(`f${uid++}`, i, b);
    total += b;
  };
  for (let i = 0; i < n; i++) sit(i);
  const ctx = (): string => `seed=${seed} hand=${t.handNumber} opts=${JSON.stringify(o)}`;
  const check = (): void => {
    const onTable = sum(stacks(t)) + t.pot;
    const pendingRake = !rakeBooked && !t.handInProgress ? t.lastRake : 0;
    if (onTable + gone + rakeSum + pendingRake !== total) {
      throw new Error(`chips not conserved: table=${onTable} gone=${gone} rake=${rakeSum} total=${total} ${ctx()}`);
    }
    for (const s of t.seats) {
      if (s.stack < 0 || !Number.isInteger(s.stack)) throw new Error(`bad stack ${ctx()}`);
    }
  };
  const leave = (i: number): boolean => {
    const s = t.seats[i]!;
    if (!s.userId) return false;
    gone += t.standUp(s.userId);
    return true;
  };

  for (let h = 0; h < o.hands; h++) {
    // between hands: rebuy / replace busted, random sit-out toggles
    for (const s of t.seats) {
      if (s.userId === null) {
        if (rand() < 0.5) sit(s.index);
      } else if (s.stack === 0) {
        if (rand() < 0.5) {
          const add = BUY[ri(BUY.length)]!;
          s.stack += add;
          total += add;
          t.setSittingOut(s.userId, false);
        } else if (rand() < 0.5) leave(s.index);
      } else if (rand() < 0.12) {
        t.setSittingOut(s.userId, !s.sittingOutNextHand);
      }
    }
    const willing = t.seats.filter((s) => s.userId && s.stack > 0 && !s.sittingOutNextHand);
    const start = stacks(t);
    if (willing.length < 2) {
      const before = snap(t);
      expect(() => t.startHand(), ctx()).toThrow();
      expect(snap(t), ctx()).toBe(before);
      for (const s of t.seats) if (s.userId && s.stack > 0) t.setSittingOut(s.userId, false);
      continue;
    }
    rakeBooked = false;
    t.startHand();
    forgiveMissedBlinds(t); // the missed-blind rule (E1) has its own suite
    const dealt = t.seats.filter((s) => s.holeCards.length > 0).map((s) => s.index);
    // Dead button rule (E3): the blinds follow last hand's blinds.
    const want = deadButtonDeal(n, willing.map((s) => s.index), lastBlinds);
    expect(dealt, ctx()).toEqual(want.dealt);
    for (const i of dealt) {
      expect(t.seats[i]!.holeCards.length, ctx()).toBe(o.hole);
      expect(start[i]!, ctx()).toBeGreaterThan(0);
    }
    const b = t.dealerButtonPosition;
    expect(b, ctx()).toBe(want.button);
    const after = (from: number, pred: (i: number) => boolean): number => {
      for (let k = 1; k <= n; k++) if (pred((from + k) % n)) return (from + k) % n;
      return -1;
    };
    const isDealt = (i: number): boolean => dealt.includes(i);
    const sb = want.smallBlind;
    const bb = want.bigBlind;
    lastBlinds = { button: b, smallBlind: sb, bigBlind: bb };
    // A small blind whose player is gone is dead: nobody posts it.
    if (isDealt(sb)) expect(t.seats[sb]!.committedThisHand, ctx()).toBe(Math.min(50, start[sb]!));
    expect(t.seats[bb]!.committedThisHand, ctx()).toBe(Math.min(100, start[bb]!));
    for (const i of dealt) if (i !== sb && i !== bb) expect(t.seats[i]!.committedThisHand, ctx()).toBe(0);
    const allActive = dealt.every((i) => t.seats[i]!.status === SeatStatus.ACTIVE);
    if (allActive) expect(t.currentTurn, ctx()).toBe(dealt.length === 2 ? b : after(bb, isDealt));
    check();

    let stoodUp = false;
    // my own reopen model
    let acted = new Map<number, number>(); // seat → currentBet when it last acted
    let lastFull = 100;
    let steps = 0;
    while (t.handInProgress) {
      if (steps++ > 400) throw new Error(`hand does not terminate ${ctx()}`);
      if (o.standUps && rand() < 0.04) {
        const cands = t.seats.filter((s) => s.userId);
        if (cands.length) {
          const victim = cands[ri(cands.length)]!.index;
          const wasTurn = t.currentTurn;
          const phaseB = t.phase;
          leave(victim);
          stoodUp = true;
          check();
          if (t.phase !== phaseB) {
            acted = new Map();
            lastFull = 100;
          }
          void wasTurn;
          continue;
        }
      }
      if (t.awaitingAdvance) {
        expect(t.currentTurn, ctx()).toBe(-1);
        expect(o.paced, ctx()).toBe(true);
        const st = t.getState();
        expect(st.totalPot + (st.uncalledBet?.amount ?? 0), ctx()).toBe(st.pot);
        t.continueRunout();
        check();
        continue;
      }
      const i = t.currentTurn;
      const seat = t.seats[i];
      if (!seat || seat.status !== SeatStatus.ACTIVE || !seat.userId) {
        throw new Error(`turn on a seat that cannot act (${i}) ${ctx()}`);
      }
      const st = t.getState();
      expect(st.totalPot, ctx()).toBe(sum(st.pots.map((p) => p.amount)));
      const owed = t.currentBet - seat.committedThisStreet;
      expect(owed, ctx()).toBeGreaterThanOrEqual(0);
      const allInTo = seat.committedThisStreet + seat.stack;
      const oppCanAct = t.seats.some((s) => s.index !== i && s.status === SeatStatus.ACTIVE);
      const modelOpen = !acted.has(i) || t.currentBet - acted.get(i)! >= lastFull;
      const expectCanRaise = seat.stack > owed && oppCanAct && modelOpen;
      expect(st.canRaise, `canRaise ${ctx()} seat=${i}`).toBe(expectCanRaise);
      if (st.canRaise) {
        const hi = st.maxRaiseTo === null ? allInTo : Math.min(allInTo, st.maxRaiseTo);
        expect(st.minRaiseTo, ctx()).not.toBeNull();
        expect(st.minRaiseTo!, ctx()).toBeGreaterThan(t.currentBet);
        expect(st.minRaiseTo!, ctx()).toBeLessThanOrEqual(hi);
        expect(st.minRaiseTo!, ctx()).toBe(Math.min(t.currentBet + lastFull, allInTo));
        if (omaha) expect(st.maxRaiseTo, ctx()).toBe(t.currentBet + t.pot + owed);
      } else {
        expect(st.minRaiseTo ?? null, ctx()).toBeNull();
        if (seat.stack > owed && oppCanAct) {
          // betting closed for this seat: every raise must bounce, state intact
          const before = snap(t);
          expect(() => t.playerAction(seat.userId!, A.RAISE, allInTo), ctx()).toThrow();
          expect(() => t.playerAction(seat.userId!, A.RAISE, t.currentBet + lastFull), ctx()).toThrow();
          expect(snap(t), ctx()).toBe(before);
          hit.closedRaiseBounced++;
        }
        if (!oppCanAct && owed > 0) hit.loneActorCalls++;
      }
      const phaseBefore = t.phase;
      const betBefore = t.currentBet;
      const r = rand();
      let did: 'F' | 'C' | 'R';
      let to = 0;
      if (st.canRaise && r < 0.35) {
        const hi = st.maxRaiseTo === null ? allInTo : Math.min(allInTo, st.maxRaiseTo);
        const lo = st.minRaiseTo!;
        const pick = rand();
        to = pick < 0.3 ? lo : pick < 0.5 ? hi : lo + ri(hi - lo + 1);
        // an illegal size first: just under the minimum (unless that is all-in)
        if (lo - 1 > t.currentBet && lo - 1 < allInTo) {
          const before = snap(t);
          expect(() => t.playerAction(seat.userId!, A.RAISE, lo - 1), ctx()).toThrow();
          expect(snap(t), ctx()).toBe(before);
        }
        if (omaha && hi < allInTo) {
          const before = snap(t);
          expect(() => t.playerAction(seat.userId!, A.RAISE, hi + 1), ctx()).toThrow();
          expect(snap(t), ctx()).toBe(before);
        }
        t.playerAction(seat.userId, A.RAISE, to);
        did = 'R';
      } else if (owed > 0 && r < 0.55) {
        t.playerAction(seat.userId, A.FOLD);
        did = 'F';
      } else {
        if (owed > 0) {
          const before = snap(t);
          expect(() => t.playerAction(seat.userId!, A.CHECK), ctx()).toThrow();
          expect(snap(t), ctx()).toBe(before);
        }
        t.playerAction(seat.userId, owed > 0 ? A.CALL : A.CHECK);
        did = 'C';
      }
      check();
      // model update
      if (did === 'R') {
        const inc = to - betBefore;
        if (inc >= lastFull) {
          lastFull = inc;
          acted = new Map();
        }
      }
      acted.set(i, did === 'R' ? to : betBefore);
      if (!t.handInProgress) break;
      if (t.phase !== phaseBefore) {
        acted = new Map();
        lastFull = 100;
        if (t.currentTurn >= 0) {
          expect(t.currentTurn, `first to act postflop ${ctx()}`).toBe(
            after(b, (k) => t.seats[k]!.status === SeatStatus.ACTIVE),
          );
        }
      } else if (t.currentTurn >= 0 && !t.awaitingAdvance) {
        expect(t.currentTurn, `turn order ${ctx()}`).toBe(
          after(i, (k) => t.seats[k]!.status === SeatStatus.ACTIVE),
        );
      }
    }
    rakeSum += t.lastRake;
    rakeBooked = true;
    check();
    expect(t.pot, ctx()).toBe(0);
    expect(t.currentTurn, ctx()).toBe(-1);

    if (!stoodUp) {
      const end: EndSeat[] = dealt.map((i) => ({
        index: i,
        commit: t.seats[i]!.committedThisHand,
        live: isLive(t.seats[i]!.status),
        hole: t.seats[i]!.holeCards,
      }));
      const liveSeats = end.filter((s) => s.live);
      // everyone who can still bet is square; an all-in never has more in than a bettor
      const bettors = t.seats.filter((s) => dealt.includes(s.index) && s.status === SeatStatus.ACTIVE);
      if (liveSeats.length > 1) {
        expect(t.communityCards.length, ctx()).toBe(5);
        const maxAllIn = Math.max(
          0,
          ...t.seats.filter((s) => s.status === SeatStatus.ALL_IN).map((s) => s.committedThisHand),
        );
        for (const s of bettors) expect(s.committedThisHand, ctx()).toBeGreaterThanOrEqual(maxAllIn);
        if (bettors.length > 1) {
          expect(new Set(bettors.map((s) => s.committedThisHand)).size, ctx()).toBe(1);
        }
      }
      // effective-stack bounds
      for (const i of dealt) {
        const others = dealt.filter((j) => j !== i).map((j) => Math.min(start[i]!, start[j]!));
        const delta = t.seats[i]!.stack - start[i]!;
        expect(-delta, `loss bound ${ctx()} seat=${i}`).toBeLessThanOrEqual(Math.max(...others));
        expect(delta, `win bound ${ctx()} seat=${i}`).toBeLessThanOrEqual(sum(others));
      }
      const { paid, uncalled } = oracle(end, t.communityCards, b, n, omaha);
      hit.hands++;
      if (liveSeats.length > 1) hit.showdowns++;
      if (uncalled > 0) hit.uncalled++;
      if ((t.lastSettlement?.awards.length ?? 0) > 1) hit.sidePotHands++;
      if (t.lastSettlement?.awards.some((a) => a.winnerSeatIndexes.length > 1)) hit.splitPots++;
      const potAfter = sum(end.map((s) => s.commit)) - uncalled;
      if (o.rake === 0) {
        for (const i of dealt) {
          expect(t.seats[i]!.stack, `oracle stack ${ctx()} seat=${i}`).toBe(
            start[i]! - t.seats[i]!.committedThisHand + (paid.get(i) ?? 0),
          );
        }
      } else {
        const expRake =
          t.communityCards.length < 3 ? 0 : Math.min(Math.floor((potAfter * o.rake * 100) / 10_000), 250);
        expect(t.lastRake, `rake ${ctx()}`).toBe(expRake);
        for (const i of dealt) {
          const gross = start[i]! - t.seats[i]!.committedThisHand + (paid.get(i) ?? 0);
          expect(t.seats[i]!.stack, ctx()).toBeLessThanOrEqual(gross);
          expect(t.seats[i]!.stack, ctx()).toBeGreaterThanOrEqual(gross - expRake);
        }
      }
    }
  }
}

describe('refuter — fuzz (own invariants and own settlement oracle)', () => {
  it('NLH, no rake: exact stacks vs oracle', () => {
    for (let seed = 1; seed <= 250; seed++) fuzz(seed, { hole: 2, paced: false, standUps: false, rake: 0, hands: 25 });
  });
  it('NLH, 5% rake capped: rake amount, bounds, conservation', () => {
    for (let seed = 1; seed <= 150; seed++) fuzz(1_000 + seed, { hole: 2, paced: false, standUps: false, rake: 5, hands: 25 });
  });
  it('NLH paced runout: same', () => {
    for (let seed = 1; seed <= 150; seed++) fuzz(2_000 + seed, { hole: 2, paced: true, standUps: false, rake: 0, hands: 25 });
  });
  it('PLO4 / PLO5 / PLO6: limits and oracle', () => {
    for (let seed = 1; seed <= 60; seed++) {
      fuzz(3_000 + seed, { hole: 4, paced: false, standUps: false, rake: 0, hands: 15 });
      fuzz(4_000 + seed, { hole: 5, paced: seed % 2 === 0, standUps: false, rake: 0, hands: 10 });
      fuzz(5_000 + seed, { hole: 6, paced: false, standUps: false, rake: 2.5, hands: 10 });
    }
  });
  it('stand-ups at random moments (instant and paced): chips conserved, turn always valid, hands end', () => {
    for (let seed = 1; seed <= 200; seed++) {
      fuzz(6_000 + seed, { hole: 2, paced: seed % 2 === 0, standUps: true, rake: seed % 3 === 0 ? 5 : 0, hands: 25 });
      if (seed % 4 === 0) fuzz(7_000 + seed, { hole: 4, paced: true, standUps: true, rake: 5, hands: 12 });
    }
  });
  it('the fuzz really reached the interesting paths', () => {
    expect(hit.hands).toBeGreaterThan(5_000);
    expect(hit.showdowns).toBeGreaterThan(1_000);
    expect(hit.sidePotHands).toBeGreaterThan(200);
    expect(hit.uncalled).toBeGreaterThan(500);
    expect(hit.splitPots).toBeGreaterThan(20);
    expect(hit.closedRaiseBounced).toBeGreaterThan(50);
    expect(hit.loneActorCalls).toBeGreaterThan(200);
  });
});
