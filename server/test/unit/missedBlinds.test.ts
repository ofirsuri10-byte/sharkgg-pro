/**
 * Audit E1 — blind dodging. A player who sits out while a blind passes them
 * owes it: they are dealt in again only after posting (big blind live, small
 * blind dead) or when the big blind reaches them. Covers the audit's dodge
 * run, both ways back, leaving and re-joining, new players, heads-up, short
 * stacks and a fuzz where every chip is counted after every operation.
 */
import { describe, expect, it } from 'vitest';

import { type PokerTable, SeatStatus } from '../../src/poker';
import { A, act, chipsOnTable, mulberry32, seededShuffle, tableWith } from './engineTestKit';

const SB = 50;
const BB = 100;
const STACK = 100_000;

const dealt = (t: PokerTable): number[] =>
  t.seats.filter((s) => s.holeCards.length > 0).map((s) => s.index);

/** Everyone folds to the big blind (or to the last live player). */
function foldOut(t: PokerTable): void {
  for (let guard = 0; t.handInProgress; guard++) {
    if (guard > 50) throw new Error('hand does not end');
    act(t, A.FOLD);
  }
}

/** Blind chips `userId` posted in the hand that was just dealt. */
function blindsPosted(t: PokerTable, userId: string): number {
  return (t.handLog?.actions ?? [])
    .filter((a) => a.userId === userId && (a.type === 'POST_SB' || a.type === 'POST_BB'))
    .reduce((sum, a) => sum + a.amountCents, 0);
}

/** Play `count` folded hands. */
function playHands(t: PokerTable, count: number): void {
  for (let i = 0; i < count; i++) {
    t.startHand();
    foldOut(t);
  }
}

/**
 * 6-max, u5 sat out for five hands: the big blind (hand 4) and the small
 * blind (hand 5) both passed seat 5. The button is on seat 4.
 */
function tableWithDebtor(): PokerTable {
  const t = tableWith([STACK, STACK, STACK, STACK, STACK, STACK]);
  t.setSittingOut('u5', true);
  playHands(t, 3);
  expect(t.seats[5]).toMatchObject({ missedBigBlind: false, missedSmallBlind: false });
  playHands(t, 1);
  expect(t.seats[5]).toMatchObject({ missedBigBlind: true, missedSmallBlind: false });
  playHands(t, 1);
  expect(t.seats[5]).toMatchObject({ missedBigBlind: true, missedSmallBlind: true });
  expect(t.dealerButtonPosition).toBe(4);
  expect(t.missedBlindsOwed('u5')).toBe(BB + SB);
  return t;
}

describe('E1 — the audit scenario: 4 players, 200 hands, one blind dodger', () => {
  /**
   * The dodger (seat 3) sits out before every hand in which it would post a
   * blind and sits back in for every other hand.
   */
  function run(
    choice: 'POST' | 'WAIT' | undefined,
    players = 4,
  ): { hands: number; paid: number; total: number } {
    const t = tableWith(Array.from({ length: players }, () => STACK));
    const total = chipsOnTable(t);
    let hands = 0;
    let paid = 0;
    for (let h = 0; h < 200; h++) {
      // Where would the blinds land if the dodger played this hand?
      const n = t.seats.length;
      const button = t.dealerButtonPosition < 0 ? 0 : (t.dealerButtonPosition + 1) % n;
      const wouldPost = (button + 1) % n === 3 || (button + 2) % n === 3;
      t.setSittingOut('u3', wouldPost);
      if (!wouldPost && choice) t.setMissedBlindChoice('u3', choice);
      t.startHand();
      if (dealt(t).includes(3)) {
        hands += 1;
        paid += blindsPosted(t, 'u3');
      }
      foldOut(t);
      expect(chipsOnTable(t)).toBe(total);
    }
    return { hands, paid, total };
  }

  it.each([['POST' as const], ['WAIT' as const], [undefined]])(
    'the dodger (choice %s) pays at least a fair share of blinds for the hands it is dealt',
    (choice) => {
      const { hands, paid } = run(choice);
      // An honest player pays SB + BB every 4 hands. The only free hands are
      // the ones before its first blind was ever due (at most 2 of 4 seats).
      // (Before the fix: 100 hands dealt, 0 paid.)
      expect(paid).toBeGreaterThanOrEqual(((hands - 2) * (SB + BB)) / 4);
      expect(hands).toBeLessThan(100);
    },
  );

  it('a dodger that never posts gets no hand at all after its first dodge', () => {
    for (const choice of ['WAIT', undefined] as const) {
      const { hands, paid } = run(choice);
      // It can only come back as the big blind — and it sits those hands out.
      expect(hands).toBeLessThanOrEqual(2);
      expect(paid).toBe(0);
    }
  });

  it('6-max: a dodger that posts gets hands, and pays more per hand than an honest player', () => {
    const { hands, paid } = run('POST', 6);
    expect(hands).toBeGreaterThan(20);
    expect(paid / hands).toBeGreaterThan((SB + BB) / 6);
  });

  it('honest players at the same table are unaffected: blinds every orbit', () => {
    const t = tableWith([STACK, STACK, STACK, STACK]);
    let paid = 0;
    for (let h = 0; h < 200; h++) {
      t.startHand();
      expect(dealt(t)).toEqual([0, 1, 2, 3]);
      paid += blindsPosted(t, 'u3');
      foldOut(t);
    }
    expect(paid).toBe(50 * (SB + BB));
  });
});

