/**
 * Explicit rules cases for the poker engine — betting order, blinds, short
 * all-ins, side pots, odd cents, pot-limit maths, stand-ups. Every hand that
 * needs specific cards uses a rigged deck (`PokerTableConfig.shuffle`).
 */
import { describe, expect, it } from 'vitest';

import {
  awardPots,
  type Card,
  HandPhase,
  PokerActionError,
  PokerTable,
  SeatStatus,
} from '../../src/poker';
import { awardable } from '../helpers/cards';
import { A, act, chipsOnTable, riggedDeck, stacksOf, tableWith } from './engineTestKit';

/** Everything observable about a table — an illegal action must not change it. */
function fingerprint(t: PokerTable): string {
  return JSON.stringify({
    state: t.getState(),
    turnSeq: t.turnSeq,
    log: t.handLog?.actions.length ?? null,
    departed: t.departedContributions,
  });
}

function expectRejected(t: PokerTable, fn: () => void, message?: RegExp): void {
  const before = fingerprint(t);
  if (message) expect(fn).toThrow(message);
  else expect(fn).toThrow();
  expect(fingerprint(t)).toBe(before);
}

const committed = (t: PokerTable): number[] => t.seats.map((s) => s.committedThisStreet);

/* -------------------------------------------------------------------------- */
/*  Short all-in: does not reopen the betting                                 */
/* -------------------------------------------------------------------------- */

describe('short all-in raise (less than a full raise)', () => {
  /** UTG opens to 300, button shoves 400 total (a +100 short raise), SB folds. */
  function shortAllInSpot(): PokerTable {
    const t = tableWith([400, 10_000, 10_000, 10_000]);
    t.startHand();
    expect(t.currentTurn).toBe(3);
    act(t, A.RAISE, 300); // full raise: step is now 200
    act(t, A.RAISE, 400); // button all-in, only +100
    expect(t.seats[0]!.status).toBe(SeatStatus.ALL_IN);
    act(t, A.FOLD); // SB
    expect(t.currentTurn).toBe(2);
    return t;
  }

  it('a player who already acted may only call or fold', () => {
    const t = shortAllInSpot();
    act(t, A.CALL); // BB calls 400
    expect(t.currentTurn).toBe(3);
    expect(t.amountToCall('u3')).toBe(100);

    const s = t.getState();
    expect(s.canRaise).toBe(false);
    expect(s.minRaiseTo).toBeNull();
    expectRejected(t, () => t.playerAction('u3', A.RAISE, 1_000), /cannot raise/i);
    expectRejected(t, () => t.playerAction('u3', A.RAISE, 10_000), /cannot raise/i);

    act(t, A.CALL);
    expect(t.phase).toBe(HandPhase.FLOP);
    expect(t.pot).toBe(50 + 400 * 3);
  });

  it('a player who has NOT acted yet may still raise; min raise-to = bet + last FULL raise', () => {
    const t = shortAllInSpot();
    const s = t.getState();
    expect(s.canRaise).toBe(true); // the big blind has not acted
    expect(s.currentBet).toBe(400);
    expect(s.minRaiseStep).toBe(200); // the short all-in did not change it
    expect(s.minRaiseTo).toBe(600);
    expect(t.minRaiseTo()).toBe(600);
    expectRejected(t, () => t.playerAction('u2', A.RAISE, 599), /minimum raise/);
    act(t, A.RAISE, 600);
    // That was a full raise, so UTG is reopened.
    expect(t.currentTurn).toBe(3);
    expect(t.getState().canRaise).toBe(true);
    expect(t.getState().minRaiseTo).toBe(800);
    act(t, A.RAISE, 800);
    expect(t.currentBet).toBe(800);
  });

  /** Flop, pot 400. SB bets 200; BB shoves 300; seat 3 shoves 400 or folds. */
  function flopShorts(seat3: 'shove' | 'fold'): PokerTable {
    const t = tableWith([10_000, 10_000, 400, 500]);
    t.startHand();
    act(t, A.CALL); // seat 3
    act(t, A.CALL); // button
    act(t, A.CALL); // SB completes
    act(t, A.CHECK); // BB
    expect(t.phase).toBe(HandPhase.FLOP);
    expect(t.currentTurn).toBe(1);
    act(t, A.RAISE, 200); // SB bets 200 — step 200
    act(t, A.RAISE, 300); // BB all-in 300: +100, short
    expect(t.seats[2]!.status).toBe(SeatStatus.ALL_IN);
    if (seat3 === 'shove') {
      act(t, A.RAISE, 400); // seat 3 all-in 400: +100, short again
      expect(t.seats[3]!.status).toBe(SeatStatus.ALL_IN);
    } else {
      act(t, A.FOLD);
    }
    act(t, A.CALL); // button calls
    expect(t.currentTurn).toBe(1);
    return t;
  }

  it('one short all-in on the flop: the original bettor cannot re-raise', () => {
    const t = flopShorts('fold');
    expect(t.amountToCall('u1')).toBe(100);
    expect(t.getState().canRaise).toBe(false);
    expectRejected(t, () => t.playerAction('u1', A.RAISE, 1_000), /cannot raise/i);
    act(t, A.CALL);
    expect(t.phase).toBe(HandPhase.TURN);
  });

  it('two short all-ins that together make a full raise DO reopen the betting', () => {
    const t = flopShorts('shove');
    expect(t.amountToCall('u1')).toBe(200); // 200 → 400: a full raise in total
    const s = t.getState();
    expect(s.canRaise).toBe(true);
    expect(s.minRaiseTo).toBe(600);
    expectRejected(t, () => t.playerAction('u1', A.RAISE, 599), /minimum raise/);
    act(t, A.RAISE, 600);
    expect(t.currentTurn).toBe(0);
    expect(t.getState().canRaise).toBe(true); // a full raise reopens the caller
  });
});

