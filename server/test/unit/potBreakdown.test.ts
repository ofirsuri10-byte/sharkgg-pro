/**
 * `PokerTableState.pots` / `totalPot` / `uncalledBet` — the main + side pot
 * breakdown clients render, live during a hand and with winners once settled.
 */
import { describe, expect, it } from 'vitest';

import {
  calculateLivePots,
  HandPhase,
  PlayerActionType as A,
  PokerTable,
  type PokerTableState,
} from '../../src/poker';
import { cards, seededRandom } from '../helpers/cards';

/** Seats `p0..pN` in seat order. 3-handed: p0 button, p1 SB, p2 BB, p0 acts first. */
function make(
  stacks: number[],
  opts: { sb?: number; bb?: number; rakePercent?: number; paced?: boolean } = {},
): PokerTable {
  const t = new PokerTable({
    smallBlind: opts.sb ?? 50,
    bigBlind: opts.bb ?? 100,
    maxSeats: stacks.length,
    rakePercent: opts.rakePercent ?? 0,
    rakeCap: 0,
    pacedRunout: opts.paced ?? false,
  });
  stacks.forEach((s, i) => t.sitDown(`p${i}`, i, s));
  t.startHand();
  return t;
}

const actor = (t: PokerTable) => t.seats[t.currentTurn]!.userId!;
const act = (t: PokerTable, type: A, amount?: number) => t.playerAction(actor(t), type, amount);

/** Everyone left checks / calls down to the parked final board. */
function checkDownToRiver(t: PokerTable): void {
  for (let i = 0; i < 100 && !(t.awaitingAdvance && t.phase === HandPhase.RIVER); i++) {
    if (t.awaitingAdvance) t.continueRunout();
    else act(t, t.amountToCall(actor(t)) > 0 ? A.CALL : A.CHECK);
  }
  expect(t.phase).toBe(HandPhase.RIVER);
  expect(t.awaitingAdvance).toBe(true);
}

/** Distinct low, non-spade hole cards per seat — never collide with `BOARD_PLAYS`. */
const FILLER_HOLES = ['2c 3d', '4h 5c', '6d 7h', '8c 9d', '2h 3c', '4d 5h'];

/** Fix the board and every dealt seat's hole cards (default: harmless fillers). */
function rig(t: PokerTable, board: string, holes: Record<number, string> = {}): void {
  t.communityCards = cards(board);
  for (const seat of t.seats) {
    if (seat.holeCards.length > 0) seat.holeCards = cards(holes[seat.index] ?? FILLER_HOLES[seat.index]!);
  }
}

/** On the parked river: fix the cards, then run the showdown. */
function showdownWith(t: PokerTable, board: string, holes: Record<number, string> = {}): PokerTableState {
  rig(t, board, holes);
  t.continueRunout();
  expect(t.handInProgress).toBe(false);
  return t.getState();
}

/** A royal flush on the board: every live hand plays it ⇒ a chop. */
const BOARD_PLAYS = 'As Ks Qs Js Ts';

/** The invariants every snapshot must satisfy. */
function expectConsistent(s: PokerTableState): void {
  expect(s.totalPot).toBe(s.pots.reduce((sum, p) => sum + p.amount, 0));
  s.pots.forEach((p, i) => {
    expect(p.potIndex).toBe(i);
    expect(p.amount).toBeGreaterThan(0);
    expect(Number.isSafeInteger(p.amount)).toBe(true);
    expect(p.eligiblePlayerIds).toEqual(p.eligibleSeatIndexes.map((seat) => `p${seat}`));
  });
  if (s.handInProgress) {
    // Every committed chip is in a pot, bar a bet that can no longer be called.
    expect(s.totalPot + (s.uncalledBet?.amount ?? 0)).toBe(s.pot);
    if (!s.awaitingAdvance) expect(s.uncalledBet).toBeNull();
    for (const p of s.pots) expect(p.winners).toBeNull();
  } else {
    expect(s.pot).toBe(0);
    for (const p of s.pots) {
      expect(p.winners!.length).toBeGreaterThan(0);
      expect(p.winners!.reduce((sum, w) => sum + w.amount, 0)).toBe(p.amount);
      for (const w of p.winners!) expect(p.eligibleSeatIndexes).toContain(w.seatIndex);
      // An even split: no two shares of one pot differ by more than a cent.
      const shares = p.winners!.map((w) => w.amount);
      expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
    }
  }
}