describe('E1 — coming back: post now', () => {
  it('is not dealt in until a choice to post is made, then posts BB live + SB dead', () => {
    const t = tableWithDebtor();
    const total = chipsOnTable(t);

    // Sit in without choosing: waits (not charged without asking).
    t.setSittingOut('u5', false);
    expect(t.seats[5]!.status).toBe(SeatStatus.SITTING_OUT);

    // Nothing happens until it chooses.
    t.startHand();
    expect(dealt(t)).toEqual([0, 1, 2, 3, 4]);
    expect(t.dealerButtonPosition).toBe(0);
    foldOut(t);

    // Chooses to post. Next hand: button 1, SB 2, BB 3 — seat 5 is behind the
    // button, so it comes in at once and posts both.
    t.setMissedBlindChoice('u5', 'POST');
    const before = t.seats[5]!.stack;
    const s = t.startHand();
    expect(dealt(t)).toEqual([0, 1, 2, 3, 4, 5]);
    expect([t.dealerButtonPosition, s.currentTurn]).toEqual([1, 4]);
    expect(t.seats[5]).toMatchObject({
      stack: before - BB - SB,
      committedThisStreet: BB, // the live big blind is a bet …
      committedThisHand: BB + SB, // … the small blind is dead money
      deadThisHand: SB,
      missedBigBlind: false,
      missedSmallBlind: false,
      status: SeatStatus.ACTIVE,
    });
    expect(t.seats[5]!.missedBlindChoice).toBeUndefined();
    expect(blindsPosted(t, 'u5')).toBe(BB + SB);
    expect(t.pot).toBe(SB + BB + BB + SB);
    expect(s.currentBet).toBe(BB);
    expect(s.pots).toHaveLength(1);
    expect(s.totalPot).toBe(t.pot);

    // The live blind is a real bet: with no raise the poster may check.
    act(t, A.CALL); // seat 4
    expect(t.currentTurn).toBe(5);
    expect(t.amountToCall('u5')).toBe(0);
    act(t, A.CHECK);
    foldOut(t);
    expect(chipsOnTable(t)).toBe(total);

    // Square again: plays the following hands like everybody else.
    t.startHand();
    expect(dealt(t)).toContain(5);
    expect(blindsPosted(t, 'u5')).toBe(0);
  });

  it('the dead small blind is never returned as an uncalled bet', () => {
    const t = tableWithDebtor();
    t.setSittingOut('u5', false);
    t.setMissedBlindChoice('u5', 'POST');
    const start = t.seats.map((s) => s.stack);
    t.startHand(); // button 0, SB 1, BB 2; seat 5 posts 150
    act(t, A.FOLD); // seat 3
    act(t, A.FOLD); // seat 4
    act(t, A.RAISE, 300); // seat 5
    foldOut(t); // 0, 1, 2 fold
    expect(t.lastSettlement?.uncalledReturned).toEqual({ seatIndex: 5, amount: 200 });
    // Wins the two blinds; its own 100 + 50 come back with the pot.
    expect(t.seats[5]!.stack).toBe(start[5]! + SB + BB);
    expect(t.seats[1]!.stack).toBe(start[1]! - SB);
    expect(t.seats[2]!.stack).toBe(start[2]! - BB);
  });

  it('a poster who folds loses both posts', () => {
    const t = tableWithDebtor();
    const total = chipsOnTable(t);
    t.setSittingOut('u5', false);
    t.setMissedBlindChoice('u5', 'POST');
    const before = t.seats[5]!.stack;
    t.startHand(); // button 0, SB 1, BB 2
    act(t, A.RAISE, 300); // seat 3
    act(t, A.FOLD); // seat 4
    act(t, A.FOLD); // seat 5
    foldOut(t);
    expect(t.seats[5]!.stack).toBe(before - BB - SB);
    expect(chipsOnTable(t)).toBe(total);
  });

  it('a poster who leaves mid-hand leaves both posts in the pot', () => {
    const t = tableWithDebtor();
    const total = chipsOnTable(t);
    t.setSittingOut('u5', false);
    t.setMissedBlindChoice('u5', 'POST');
    const before = t.seats[5]!.stack;
    t.startHand();
    const left = t.standUp('u5');
    expect(left).toBe(before - BB - SB);
    expect(t.getState().totalPot).toBe(t.pot);
    foldOut(t);
    expect(chipsOnTable(t) + left).toBe(total);
  });

  it('a short stack posts what it has: big blind first, the rest dead, all-in', () => {
    const t = tableWithDebtor();
    t.setSittingOut('u5', false);
    t.setMissedBlindChoice('u5', 'POST');
    t.seats[5]!.stack = 120;
    const total = chipsOnTable(t);
    const s = t.startHand();
    expect(t.seats[5]).toMatchObject({
      stack: 0,
      status: SeatStatus.ALL_IN,
      committedThisStreet: BB,
      deadThisHand: 20,
    });
    expect(s.totalPot).toBe(t.pot);
    for (let guard = 0; t.handInProgress && guard < 50; guard++) act(t, A.CALL);
    expect(t.handInProgress).toBe(false);
    expect(chipsOnTable(t)).toBe(total);
  });

  it('only the small blind missed: posts just the dead small blind', () => {
    const t = tableWith([STACK, STACK, STACK, STACK, STACK, STACK]);
    playHands(t, 4); // button 3, SB 4, BB 5; next: button 4, SB 5
    t.setSittingOut('u5', true);
    playHands(t, 1); // button 4, dead small blind on seat 5, BB 0
    expect(t.seats[5]).toMatchObject({ missedSmallBlind: true, missedBigBlind: false });
    expect(t.missedBlindsOwed('u5')).toBe(SB);
    t.setSittingOut('u5', false);
    t.setMissedBlindChoice('u5', 'POST');
    playHands(t, 1); // would be the button: waits one hand
    t.startHand();
    expect(t.seats[5]).toMatchObject({ committedThisStreet: 0, deadThisHand: SB });
    expect(t.amountToCall('u5')).toBe(BB);
  });
});