/* -------------------------------------------------------------------------- */
/*  Min raise vs the stack                                                    */
/* -------------------------------------------------------------------------- */

describe('minRaiseTo / maxRaiseTo coherence', () => {
  it('stack smaller than the min raise: minRaiseTo is the all-in, and it is a short raise', () => {
    const t = tableWith([10_000, 10_000, 450]);
    t.startHand();
    act(t, A.RAISE, 300);
    act(t, A.FOLD);
    expect(t.currentTurn).toBe(2); // BB: 100 posted, 350 behind — all-in is to 450
    const s = t.getState();
    expect(t.minRaiseTo()).toBe(500); // the table-level full minimum
    expect(s.canRaise).toBe(true);
    expect(s.minRaiseTo).toBe(450);
    expectRejected(t, () => t.playerAction('u2', A.RAISE, 449), /minimum raise/);
    act(t, A.RAISE, 450);
    expect(t.seats[2]!.status).toBe(SeatStatus.ALL_IN);
    // Short: the opener only gets to call or fold.
    expect(t.currentTurn).toBe(0);
    expect(t.getState().canRaise).toBe(false);
    expect(t.getState().minRaiseTo).toBeNull();
  });

  it('stack that cannot even cover the call: no raise at all', () => {
    const t = tableWith([10_000, 10_000, 250]);
    t.startHand();
    act(t, A.RAISE, 300);
    act(t, A.FOLD);
    const s = t.getState();
    expect(s.canRaise).toBe(false);
    expect(s.minRaiseTo).toBeNull();
    expectRejected(t, () => t.playerAction('u2', A.RAISE, 250), /greater than the current bet/);
    act(t, A.CALL); // all-in for 250; the opener's extra 50 comes back
    expect(t.handInProgress).toBe(false);
    expect(t.lastSettlement?.uncalledReturned).toEqual({ seatIndex: 0, amount: 50 });
    expect(chipsOnTable(t)).toBe(20_250);
  });

  it('pot-limit: min ≤ max, an all-in above the cap is refused, a short all-in below it is fine', () => {
    const t = tableWith([150, 100_000, 100_000], { holeCardsPerPlayer: 4 });
    t.startHand();
    let s = t.getState();
    expect(s.maxRaiseTo).toBe(350);
    expect(s.minRaiseTo).toBe(150); // all-in, below the full min raise of 200
    expect(s.canRaise).toBe(true);
    act(t, A.RAISE, 150);
    expect(t.seats[0]!.status).toBe(SeatStatus.ALL_IN);
    s = t.getState();
    expect(s.currentBet).toBe(150);
    expect(s.minRaiseTo).toBe(250); // 150 + the last full raise (the big blind)
    expect(s.maxRaiseTo).toBe(150 + 300 + 100); // bet + pot + SB's call
    expectRejected(
      t,
      () => t.playerAction('u1', A.RAISE, 100_000),
      /pot-limit/,
    );
  });
});

/* -------------------------------------------------------------------------- */
/*  Heads-up                                                                  */
/* -------------------------------------------------------------------------- */