describe('calculateLivePots', () => {
  it('no all-in ⇒ one pot, even with unmatched bets and a player yet to put chips in', () => {
    expect(
      calculateLivePots([
        { seatIndex: 0, contributed: 0, eligible: true, allIn: false },
        { seatIndex: 1, contributed: 50, eligible: true, allIn: false },
        { seatIndex: 2, contributed: 100, eligible: true, allIn: false },
      ]),
    ).toEqual([{ amount: 150, eligibleSeatIndexes: [0, 1, 2] }]);
  });

  it('a new pot per all-in level; an all-in seat is eligible only up to its level', () => {
    expect(
      calculateLivePots([
        { seatIndex: 0, contributed: 100, eligible: true, allIn: true },
        { seatIndex: 1, contributed: 300, eligible: true, allIn: true },
        { seatIndex: 2, contributed: 600, eligible: true, allIn: false },
        { seatIndex: 3, contributed: 600, eligible: true, allIn: false },
      ]),
    ).toEqual([
      { amount: 400, eligibleSeatIndexes: [0, 1, 2, 3] },
      { amount: 600, eligibleSeatIndexes: [1, 2, 3] },
      { amount: 600, eligibleSeatIndexes: [2, 3] },
    ]);
  });

  it('folded chips stay in the pots; the folder is eligible for none', () => {
    const pots = calculateLivePots([
      { seatIndex: 0, contributed: 500, eligible: false, allIn: false },
      { seatIndex: 1, contributed: 200, eligible: true, allIn: true },
      { seatIndex: 2, contributed: 500, eligible: true, allIn: false },
    ]);
    expect(pots).toEqual([
      { amount: 600, eligibleSeatIndexes: [1, 2] },
      { amount: 600, eligibleSeatIndexes: [2] },
    ]);
  });

  it('equal all-ins share one pot; dead chips above the last live level are not lost', () => {
    expect(
      calculateLivePots([
        { seatIndex: 0, contributed: 300, eligible: true, allIn: true },
        { seatIndex: 1, contributed: 300, eligible: true, allIn: true },
        { seatIndex: 2, contributed: 450, eligible: false, allIn: false },
      ]),
    ).toEqual([{ amount: 1_050, eligibleSeatIndexes: [0, 1] }]);
    expect(calculateLivePots([])).toEqual([]);
  });
});

describe('table state pots — hand in progress', () => {
  it('before the first hand there are no pots', () => {
    const t = new PokerTable({ smallBlind: 50, bigBlind: 100, maxSeats: 3 });
    expect(t.getState()).toMatchObject({ pots: [], totalPot: 0, uncalledBet: null });
  });

  it('preflop: a single main pot holding the blinds, everyone dealt in is eligible', () => {
    const s = make([1_000, 1_000, 1_000]).getState();
    expect(s.pots).toEqual([
      {
        potIndex: 0,
        amount: 150,
        eligibleSeatIndexes: [0, 1, 2],
        eligiblePlayerIds: ['p0', 'p1', 'p2'],
        winners: null,
      },
    ]);
    expect(s.totalPot).toBe(150);
    expect(s.totalPot).toBe(s.pot);
    expect(s.uncalledBet).toBeNull();
  });

  it('an all-in opens a side pot; a fold drops eligibility; a parked uncalled bet leaves the pots', () => {
    const t = make([300, 1_000, 1_000], { paced: true });
    act(t, A.RAISE, 300); // p0 all-in for 300
    act(t, A.CALL); // p1 300
    act(t, A.RAISE, 600); // p2 to 600

    let s = t.getState();
    expectConsistent(s);
    expect(s.pots).toEqual([
      { potIndex: 0, amount: 900, eligibleSeatIndexes: [0, 1, 2], eligiblePlayerIds: ['p0', 'p1', 'p2'], winners: null },
      { potIndex: 1, amount: 300, eligibleSeatIndexes: [1, 2], eligiblePlayerIds: ['p1', 'p2'], winners: null },
    ]);
    expect(s.totalPot).toBe(1_200);
    expect(s.pot).toBe(1_200);

    act(t, A.FOLD); // p1 gives up: p2's extra 300 can no longer be called
    s = t.getState();
    expectConsistent(s);
    expect(s.awaitingAdvance).toBe(true);
    expect(s.pots).toEqual([
      { potIndex: 0, amount: 900, eligibleSeatIndexes: [0, 2], eligiblePlayerIds: ['p0', 'p2'], winners: null },
    ]);
    expect(s.uncalledBet).toEqual({ seatIndex: 2, amount: 300 });
    expect(s.totalPot).toBe(900);
    expect(s.pot).toBe(1_200);

    while (t.handInProgress) t.continueRunout();
    s = t.getState();
    expectConsistent(s);
    expect(s.pots).toHaveLength(1);
    expect(s.pots[0]!.amount).toBe(900);
    expect(s.totalPot).toBe(900);
    expect(s.uncalledBet).toEqual({ seatIndex: 2, amount: 300 });
    // 2,300 chips came in; the 900 pot + the returned 300 are all back on stacks.
    expect(s.seats.reduce((sum, seat) => sum + seat.stack, 0)).toBe(2_300);
  });
});