describe('E1 — coming back: wait for the big blind', () => {
  it('stays out until it is the natural big blind, then posts only that', () => {
    const t = tableWithDebtor();
    const total = chipsOnTable(t);
    t.setSittingOut('u5', false);
    t.setMissedBlindChoice('u5', 'WAIT');
    for (const button of [0, 1, 2]) {
      t.startHand();
      expect(t.dealerButtonPosition).toBe(button);
      expect(dealt(t)).not.toContain(5);
      foldOut(t);
    }
    const before = t.seats[5]!.stack;
    t.startHand(); // button 3, SB 4, BB 5
    expect(t.dealerButtonPosition).toBe(3);
    expect(dealt(t)).toContain(5);
    expect(t.seats[5]).toMatchObject({
      stack: before - BB,
      committedThisHand: BB,
      deadThisHand: 0,
      missedBigBlind: false,
      missedSmallBlind: false,
    });
    expect(t.currentTurn).toBe(0); // left of the big blind
    foldOut(t);
    expect(chipsOnTable(t)).toBe(total);
  });

  it('can change its mind and post while waiting', () => {
    const t = tableWithDebtor();
    t.setSittingOut('u5', false);
    t.setMissedBlindChoice('u5', 'WAIT');
    playHands(t, 1); // button 0
    t.setMissedBlindChoice('u5', 'POST');
    t.startHand(); // button 1
    expect(dealt(t)).toContain(5);
    expect(blindsPosted(t, 'u5')).toBe(BB + SB);
  });

  it('sitting out again keeps the debt', () => {
    const t = tableWithDebtor();
    t.setSittingOut('u5', false);
    t.setMissedBlindChoice('u5', 'POST');
    t.setSittingOut('u5', true);
    playHands(t, 3);
    expect(dealt(t)).not.toContain(5);
    expect(t.missedBlindsOwed('u5')).toBe(BB + SB);
  });

  it('the choice is ignored for a seat that owes nothing', () => {
    const t = tableWith([STACK, STACK, STACK]);
    t.setMissedBlindChoice('u0', 'POST');
    expect(t.seats[0]!.missedBlindChoice).toBeUndefined();
    expect(t.missedBlindsOwed('u0')).toBe(0);
    expect(() => t.setMissedBlindChoice('nobody', 'POST')).toThrow();
  });
});