describe('heads-up', () => {
  it('button posts the small blind, acts first preflop and last postflop; button alternates', () => {
    const t = tableWith([10_000, 10_000]);
    t.startHand();
    expect(t.dealerButtonPosition).toBe(0);
    expect(committed(t)).toEqual([50, 100]);
    expect(t.currentTurn).toBe(0);
    act(t, A.CALL);
    expect(t.phase).toBe(HandPhase.PRE_FLOP); // the big blind has the option
    expect(t.currentTurn).toBe(1);
    expect(t.getState().canRaise).toBe(true);
    act(t, A.CHECK);
    expect(t.phase).toBe(HandPhase.FLOP);
    expect(t.currentTurn).toBe(1); // big blind first postflop
    act(t, A.CHECK);
    expect(t.currentTurn).toBe(0);
    act(t, A.CHECK);
    expect(t.phase).toBe(HandPhase.TURN);
    expect(t.currentTurn).toBe(1);
    act(t, A.RAISE, 500);
    act(t, A.FOLD);
    expect(t.handInProgress).toBe(false);
    expect(t.lastSettlement?.uncalledReturned).toEqual({ seatIndex: 1, amount: 500 });
    expect(stacksOf(t)).toEqual([9_900, 10_100]);

    t.startHand();
    expect(t.dealerButtonPosition).toBe(1);
    expect(committed(t)).toEqual([100, 50]);
    expect(t.currentTurn).toBe(1);
  });

  it('big blind all-in for exactly the blind: the small blind still gets to call or fold', () => {
    const t = tableWith([10_000, 100]);
    t.startHand();
    expect(t.handInProgress).toBe(true);
    expect(t.seats[1]!.status).toBe(SeatStatus.ALL_IN);
    expect(t.currentTurn).toBe(0);
    expect(t.amountToCall('u0')).toBe(50);
    expect(t.getState().canRaise).toBe(false); // nobody left to raise against
    expect(t.getState().minRaiseTo).toBeNull();
    act(t, A.FOLD);
    expect(t.handInProgress).toBe(false);
    expect(stacksOf(t)).toEqual([9_950, 150]);
  });

  it('…and calling runs the board out for the full blind', () => {
    const t = tableWith([10_000, 100]);
    t.startHand();
    act(t, A.CALL);
    expect(t.handInProgress).toBe(false);
    expect(t.communityCards).toHaveLength(5);
    expect(t.lastSettlement?.potTotal).toBe(200);
    expect(t.lastSettlement?.uncalledReturned).toBeNull();
    expect(chipsOnTable(t)).toBe(10_100);
  });

  it('big blind all-in for LESS than the blind: the small blind owes only the difference', () => {
    const t = tableWith([10_000, 60]);
    t.startHand();
    expect(t.currentTurn).toBe(0);
    expect(t.currentBet).toBe(60);
    expect(t.amountToCall('u0')).toBe(10);
    act(t, A.CALL);
    expect(t.handInProgress).toBe(false);
    expect(t.lastSettlement?.potTotal).toBe(120);
    expect(t.lastSettlement?.uncalledReturned).toBeNull();
    expect(chipsOnTable(t)).toBe(10_060);
  });

  it('big blind all-in for less than the SMALL blind: nothing to decide, the extra comes back', () => {
    const t = tableWith([10_000, 30]);
    t.startHand();
    expect(t.handInProgress).toBe(false);
    expect(t.communityCards).toHaveLength(5);
    expect(t.lastSettlement?.potTotal).toBe(60);
    expect(t.lastSettlement?.uncalledReturned).toEqual({ seatIndex: 0, amount: 20 });
    expect(chipsOnTable(t)).toBe(10_030);
  });

  it('small blind all-in for less: straight to showdown, the big blind gets the unmatched part back', () => {
    const t = tableWith([30, 10_000]);
    t.startHand();
    expect(t.handInProgress).toBe(false);
    expect(t.lastSettlement?.potTotal).toBe(60);
    expect(t.lastSettlement?.uncalledReturned).toEqual({ seatIndex: 1, amount: 70 });
    expect(chipsOnTable(t)).toBe(10_030);
  });

  it('both players all-in from the blinds', () => {
    const t = tableWith([30, 60]);
    t.startHand();
    expect(t.handInProgress).toBe(false);
    expect(t.communityCards).toHaveLength(5);
    expect(t.lastSettlement?.potTotal).toBe(60);
    expect(t.lastSettlement?.uncalledReturned).toEqual({ seatIndex: 1, amount: 30 });
    expect(chipsOnTable(t)).toBe(90);
  });

  it('paced mode: a blind all-in still leaves the small blind on the clock (not parked)', () => {
    const t = tableWith([10_000, 100], { pacedRunout: true });
    t.startHand();
    expect(t.awaitingAdvance).toBe(false);
    expect(t.currentTurn).toBe(0);
    act(t, A.CALL);
    expect(t.awaitingAdvance).toBe(true);
    expect(t.currentTurn).toBe(-1);
    for (let i = 0; i < 6 && t.handInProgress; i++) t.continueRunout();
    expect(t.handInProgress).toBe(false);
    expect(chipsOnTable(t)).toBe(10_100);
  });
});

/* -------------------------------------------------------------------------- */
/*  Blinds all-in, multiway                                                   */
/* -------------------------------------------------------------------------- */