describe('table state pots — settled hand', () => {
  it('split pot is shown evenly: two winners, half each', () => {
    const t = make([1_000, 1_000], { paced: true });
    checkDownToRiver(t);
    const s = showdownWith(t, BOARD_PLAYS);
    expectConsistent(s);
    expect(s.pots).toHaveLength(1);
    expect(s.pots[0]).toMatchObject({ potIndex: 0, amount: 200, eligibleSeatIndexes: [0, 1] });
    expect(s.pots[0]!.winners!.map((w) => w.amount)).toEqual([100, 100]);
    expect(s.pots[0]!.winners!.map((w) => w.userId).sort()).toEqual(['p0', 'p1']);
    expect(s.totalPot).toBe(200);
    expect(s.seats.map((seat) => seat.stack)).toEqual([1_000, 1_000]);
  });

  it('odd chip: 1.25 chopped two ways is 0.63 / 0.62, the extra cent to the first winner left of the button', () => {
    const t = make([1_000, 1_000, 1_000], { sb: 25, bb: 50, paced: true });
    expect(t.dealerButtonPosition).toBe(0);
    act(t, A.CALL); // p0 (button) 50
    act(t, A.FOLD); // p1 leaves the 25 small blind behind
    checkDownToRiver(t);
    const s = showdownWith(t, BOARD_PLAYS);
    expectConsistent(s);
    expect(s.pots).toEqual([
      {
        potIndex: 0,
        amount: 125,
        eligibleSeatIndexes: [0, 2],
        eligiblePlayerIds: ['p0', 'p2'],
        winners: [
          { seatIndex: 2, userId: 'p2', amount: 63 },
          { seatIndex: 0, userId: 'p0', amount: 62 },
        ],
      },
    ]);
    expect(s.totalPot).toBe(125);
    expect(s.seats.map((seat) => seat.stack)).toEqual([1_012, 975, 1_013]);
  });

  it('three-way chop of an odd pot: 0.59 / 0.58 / 0.58 in clockwise order from the button', () => {
    // p0 button, p1 SB, p2 BB, p3 first to act.
    const t = make([1_000, 1_000, 1_000, 1_000], { sb: 25, bb: 50, paced: true });
    expect(t.dealerButtonPosition).toBe(0);
    act(t, A.CALL); // p3
    act(t, A.CALL); // p0
    act(t, A.FOLD); // p1 leaves 25 behind ⇒ 3 × 50 + 25 = 175
    checkDownToRiver(t);
    const s = showdownWith(t, BOARD_PLAYS);
    expectConsistent(s);
    expect(s.pots).toHaveLength(1);
    expect(s.pots[0]!.amount).toBe(175);
    expect(s.pots[0]!.eligibleSeatIndexes).toEqual([0, 2, 3]);
    expect(s.pots[0]!.winners).toEqual([
      { seatIndex: 2, userId: 'p2', amount: 59 },
      { seatIndex: 3, userId: 'p3', amount: 58 },
      { seatIndex: 0, userId: 'p0', amount: 58 },
    ]);
    expect(s.totalPot).toBe(175);
    expect(s.seats.map((seat) => seat.stack)).toEqual([1_008, 975, 1_009, 1_008]);
  });

  it('main pot to the short stack, side pot chopped by the two big stacks', () => {
    const t = make([300, 1_000, 1_000], { paced: true });
    act(t, A.RAISE, 300); // p0 all-in
    act(t, A.RAISE, 1_000); // p1 all-in
    act(t, A.CALL); // p2 all-in
    expect(t.getState().pots.map((p) => [p.amount, p.eligibleSeatIndexes])).toEqual([
      [900, [0, 1, 2]],
      [1_400, [1, 2]],
    ]);
    for (let i = 0; i < 10 && t.phase !== HandPhase.RIVER; i++) t.continueRunout();
    const s = showdownWith(t, '2c 7d 9h Jc 3s', { 0: 'Jh Jd', 1: 'Ah Kd', 2: 'As Kc' });
    expectConsistent(s);
    expect(s.pots).toEqual([
      {
        potIndex: 0,
        amount: 900,
        eligibleSeatIndexes: [0, 1, 2],
        eligiblePlayerIds: ['p0', 'p1', 'p2'],
        winners: [{ seatIndex: 0, userId: 'p0', amount: 900 }],
      },
      {
        potIndex: 1,
        amount: 1_400,
        eligibleSeatIndexes: [1, 2],
        eligiblePlayerIds: ['p1', 'p2'],
        winners: [
          { seatIndex: 1, userId: 'p1', amount: 700 },
          { seatIndex: 2, userId: 'p2', amount: 700 },
        ],
      },
    ]);
    expect(s.totalPot).toBe(2_300);
    expect(s.uncalledBet).toBeNull();
    expect(s.seats.map((seat) => seat.stack)).toEqual([900, 700, 700]);
  });

  it('rake: pots and shares stay gross and even, the stacks receive the net', () => {
    const t = make([1_000, 1_000, 1_000], { sb: 25, bb: 50, rakePercent: 5, paced: true });
    act(t, A.CALL);
    act(t, A.FOLD);
    checkDownToRiver(t);
    const s = showdownWith(t, BOARD_PLAYS);
    expectConsistent(s);
    // 5% of 1.25 = 0.0625 ⇒ rake 0.06 (floor); net 1.19 ⇒ 0.60 / 0.59.
    expect(t.lastRake).toBe(6);
    expect(s.totalPot).toBe(125);
    expect(s.pots[0]!.winners).toEqual([
      { seatIndex: 2, userId: 'p2', amount: 63 },
      { seatIndex: 0, userId: 'p0', amount: 62 },
    ]);
    expect(s.seats.map((seat) => seat.stack)).toEqual([1_009, 975, 1_010]);
    expect(s.seats.reduce((sum, seat) => sum + seat.stack, 0)).toBe(3_000 - t.lastRake);
  });

  it('fold win: one pot, one winner, the uncalled raise is reported and not part of the pot', () => {
    const t = make([1_000, 1_000, 1_000]);
    act(t, A.RAISE, 300);
    act(t, A.FOLD);
    act(t, A.FOLD);
    const s = t.getState();
    expectConsistent(s);
    expect(s.lastHandResult?.uncontested).toBe(true);
    expect(s.pots).toEqual([
      {
        potIndex: 0,
        amount: 250,
        eligibleSeatIndexes: [0],
        eligiblePlayerIds: ['p0'],
        winners: [{ seatIndex: 0, userId: 'p0', amount: 250 }],
      },
    ]);
    expect(s.totalPot).toBe(250);
    expect(s.uncalledBet).toEqual({ seatIndex: 0, amount: 200 });

    // The breakdown is frozen at settlement: it survives the winner leaving…
    t.standUp('p0');
    expect(t.getState().pots).toEqual(s.pots);
    // …and is replaced by the next hand's live pots.
    t.sitDown('p0', 0, 1_000);
    t.startHand();
    const next = t.getState();
    expectConsistent(next);
    expect(next.pots.every((p) => p.winners === null)).toBe(true);
    expect(next.uncalledBet).toBeNull();
  });
});