describe('E1 — leaving and re-joining the table', () => {
  it('missed blinds follow a player who stands up and sits back down', () => {
    const t = tableWithDebtor();
    t.standUp('u5');
    expect(t.seats[5]!.status).toBe(SeatStatus.EMPTY);
    t.sitDown('u5', 5, STACK);
    expect(t.seats[5]).toMatchObject({ missedBigBlind: true, missedSmallBlind: true });
    t.startHand(); // button 0 — no choice made: waits
    expect(dealt(t)).not.toContain(5);
    foldOut(t);
    t.setMissedBlindChoice('u5', 'POST');
    t.startHand();
    expect(blindsPosted(t, 'u5')).toBe(BB + SB);
  });

  it('standing up just before the blinds and sitting back after them is not free', () => {
    const t = tableWith([STACK, STACK, STACK, STACK, STACK, STACK]);
    playHands(t, 3); // button on 2; next hand: button 3, SB 4, BB 5
    t.standUp('u5');
    playHands(t, 2); // the blinds pass the empty seat
    t.sitDown('u5', 5, STACK);
    expect(t.seats[5]).toMatchObject({ missedBigBlind: true, missedSmallBlind: true });
    t.startHand();
    expect(dealt(t)).not.toContain(5);
  });

  it('the debt also follows them to a different seat', () => {
    const t = tableWith([STACK, STACK, STACK, STACK, STACK], { maxSeats: 6 });
    t.setSittingOut('u4', true);
    playHands(t, 5);
    expect(t.missedBlindsOwed('u4')).toBeGreaterThan(0);
    const owed = t.missedBlindsOwed('u4');
    t.standUp('u4');
    t.sitDown('u4', 5, STACK);
    expect(t.missedBlindsOwed('u4')).toBe(owed);
  });

  it('a different player taking the seat owes nothing, and stops the count', () => {
    const t = tableWithDebtor();
    t.standUp('u5');
    t.sitDown('newcomer', 5, STACK);
    expect(t.seats[5]).toMatchObject({ missedBigBlind: false, missedSmallBlind: false });
    t.startHand();
    expect(dealt(t)).toContain(5);
    expect(blindsPosted(t, 'newcomer')).toBe(0);
  });

  it('a player who left square and comes back before a blind passed owes nothing', () => {
    const t = tableWith([STACK, STACK, STACK, STACK, STACK, STACK]);
    playHands(t, 1); // button 0, SB 1, BB 2
    t.standUp('u0'); // was the button — the blinds are far away
    t.sitDown('u0', 0, STACK);
    t.startHand();
    expect(dealt(t)).toContain(0);
    expect(blindsPosted(t, 'u0')).toBe(0);
  });
});

describe('E1 — new players', () => {
  it('a first-time player sitting down between hands is dealt in and owes nothing', () => {
    const t = tableWith([STACK, STACK, STACK], { maxSeats: 6 });
    playHands(t, 4);
    t.sitDown('fresh', 4, STACK);
    expect(t.missedBlindsOwed('fresh')).toBe(0);
    for (let i = 0; i < 6; i++) {
      t.startHand();
      expect(dealt(t)).toContain(4);
      // Only ever the ordinary blinds, in turn.
      expect([0, SB, BB]).toContain(blindsPosted(t, 'fresh'));
      expect(t.seats[4]!.deadThisHand).toBe(0);
      foldOut(t);
    }
  });

  it('a first-time player sitting down mid-hand waits that hand out, then plays free', () => {
    const t = tableWith([STACK, STACK, STACK], { maxSeats: 6 });
    t.startHand();
    t.sitDown('fresh', 3, STACK);
    expect(t.seats[3]!.status).toBe(SeatStatus.SITTING_OUT);
    foldOut(t);
    expect(t.missedBlindsOwed('fresh')).toBe(0);
    t.startHand();
    expect(dealt(t)).toContain(3);
    expect(t.seats[3]!.deadThisHand).toBe(0);
  });
});