describe('blinds all-in (3-handed)', () => {
  it('both blinds all-in: the button must still decide (call the biggest all-in, or fold)', () => {
    const t = tableWith([10_000, 30, 80]);
    t.startHand();
    expect(t.handInProgress).toBe(true);
    expect(t.currentTurn).toBe(0);
    expect(t.amountToCall('u0')).toBe(80);
    expect(t.getState().canRaise).toBe(false);
    act(t, A.CALL);
    expect(t.handInProgress).toBe(false);
    const s = t.lastSettlement!;
    expect(s.awards.map((a) => [a.amount, a.eligibleSeatIndexes])).toEqual([
      [90, [0, 1, 2]],
      [100, [0, 2]],
    ]);
    expect(s.uncalledReturned).toBeNull();
    expect(chipsOnTable(t)).toBe(10_110);
  });

  it('…and folding gives the pot to the blinds without the button paying anything', () => {
    const t = tableWith([10_000, 30, 80]);
    t.startHand();
    act(t, A.FOLD);
    expect(t.handInProgress).toBe(false);
    expect(t.seats[0]!.stack).toBe(10_000);
    expect(t.lastSettlement?.uncalledReturned).toEqual({ seatIndex: 2, amount: 50 });
    expect(chipsOnTable(t)).toBe(10_110);
  });

  it('big blind all-in for less: the bet to call is still the full blind; main + side pot', () => {
    const t = tableWith([10_000, 10_000, 60]);
    t.startHand();
    expect(t.currentBet).toBe(100);
    expect(t.currentTurn).toBe(0);
    act(t, A.CALL);
    act(t, A.CALL); // SB completes to 100
    expect(t.phase).toBe(HandPhase.FLOP);
    const s = t.getState();
    expect(s.pots.map((p) => [p.amount, p.eligibleSeatIndexes])).toEqual([
      [180, [0, 1, 2]],
      [80, [0, 1]],
    ]);
    expect(s.currentTurn).toBe(1);
  });

  it('small blind all-in for less: big blind keeps the option', () => {
    const t = tableWith([10_000, 30, 10_000]);
    t.startHand();
    expect(t.seats[1]!.status).toBe(SeatStatus.ALL_IN);
    expect(t.currentTurn).toBe(0);
    act(t, A.CALL);
    expect(t.currentTurn).toBe(2);
    expect(t.getState().canRaise).toBe(true);
    act(t, A.CHECK);
    expect(t.phase).toBe(HandPhase.FLOP);
    expect(t.getState().pots.map((p) => [p.amount, p.eligibleSeatIndexes])).toEqual([
      [90, [0, 1, 2]],
      [140, [0, 2]],
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/*  Side pots / odd cents                                                     */
/* -------------------------------------------------------------------------- */

describe('side pots and odd cents (rigged decks)', () => {
  it('four-way all-in with three all-in levels: main + 2 side pots, each to its best eligible hand', () => {
    const t = tableWith([2_500, 6_000, 9_000, 1_000], {
      shuffle: riggedDeck(
        [1, 2, 3, 0],
        { 3: 'As Ad', 0: 'Ks Kd', 1: 'Qs Qd', 2: 'Js Jd' },
        '2c 7h 9d 3s 4c',
      ),
    });
    t.startHand();
    act(t, A.RAISE, 1_000); // seat 3 all-in
    act(t, A.RAISE, 2_500); // button all-in
    act(t, A.RAISE, 6_000); // SB all-in
    act(t, A.CALL); // BB covers
    expect(t.handInProgress).toBe(false);
    expect(t.lastShowdown!.awards.map((a) => [a.amount, a.eligibleSeatIndexes, a.winnerSeatIndexes])).toEqual([
      [4_000, [0, 1, 2, 3], [3]],
      [4_500, [0, 1, 2], [0]],
      [7_000, [1, 2], [1]],
    ]);
    expect(stacksOf(t)).toEqual([4_500, 7_000, 3_000, 4_000]);
    expect(t.getState().pots.map((p) => p.winners?.map((w) => [w.seatIndex, w.amount]))).toEqual([
      [[3, 4_000]],
      [[0, 4_500]],
      [[1, 7_000]],
    ]);
  });

  it('three different stacks 3-handed: main + side pot; the big stack can only call the last all-in', () => {
    const t = tableWith([1_000, 2_500, 6_000], {
      shuffle: riggedDeck([1, 2, 0], { 0: 'As Ad', 1: 'Ks Kd', 2: 'Qs Qd' }, '2c 7h 9d 3s 4c'),
    });
    t.startHand();
    act(t, A.RAISE, 1_000);
    act(t, A.RAISE, 2_500);
    // Both opponents are all-in: there is nobody to raise against.
    expect(t.getState().canRaise).toBe(false);
    act(t, A.CALL);
    expect(t.handInProgress).toBe(false);
    expect(t.lastSettlement!.uncalledReturned).toBeNull();
    expect(t.lastShowdown!.awards.map((a) => [a.amount, a.winnerSeatIndexes])).toEqual([
      [3_000, [0]],
      [3_000, [1]],
    ]);
    expect(stacksOf(t)).toEqual([3_000, 3_000, 3_500]);
  });

  it('…and an over-shove sent anyway (older clients) is tolerated: the unmatched part comes back', () => {
    const t = tableWith([1_000, 2_500, 6_000], {
      shuffle: riggedDeck([1, 2, 0], { 0: 'As Ad', 1: 'Ks Kd', 2: 'Qs Qd' }, '2c 7h 9d 3s 4c'),
    });
    t.startHand();
    act(t, A.RAISE, 1_000);
    act(t, A.RAISE, 2_500);
    act(t, A.RAISE, 6_000);
    expect(t.handInProgress).toBe(false);
    expect(t.lastSettlement!.uncalledReturned).toEqual({ seatIndex: 2, amount: 3_500 });
    expect(stacksOf(t)).toEqual([3_000, 3_000, 3_500]);
  });

  it('split pot with an odd cent: it goes to the first winner clockwise from the button', () => {
    const board = 'As Kd Qh Jc Ts'; // the board plays for everyone
    let next: (deck: Card[]) => Card[] = riggedDeck(
      [1, 2, 0],
      { 0: '2c 3d', 1: '7c 8d', 2: '4h 5s' },
      board,
    );
    const t = tableWith([1_000, 1_000, 1_000], {
      smallBlind: 5,
      bigBlind: 10,
      shuffle: (deck) => next(deck),
    });

    // Hand 1 — button seat 0. Seats 0 and 2 chop 55: seat 2 is first left of the button.
    t.startHand();
    act(t, A.RAISE, 25);
    act(t, A.FOLD);
    act(t, A.CALL);
    for (let i = 0; i < 6; i++) act(t, A.CHECK);
    expect(t.handInProgress).toBe(false);
    expect(t.lastShowdown!.awards[0]!.perWinner.map((w) => [w.seatIndex, w.gross])).toEqual([
      [2, 28],
      [0, 27],
    ]);
    expect(stacksOf(t)).toEqual([1_002, 995, 1_003]);

    // Hand 2 — button seat 1. Seats 0 and 1 chop 55: now seat 0 is first (seat 2 folded).
    next = riggedDeck([2, 0, 1], { 0: '2c 3d', 1: '7c 8d', 2: '4h 5s' }, board);
    t.startHand();
    expect(t.dealerButtonPosition).toBe(1);
    expect(t.currentTurn).toBe(1);
    act(t, A.RAISE, 25);
    act(t, A.FOLD); // SB (seat 2)
    act(t, A.CALL); // BB (seat 0)
    for (let i = 0; i < 6; i++) act(t, A.CHECK);
    expect(t.lastShowdown!.awards[0]!.perWinner.map((w) => [w.seatIndex, w.gross])).toEqual([
      [0, 28],
      [1, 27],
    ]);
    expect(stacksOf(t)).toEqual([1_005, 997, 998]);
  });

  it('three-way chop with two odd cents: one each, clockwise from the button, whatever the seat numbers', () => {
    const seats = [
      { stack: 0, committed: 26, hole: 'As Kd' },
      { stack: 0, committed: 26, hole: 'Ah Kc' },
      { stack: 0, committed: 26, hole: 'Qd Tc' },
      { stack: 0, committed: 26, hole: 'Ad Ks' },
    ];
    for (const [button, expected] of [
      [1, [[3, 35], [0, 35], [1, 34]]],
      [3, [[0, 35], [1, 35], [3, 34]]],
      [0, [[1, 35], [3, 35], [0, 34]]],
      [2, [[3, 35], [0, 35], [1, 34]]],
    ] as const) {
      const t = awardable(seats, '2c 7d 9h Js 3c', { rakePercent: 0, button });
      const r = awardPots(t);
      expect(r.awards[0]!.perWinner.map((w) => [w.seatIndex, w.gross])).toEqual(expected);
    }
  });

  it('board plays: everyone still in ties, kicker in hand is irrelevant', () => {
    const t = awardable(
      [
        { stack: 0, committed: 100, hole: '2c 3d' },
        { stack: 0, committed: 100, hole: 'Kc Kh' },
        { stack: 0, committed: 100, hole: '9c 9d', folded: true },
      ],
      'As Ks Qs Js Ts',
      { rakePercent: 0, button: 0 },
    );
    const r = awardPots(t);
    expect(r.awards[0]!.winnerSeatIndexes).toEqual([1, 0]);
    expect(r.awards[0]!.perWinner.map((w) => w.gross)).toEqual([150, 150]);
  });
});

/* -------------------------------------------------------------------------- */
/*  Button movement                                                           */
/* -------------------------------------------------------------------------- */

describe('button and blinds with sit-outs and empty seats', () => {
  it('skips empty and sitting-out seats; blinds follow the players actually dealt in', () => {
    const t = new PokerTable({ smallBlind: 50, bigBlind: 100, maxSeats: 6, rakePercent: 0 });
    t.sitDown('a', 0, 10_000);
    t.sitDown('c', 2, 10_000);
    t.sitDown('f', 5, 10_000);
    const foldAround = (): void => {
      while (t.handInProgress) act(t, A.FOLD);
    };

    t.startHand();
    expect(t.dealerButtonPosition).toBe(0);
    expect(committed(t)).toEqual([0, 0, 50, 0, 0, 100]);
    expect(t.currentTurn).toBe(0);
    foldAround();

    t.startHand();
    expect(t.dealerButtonPosition).toBe(2);
    expect(committed(t)).toEqual([100, 0, 0, 0, 0, 50]);
    expect(t.currentTurn).toBe(2);
    foldAround();

    t.setSittingOut('f', true);
    t.startHand(); // heads-up now: seat 5 is skipped for the button
    expect(t.dealerButtonPosition).toBe(0);
    expect(t.seats[5]!.status).toBe(SeatStatus.SITTING_OUT);
    expect(t.seats[5]!.holeCards).toHaveLength(0);
    expect(committed(t)).toEqual([50, 0, 100, 0, 0, 0]);
    expect(t.currentTurn).toBe(0);
    // Someone sitting down mid-hand waits for the next one.
    t.sitDown('d', 3, 10_000);
    expect(t.seats[3]!.status).toBe(SeatStatus.SITTING_OUT);
    foldAround();

    // The big blind moves on one player (to the newcomer on seat 3); the last
    // big blind (seat 2) is the small blind, the last small blind the button.
    t.setSittingOut('f', false);
    t.startHand();
    expect(t.dealerButtonPosition).toBe(0);
    expect(committed(t)).toEqual([0, 0, 50, 100, 0, 0]);
    expect(t.currentTurn).toBe(5);
    foldAround();

    // Seat 3 (the big blind) leaves: dead button rule (E3) — the button moves
    // to seat 2, the small blind stays on the empty seat 3 and nobody posts it.
    t.standUp('d');
    t.startHand();
    expect(t.dealerButtonPosition).toBe(2);
    expect(committed(t)).toEqual([0, 0, 0, 0, 0, 100]);
    expect(t.currentTurn).toBe(0);
  });

  it('refuses to start when fewer than two players would be dealt in — and changes nothing', () => {
    const t = tableWith([10_000, 10_000, 10_000]);
    t.setSittingOut('u1', true);
    t.setSittingOut('u2', true);
    expectRejected(t, () => t.startHand(), /at least 2/);
    expect(t.handInProgress).toBe(false);
    expect(t.handNumber).toBe(0);
    expect(t.seats.every((s) => s.holeCards.length === 0)).toBe(true);

    t.setSittingOut('u1', false);
    t.startHand();
    expect(t.handInProgress).toBe(true);
    expect(committed(t)).toEqual([50, 100, 0]);
  });
});

/* -------------------------------------------------------------------------- */
/*  Standing up mid-hand                                                      */
/* -------------------------------------------------------------------------- */

describe('standing up mid-hand', () => {
  it('both blinds leave before anyone acts: the last player wins the blinds at once', () => {
    const t = tableWith([10_000, 10_000, 10_000]);
    t.startHand();
    t.standUp('u1');
    expect(t.handInProgress).toBe(true);
    expect(t.currentTurn).toBe(0);
    t.standUp('u2');
    expect(t.handInProgress).toBe(false);
    expect(t.pot).toBe(0);
    expect(t.lastRake).toBe(0);
    expect(t.seats[0]!.stack).toBe(10_150); // nobody's chips vanish
    expect(t.lastHandResult).toEqual({ uncontested: true, potAwarded: 150, winnerSeatIndexes: [0] });
  });

  it('a player leaving out of turn folds without moving the action', () => {
    const t = tableWith([10_000, 10_000, 10_000, 10_000]);
    t.startHand();
    const seq = t.turnSeq;
    expect(t.currentTurn).toBe(3);
    t.standUp('u1'); // the small blind walks away
    expect(t.currentTurn).toBe(3);
    expect(t.turnSeq).toBe(seq);
    expect(t.pot).toBe(150); // the posted blind stays in as dead money
    act(t, A.CALL);
    expect(t.currentTurn).toBe(0);
  });

  it('the player on the clock leaving passes the action on', () => {
    const t = tableWith([10_000, 10_000, 10_000, 10_000]);
    t.startHand();
    t.standUp('u3');
    expect(t.currentTurn).toBe(0);
    expect(t.handInProgress).toBe(true);
  });

  it('the all-in opponent leaves while the last player is deciding: hand ends, no chips lost', () => {
    const t = tableWith([10_000, 100]);
    t.startHand();
    expect(t.currentTurn).toBe(0);
    t.standUp('u1'); // the all-in big blind leaves (forfeits — see report)
    expect(t.handInProgress).toBe(false);
    expect(t.seats[0]!.stack).toBe(10_100);
    expect(t.pot).toBe(0);
  });

  it('paced runout: an all-in player who leaves forfeits; the hand ends immediately for the other', () => {
    const t = tableWith([1_000, 1_000], { pacedRunout: true });
    t.startHand();
    act(t, A.RAISE, 1_000);
    act(t, A.CALL);
    expect(t.awaitingAdvance).toBe(true);
    t.standUp('u0');
    expect(t.handInProgress).toBe(false);
    expect(t.awaitingAdvance).toBe(false);
    expect(t.seats[1]!.stack).toBe(2_000);
    t.continueRunout(); // the controller's pending timer is a harmless no-op
    expect(t.seats[1]!.stack).toBe(2_000);
  });

  it('three all-in, one leaves during the runout: the other two still go to showdown for everything', () => {
    const t = tableWith([1_000, 1_000, 1_000], { pacedRunout: true });
    t.startHand();
    act(t, A.RAISE, 1_000);
    act(t, A.CALL);
    act(t, A.CALL);
    expect(t.awaitingAdvance).toBe(true);
    t.standUp('u0');
    expect(t.handInProgress).toBe(true);
    for (let i = 0; i < 6 && t.handInProgress; i++) t.continueRunout();
    expect(t.handInProgress).toBe(false);
    expect(t.seats[1]!.stack + t.seats[2]!.stack).toBe(3_000);
  });
});

describe('standing up with chips in the pot nobody could have matched', () => {
  it('returns the stack the player leaves with; 0 for a stranger; the plain stack between hands', () => {
    const t = tableWith([10_000, 7_777]);
    expect(t.standUp('nobody')).toBe(0);
    expect(t.standUp('u1')).toBe(7_777);
  });

  it('over-shove into a short stack, then leave: only what the short stack covers stays in', () => {
    const t = tableWith([10_000, 200]);
    t.startHand();
    act(t, A.RAISE, 10_000);
    expect(t.standUp('u0')).toBe(9_800);
    expect(t.handInProgress).toBe(false);
    expect(t.pot).toBe(0);
    expect(t.seats[1]!.stack).toBe(400); // own 200 + the 200 that was really at risk
  });

  it('same for a bet that was not all-in: the chips behind plus the unmatchable part leave together', () => {
    const t = tableWith([10_000, 200]);
    t.startHand();
    act(t, A.RAISE, 5_000);
    expect(t.standUp('u0')).toBe(5_000 + 4_800);
    expect(t.seats[1]!.stack).toBe(400);
  });

  it('with players still to act, the bet to call drops to what the deepest of them covers', () => {
    const t = tableWith([10_000, 300, 250]);
    t.startHand();
    act(t, A.RAISE, 5_000);
    expect(t.standUp('u0')).toBe(5_000 + 4_700); // the deepest opponent has 300 in total
    expect(t.handInProgress).toBe(true);
    expect(t.pot).toBe(50 + 100 + 300);
    expect(t.currentBet).toBe(300);
    expect(t.currentTurn).toBe(1);
    expect(t.amountToCall('u1')).toBe(250);
    expect(t.getState().totalPot).toBe(450);
    act(t, A.CALL); // all-in 300
    act(t, A.CALL); // all-in 250
    expect(t.handInProgress).toBe(false);
    expect(t.seats[1]!.stack + t.seats[2]!.stack).toBe(300 + 250 + 300);
  });

  it('nothing comes back when an opponent could have called it all', () => {
    const t = tableWith([10_000, 10_000, 10_000]);
    t.startHand();
    act(t, A.RAISE, 5_000);
    expect(t.standUp('u0')).toBe(5_000);
    expect(t.pot).toBe(5_150);
    expect(t.currentBet).toBe(5_000);
  });

  it('during a paced runout: the leaver keeps the part no all-in opponent covered', () => {
    const t = tableWith([200, 10_000, 300], { pacedRunout: true });
    t.startHand();
    act(t, A.CALL);
    act(t, A.CALL);
    act(t, A.CHECK);
    act(t, A.RAISE, 5_000); // SB bets the flop
    act(t, A.CALL); // BB all-in for 200 more
    act(t, A.CALL); // button all-in for 100 more
    expect(t.awaitingAdvance).toBe(true);
    expect(t.standUp('u1')).toBe(4_900 + 4_800);
    while (t.handInProgress) t.continueRunout();
    expect(t.seats[0]!.stack + t.seats[2]!.stack).toBe(800);
  });
});

describe('table configuration', () => {
  it('only 2, 4, 5 or 6 hole cards are games — 3 (and anything else) is refused up front', () => {
    for (const n of [0, 1, 3, 7]) {
      expect(() => new PokerTable({ smallBlind: 50, bigBlind: 100, maxSeats: 2, holeCardsPerPlayer: n })).toThrow(
        /holeCardsPerPlayer/,
      );
    }
    for (const n of [2, 4, 5, 6]) {
      expect(() => new PokerTable({ smallBlind: 50, bigBlind: 100, maxSeats: 2, holeCardsPerPlayer: n })).not.toThrow();
    }
  });
});

/* -------------------------------------------------------------------------- */
/*  Pot-limit maths                                                           */
/* -------------------------------------------------------------------------- */

describe('pot-limit Omaha: pot-sized raise maths', () => {
  it('preflop and postflop, including after a raise', () => {
    const t = tableWith([100_000, 100_000, 100_000], { holeCardsPerPlayer: 4 });
    t.startHand();
    // Button first: call 100, then raise by the pot (150 + 100) → to 350.
    expect(t.maxRaiseTo()).toBe(350);
    expect(t.getState().maxRaiseTo).toBe(350);
    const tooBig = (): void => {
      t.playerAction('u0', A.RAISE, 351);
    };
    expectRejected(t, tooBig, /pot-limit/);
    try {
      tooBig();
    } catch (err) {
      expect(err).toBeInstanceOf(PokerActionError);
      expect((err as PokerActionError).code).toBe('RAISE_ABOVE_POT_LIMIT');
    }
    act(t, A.RAISE, 350);
    expect(t.pot).toBe(500);
    // SB: call 300 (pot 800), raise by 800 → to 1150.
    expect(t.maxRaiseTo()).toBe(1_150);
    expect(t.getState().minRaiseTo).toBe(600);
    act(t, A.RAISE, 1_150);
    expect(t.pot).toBe(1_600);
    // BB: call 1050 (pot 2650), raise by 2650 → to 3800.
    expect(t.maxRaiseTo()).toBe(3_800);
    act(t, A.CALL);
    expect(t.maxRaiseTo()).toBe(1_150 + 2_650 + 800);
    act(t, A.CALL);
    expect(t.phase).toBe(HandPhase.FLOP);
    expect(t.pot).toBe(3_450);

    // Flop: an opening bet is at most the pot.
    expect(t.currentTurn).toBe(1);
    expect(t.maxRaiseTo()).toBe(3_450);
    expectRejected(t, () => t.playerAction('u1', A.RAISE, 3_451), /pot-limit/);
    act(t, A.RAISE, 1_000);
    // Facing 1000 into 4450: call 1000 (5450), raise by 5450 → to 6450.
    expect(t.maxRaiseTo()).toBe(6_450);
    expectRejected(t, () => t.playerAction('u2', A.RAISE, 6_451), /pot-limit/);
    act(t, A.RAISE, 6_450);
    expect(t.pot).toBe(10_900);
    // Button facing 6450 cold: call 6450 (17350), raise by 17350 → to 23800.
    expect(t.maxRaiseTo()).toBe(23_800);
    expect(t.getState().minRaiseTo).toBe(6_450 + 5_450);
    act(t, A.RAISE, 23_800);
    expect(t.currentBet).toBe(23_800);
  });

  it('an all-in for more than the pot is refused; no-limit hold’em has no cap', () => {
    const plo = tableWith([100_000, 100_000, 100_000], { holeCardsPerPlayer: 5 });
    plo.startHand();
    expectRejected(plo, () => plo.playerAction('u0', A.RAISE, 100_000), /pot-limit/);

    const nlh = tableWith([100_000, 100_000, 100_000]);
    nlh.startHand();
    expect(nlh.getState().maxRaiseTo).toBeNull();
    act(nlh, A.RAISE, 100_000);
    expect(nlh.seats[0]!.status).toBe(SeatStatus.ALL_IN);
  });
});

/* -------------------------------------------------------------------------- */
/*  Illegal actions                                                           */
/* -------------------------------------------------------------------------- */

describe('illegal actions throw and change nothing', () => {
  it('wrong player, check facing a bet, bad raise sizes, bad amounts', () => {
    const t = tableWith([10_000, 10_000, 10_000]);
    expectRejected(t, () => t.playerAction('u0', A.FOLD), /no hand in progress/);
    t.startHand();
    expectRejected(t, () => t.playerAction('u1', A.CALL), /not u1's turn/);
    expectRejected(t, () => t.playerAction('nobody', A.FOLD));
    expectRejected(t, () => t.playerAction('u0', A.CHECK), /cannot check/);
    expectRejected(t, () => t.playerAction('u0', A.RAISE, 100), /greater than the current bet/);
    expectRejected(t, () => t.playerAction('u0', A.RAISE, 199), /minimum raise/);
    expectRejected(t, () => t.playerAction('u0', A.RAISE, 250.5));
    expectRejected(t, () => t.playerAction('u0', A.RAISE, Number.NaN));
    expectRejected(t, () => t.playerAction('u0', A.RAISE, -500));
    expectRejected(t, () => t.playerAction('u0', A.RAISE, Number.POSITIVE_INFINITY));
    expectRejected(t, () => t.playerAction('u0', 'SHOVE' as never));
    expectRejected(t, () => t.startHand(), /already in progress/);
    act(t, A.RAISE, 200);
    expect(t.currentTurn).toBe(1);
  });

  it('a deck hook that does not return 52 distinct cards is refused before anything changes', () => {
    const t = tableWith([10_000, 10_000], { shuffle: (deck) => deck.slice(1) });
    expectRejected(t, () => t.startHand(), /52 distinct cards/);
    const dup = tableWith([10_000, 10_000], { shuffle: (deck) => [...deck.slice(1), deck[1]!] });
    expectRejected(dup, () => dup.startHand(), /52 distinct cards/);
  });

  it('nobody can act while a paced runout is parked', () => {
    const t = tableWith([1_000, 1_000], { pacedRunout: true });
    t.startHand();
    act(t, A.RAISE, 1_000);
    act(t, A.CALL);
    expectRejected(t, () => t.playerAction('u0', A.CHECK), /no player is to act/);
    expectRejected(t, () => t.playerAction('u1', A.FOLD), /no player is to act/);
  });
});