describe('fuzz: pots always add up', () => {
  it('500 random hands — totalPot = Σ pots at every step, shares = pot once settled', () => {
    const rnd = seededRandom(20_261_203);
    const pick = (n: number) => Math.floor(rnd() * n);
    let sidePotHands = 0;
    let chops = 0;

    for (let hand = 0; hand < 500; hand++) {
      const players = 2 + pick(4);
      const stacks = Array.from({ length: players }, () => 101 + pick(3_000));
      const start = stacks.reduce((a, b) => a + b, 0);
      const t = make(stacks, { sb: 1 + pick(50), bb: 51 + pick(50), rakePercent: pick(2) * 5, paced: rnd() < 0.5 });
      let maxPots = 0;

      for (let step = 0; step < 500 && t.handInProgress; step++) {
        const s = t.getState();
        expectConsistent(s);
        maxPots = Math.max(maxPots, s.pots.length);
        if (t.awaitingAdvance) {
          // Rig some rivers so chops (and odd cents) are well represented.
          if (t.phase === HandPhase.RIVER && rnd() < 0.3) rig(t, BOARD_PLAYS);
          t.continueRunout();
          continue;
        }
        const userId = actor(t);
        const owed = t.amountToCall(userId);
        const roll = rnd();
        try {
          if (roll < 0.15 && owed > 0) t.playerAction(userId, A.FOLD);
          else if (roll < 0.45) t.playerAction(userId, A.RAISE, t.minRaiseTo() + pick(2_000));
          else t.playerAction(userId, owed > 0 ? A.CALL : A.CHECK);
        } catch {
          t.playerAction(userId, owed > 0 ? A.CALL : A.CHECK);
        }
      }

      const end = t.getState();
      expect(end.handInProgress).toBe(false);
      expectConsistent(end);
      expect(end.pots.length).toBeGreaterThan(0);
      // Pots are gross: stacks lost exactly the rake, nothing else.
      expect(end.seats.reduce((sum, seat) => sum + seat.stack, 0)).toBe(start - t.lastRake);
      expect(end.totalPot).toBe(t.lastSettlement!.potTotal);
      if (end.pots.length > 1 || maxPots > 1) sidePotHands += 1;
      if (end.pots.some((p) => p.winners!.length > 1)) chops += 1;
    }

    // The fuzz must actually reach the interesting shapes.
    expect(sidePotHands).toBeGreaterThan(20);
    expect(chops).toBeGreaterThan(20);
  });
});