describe('E1 — heads-up', () => {
  it('heads-up blinds are unchanged: button posts the small blind', () => {
    const t = tableWith([STACK, STACK]);
    const total = chipsOnTable(t);
    for (let h = 0; h < 10; h++) {
      t.startHand();
      const button = t.dealerButtonPosition;
      expect(t.seats[button]!.committedThisHand).toBe(SB);
      expect(t.seats[1 - button]!.committedThisHand).toBe(BB);
      expect(t.currentTurn).toBe(button);
      foldOut(t);
      expect(t.seats.every((s) => !s.missedBigBlind && !s.missedSmallBlind)).toBe(true);
    }
    expect(chipsOnTable(t)).toBe(total);
  });

  it('heads-up, one player sits out: no hand, no debt, and play resumes', () => {
    const t = tableWith([STACK, STACK]);
    playHands(t, 2);
    t.setSittingOut('u1', true);
    expect(t.dealableSeatCount()).toBe(1);
    expect(() => t.startHand()).toThrow();
    t.setSittingOut('u1', false);
    expect(t.missedBlindsOwed('u1')).toBe(0);
    t.startHand();
    expect(dealt(t)).toEqual([0, 1]);
  });

  it('three seats, one away: the other two play heads-up and the big blind is owed', () => {
    const t = tableWith([STACK, STACK, STACK]);
    t.setSittingOut('u2', true);
    playHands(t, 2);
    expect(t.seats[2]).toMatchObject({ missedBigBlind: true });
    t.setSittingOut('u2', false);
    t.setMissedBlindChoice('u2', 'WAIT');
    let cameIn = false;
    for (let h = 0; h < 4 && !cameIn; h++) {
      t.startHand();
      if (dealt(t).includes(2)) {
        cameIn = true;
        expect(t.seats[2]!.committedThisHand).toBe(BB);
      }
      foldOut(t);
    }
    expect(cameIn).toBe(true);
  });

  it('with only one other player left the debtor is dealt straight in (nothing to dodge)', () => {
    const t = tableWithDebtor();
    for (const u of ['u1', 'u2', 'u3', 'u4']) t.standUp(u);
    t.setSittingOut('u5', false);
    expect(t.dealableSeatCount()).toBe(2);
    const total = chipsOnTable(t);
    t.startHand();
    expect(dealt(t)).toEqual([0, 5]);
    expect(t.seats[5]).toMatchObject({ missedBigBlind: false, missedSmallBlind: false, deadThisHand: 0 });
    expect(t.pot).toBe(SB + BB); // ordinary heads-up blinds only
    foldOut(t);
    expect(chipsOnTable(t)).toBe(total);
  });
});

describe('E1 — fuzz: chips always balance', () => {
  it('random sit-outs, returns, leaves and re-joins over thousands of hands', () => {
    let hands = 0;
    let posts = 0;
    let waits = 0;
    let rejoins = 0;
    for (let seed = 1; seed <= 120; seed++) {
      const rand = mulberry32(seed);
      const ri = (k: number): number => Math.floor(rand() * k);
      const n = 2 + ri(7); // 2–8 seats
      const rake = seed % 3 === 0 ? 5 : 0;
      const paced = seed % 2 === 0;
      const t = tableWith(
        Array.from({ length: n }, () => 300 + ri(20_000)),
        { rakeBps: rake * 100, rakeCap: 0, pacedRunout: paced, shuffle: seededShuffle(rand) },
      );
      let total = chipsOnTable(t);
      let gone = 0; // cashed out by players who stood up
      let rakeSum = 0;
      const away = new Map<string, number>(); // userId → seat they left
      const ctx = (): string => `seed=${seed} hand=${t.handNumber}`;
      const check = (): void => {
        const pendingRake = t.handInProgress ? 0 : t.lastRake;
        if (chipsOnTable(t) + gone + rakeSum + pendingRake !== total) {
          throw new Error(`chips not conserved ${ctx()}`);
        }
        const st = t.getState();
        expect(st.totalPot + (st.handInProgress ? (st.uncalledBet?.amount ?? 0) : 0), ctx()).toBe(
          st.handInProgress ? st.pot : st.pots.reduce((sum, p) => sum + p.amount, 0),
        );
        for (const s of t.seats) {
          if (s.stack < 0 || !Number.isInteger(s.stack)) throw new Error(`bad stack ${ctx()}`);
          expect(s.deadThisHand ?? 0, ctx()).toBeLessThanOrEqual(s.committedThisHand);
        }
      };

      for (let h = 0; h < 60; h++) {
        // Between hands: toggle sit-out, choose how to come back, leave / re-join.
        for (const s of t.seats) {
          if (s.userId === null) continue;
          const userId = s.userId;
          if (s.stack === 0) {
            s.stack += 2_000;
            total += 2_000;
            t.setSittingOut(userId, false);
          }
          const r = rand();
          if (r < 0.08) t.setSittingOut(userId, !s.sittingOutNextHand);
          else if (r < 0.11) {
            gone += t.standUp(userId);
            away.set(userId, s.index);
            continue;
          }
          if (t.missedBlindsOwed(userId) > 0 && rand() < 0.6) {
            t.setMissedBlindChoice(userId, rand() < 0.7 ? 'POST' : 'WAIT');
          }
        }
        for (const [userId, seatIndex] of [...away]) {
          if (rand() < 0.4 && t.seats[seatIndex]!.userId === null) {
            t.sitDown(userId, seatIndex, 5_000);
            total += 5_000;
            away.delete(userId);
            rejoins += 1;
          }
        }
        check();
        if (t.dealableSeatCount() < 2) {
          expect(() => t.startHand(), ctx()).toThrow();
          for (const s of t.seats) if (s.userId) t.setSittingOut(s.userId, false);
          continue;
        }

        const owing = new Map(
          t.seats.filter((s) => s.userId).map((s) => [s.index, t.missedBlindsOwed(s.userId!)]),
        );
        const startStacks = t.seats.map((s) => s.stack);
        const planned = t.dealableSeatCount();
        // Fewer than two players who owe nothing: debts are dropped (nobody to dodge).
        const forgiven =
          t.seats.filter(
            (s) => s.userId && s.stack > 0 && !s.sittingOutNextHand && !owing.get(s.index),
          ).length < 2;
        t.startHand();
        hands += 1;
        expect(dealt(t).length, ctx()).toBe(planned);
        // Dead button (E3): the small blind seat may be empty or not dealt in.
        const sbSeat = t.smallBlindPosition;
        const bbSeat = t.bigBlindPosition;
        expect(dealt(t), ctx()).toContain(bbSeat);
        for (const i of dealt(t)) {
          const seat = t.seats[i]!;
          // Everyone dealt in is square again.
          expect(seat.missedBigBlind || seat.missedSmallBlind, ctx()).toBe(false);
          if (!t.handInProgress) continue; // all-in on the blinds: already settled
          const owed = owing.get(i) ?? 0;
          const put = seat.committedThisHand;
          if (i === sbSeat) expect(put, ctx()).toBe(Math.min(SB, startStacks[i]!));
          else if (i === bbSeat) expect(put, ctx()).toBe(Math.min(BB, startStacks[i]!));
          else if (owed > 0 && !forgiven) {
            // Came back between the blinds: paid everything it owed.
            expect(put, ctx()).toBe(Math.min(owed, startStacks[i]!));
            posts += 1;
          } else expect(put, ctx()).toBe(0);
          if (i === bbSeat && owed > 0 && !forgiven) waits += 1;
        }
        check();

        for (let steps = 0; t.handInProgress; steps++) {
          if (steps > 300) throw new Error(`hand does not end ${ctx()}`);
          if (t.awaitingAdvance) {
            t.continueRunout();
            check();
            continue;
          }
          const seat = t.seats[t.currentTurn]!;
          const st = t.getState();
          const r = rand();
          if (r < 0.03) {
            gone += t.standUp(seat.userId!);
            away.set(seat.userId!, seat.index);
          } else if (st.canRaise && r < 0.3) {
            const hi =
              st.maxRaiseTo === null
                ? seat.committedThisStreet + seat.stack
                : Math.min(seat.committedThisStreet + seat.stack, st.maxRaiseTo);
            act(t, A.RAISE, st.minRaiseTo! + ri(hi - st.minRaiseTo! + 1));
          } else if (t.amountToCall(seat.userId!) > 0 && r < 0.5) act(t, A.FOLD);
          else act(t, A.CALL);
          check();
        }
        check(); // counts the rake of the hand that just ended on its own …
        rakeSum += t.lastRake; // … then it is booked
        t.lastRake = 0;
      }
    }
    if (process.env.FUZZ_STATS) console.log({ hands, posts, waits, rejoins });
    // The run really exercised the rule.
    expect(hands).toBeGreaterThan(3_000);
    expect(posts).toBeGreaterThan(100);
    expect(waits).toBeGreaterThan(100);
    expect(rejoins).toBeGreaterThan(100);
  });
});
