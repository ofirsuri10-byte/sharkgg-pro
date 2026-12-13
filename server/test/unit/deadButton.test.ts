/**
 * Audit E3 — the dead button rule. The big blind moves forward one player
 * every hand; the small blind is the seat that was the big blind and the
 * button the seat that was the small blind, whether or not anybody still
 * plays there. Covers the audit's run, a player leaving from each position,
 * several leaving at once, heads-up transitions, new players, the missed
 * blind rule (E1) on top of it, and a fuzz that checks after every hand that
 * nobody skips a big blind or pays it twice in a row and that every chip is
 * accounted for.
 */
import { describe, expect, it } from 'vitest';

import { type PokerTable, SeatStatus } from '../../src/poker';
import { A, act, chipsOnTable, mulberry32, seededShuffle, tableWith } from './engineTestKit';

const SB = 50;
const BB = 100;
const STACK = 100_000;

const dealt = (t: PokerTable): number[] =>
  t.seats.filter((s) => s.holeCards.length > 0).map((s) => s.index);

/** [button, small blind, big blind] seat of the hand that was just dealt. */
const spots = (t: PokerTable): number[] => [
  t.dealerButtonPosition,
  t.smallBlindPosition,
  t.bigBlindPosition,
];

/** Blind chips each seat posted in the hand that was just dealt. */
function posted(t: PokerTable): number[] {
  const out = t.seats.map(() => 0);
  for (const a of t.handLog?.actions ?? []) {
    if (a.seatIndex === null) continue;
    if (a.type === 'POST_SB' || a.type === 'POST_BB') out[a.seatIndex]! += a.amountCents;
  }
  return out;
}

function foldOut(t: PokerTable): void {
  for (let guard = 0; t.handInProgress; guard++) {
    if (guard > 50) throw new Error('hand does not end');
    act(t, A.FOLD);
  }
}

/** Deal a hand, return its positions + posts, fold it out. */
function hand(t: PokerTable): { spots: number[]; posted: number[]; dealt: number[]; turn: number } {
  t.startHand();
  const out = { spots: spots(t), posted: posted(t), dealt: dealt(t), turn: t.currentTurn };
  foldOut(t);
  return out;
}

const table = (players: number): PokerTable =>
  tableWith(Array.from({ length: players }, () => STACK));

describe('E3 — the audit scenario: 4 players, the small blind leaves', () => {
  it('the button goes dead on the empty seat and the last big blind posts the small blind', () => {
    const t = table(4);
    let total = chipsOnTable(t);
    expect(hand(t)).toMatchObject({ spots: [0, 1, 2], posted: [0, SB, BB, 0] });

    total -= t.standUp('u1'); // the small blind leaves between hands

    // Was: button jumped to seat 2 and seat 2 never posted the small blind.
    const next = hand(t);
    expect(next.spots).toEqual([1, 2, 3]); // button on the empty seat 1
    expect(next.posted).toEqual([0, 0, SB, BB]);
    expect(next.dealt).toEqual([0, 2, 3]);
    expect(next.turn).toBe(0); // first to act: left of the big blind

    // From here it is an ordinary 3-handed table.
    expect(hand(t)).toMatchObject({ spots: [2, 3, 0], posted: [BB, 0, 0, SB] });
    expect(hand(t)).toMatchObject({ spots: [3, 0, 2], posted: [SB, 0, BB, 0] });
    expect(chipsOnTable(t)).toBe(total);
  });

  it('with the button on an empty seat the first live seat after it acts first after the flop', () => {
    const t = table(4);
    hand(t);
    t.standUp('u1');
    t.startHand(); // button on empty seat 1, SB 2, BB 3
    act(t, A.CALL); // seat 0
    act(t, A.CALL); // seat 2
    act(t, A.CHECK); // seat 3
    expect(t.communityCards).toHaveLength(3);
    expect(t.currentTurn).toBe(2);
  });
});

describe('E3 — a player leaving from each position (5-handed)', () => {
  // Hand 1: button 0, SB 1, BB 2.
  it('the button leaves: nothing is dead, everybody moves up one', () => {
    const t = table(5);
    hand(t);
    t.standUp('u0');
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, SB, BB, 0] });
    expect(hand(t)).toMatchObject({ spots: [2, 3, 4], posted: [0, 0, 0, SB, BB] });
    expect(hand(t)).toMatchObject({ spots: [3, 4, 1], posted: [0, BB, 0, 0, SB] });
  });

  it('the small blind leaves: dead button next hand', () => {
    const t = table(5);
    hand(t);
    t.standUp('u1');
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, SB, BB, 0], dealt: [0, 2, 3, 4] });
    expect(hand(t)).toMatchObject({ spots: [2, 3, 4], posted: [0, 0, 0, SB, BB] });
    expect(hand(t)).toMatchObject({ spots: [3, 4, 0], posted: [BB, 0, 0, 0, SB] });
  });

  it('the big blind leaves: dead small blind, then dead button', () => {
    const t = table(5);
    hand(t);
    t.standUp('u2');
    // Nobody posts the small blind; the big blind still moves on one player.
    const second = hand(t);
    expect(second).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, 0, BB, 0], dealt: [0, 1, 3, 4] });
    expect(second.turn).toBe(4);
    expect(hand(t)).toMatchObject({ spots: [2, 3, 4], posted: [0, 0, 0, SB, BB] });
    expect(hand(t)).toMatchObject({ spots: [3, 4, 0], posted: [BB, 0, 0, 0, SB] });
  });

  it('a dead small blind hand is one bet: the pot is just the big blind', () => {
    const t = table(5);
    const total = chipsOnTable(t);
    hand(t);
    const left = t.standUp('u2');
    const s = t.startHand();
    expect(s.pot).toBe(BB);
    expect(s.totalPot).toBe(BB);
    expect(s.currentBet).toBe(BB);
    foldOut(t);
    expect(chipsOnTable(t) + left).toBe(total);
  });
});

describe('E3 — several players leaving at once', () => {
  it('small and big blind both leave: dead button and dead small blind together', () => {
    const t = table(6);
    let total = chipsOnTable(t);
    hand(t); // button 0, SB 1, BB 2
    total -= t.standUp('u1');
    total -= t.standUp('u2');
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, 0, BB, 0, 0], dealt: [0, 3, 4, 5] });
    expect(hand(t)).toMatchObject({ spots: [2, 3, 4], posted: [0, 0, 0, SB, BB, 0] });
    expect(hand(t)).toMatchObject({ spots: [3, 4, 5], posted: [0, 0, 0, 0, SB, BB] });
    expect(hand(t)).toMatchObject({ spots: [4, 5, 0], posted: [BB, 0, 0, 0, 0, SB] });
    expect(chipsOnTable(t)).toBe(total);
  });

  it('button, small blind and the next big blind leave: the big blind goes to the next player left', () => {
    const t = table(6);
    hand(t); // button 0, SB 1, BB 2
    t.standUp('u0');
    t.standUp('u1');
    t.standUp('u3'); // would have been the big blind
    expect(hand(t)).toMatchObject({ spots: [1, 2, 4], posted: [0, 0, SB, 0, BB, 0], dealt: [2, 4, 5] });
    expect(hand(t)).toMatchObject({ spots: [2, 4, 5], posted: [0, 0, 0, 0, SB, BB] });
  });

  it('everybody but two leaves: straight to heads-up', () => {
    const t = table(6);
    hand(t); // button 0, SB 1, BB 2
    for (const u of ['u0', 'u1', 'u2', 'u4']) t.standUp(u);
    // Seat 3 is the next big blind; seat 5 is the button and posts the small blind.
    expect(hand(t)).toMatchObject({ spots: [5, 5, 3], posted: [0, 0, 0, BB, 0, SB], turn: 5 });
    expect(hand(t)).toMatchObject({ spots: [3, 3, 5], posted: [0, 0, 0, SB, 0, BB], turn: 3 });
  });
});

describe('E3 — heads-up transitions', () => {
  // 3-handed, hand 1: button 0, SB 1, BB 2.
  it('3 → 2, the button leaves: the last big blind is the button and posts the small blind', () => {
    const t = table(3);
    hand(t);
    t.standUp('u0');
    expect(hand(t)).toMatchObject({ spots: [2, 2, 1], posted: [0, BB, SB], turn: 2 });
    expect(hand(t)).toMatchObject({ spots: [1, 1, 2], posted: [0, SB, BB] });
  });

  it('3 → 2, the small blind leaves: same — big blind to the player who was due', () => {
    const t = table(3);
    hand(t);
    t.standUp('u1');
    expect(hand(t)).toMatchObject({ spots: [2, 2, 0], posted: [BB, 0, SB] });
    expect(hand(t)).toMatchObject({ spots: [0, 0, 2], posted: [SB, 0, BB] });
  });

  it('3 → 2, the big blind leaves: the big blind still moves on, never a dead blind heads-up', () => {
    const t = table(3);
    hand(t);
    t.standUp('u2');
    expect(hand(t)).toMatchObject({ spots: [1, 1, 0], posted: [BB, SB, 0] });
    expect(hand(t)).toMatchObject({ spots: [0, 0, 1], posted: [SB, BB, 0] });
  });

  it('2 → 3, the newcomer is next for the big blind: dealt in at once as the big blind', () => {
    const t = table(3);
    hand(t);
    t.standUp('u1');
    hand(t); // heads-up: button + SB 2, BB 0
    t.sitDown('x', 1, STACK);
    expect(hand(t)).toMatchObject({ spots: [2, 0, 1], posted: [SB, BB, 0], dealt: [0, 1, 2] });
    expect(hand(t)).toMatchObject({ spots: [0, 1, 2], posted: [0, SB, BB] });
  });

  it('2 → 3, the newcomer sits between the button and the big blind: waits one hand, free', () => {
    const t = table(3);
    hand(t);
    t.standUp('u1');
    hand(t); // button + SB 2, BB 0
    hand(t); // button + SB 0, BB 2
    t.sitDown('x', 1, STACK);
    // Seat 0 is due the big blind; seat 1 would have to come in between the
    // button and the blinds — one more heads-up hand.
    expect(hand(t)).toMatchObject({ spots: [2, 2, 0], posted: [BB, 0, SB], dealt: [0, 2] });
    expect(t.seats[1]).toMatchObject({
      status: SeatStatus.SITTING_OUT,
      missedBigBlind: false,
      missedSmallBlind: false,
      stack: STACK,
    });
    expect(hand(t)).toMatchObject({ spots: [2, 0, 1], posted: [SB, BB, 0], dealt: [0, 1, 2] });
    expect(hand(t)).toMatchObject({ spots: [0, 1, 2], posted: [0, SB, BB] });
  });

  it('heads-up, no changes: the blinds simply alternate', () => {
    const t = table(2);
    expect(hand(t)).toMatchObject({ spots: [0, 0, 1], posted: [SB, BB] });
    expect(hand(t)).toMatchObject({ spots: [1, 1, 0], posted: [BB, SB] });
    expect(hand(t)).toMatchObject({ spots: [0, 0, 1], posted: [SB, BB] });
  });

  it('heads-up, one leaves and a new player takes any seat: play resumes with two', () => {
    const t = tableWith([STACK, STACK, 0, 0].slice(0, 2), { maxSeats: 4 });
    hand(t); // button + SB 0, BB 1
    t.standUp('u1');
    expect(() => t.startHand()).toThrow(/at least 2/);
    t.sitDown('x', 3, STACK);
    const next = hand(t);
    expect(next.dealt).toEqual([0, 3]);
    expect(next.posted[0]! + next.posted[3]!).toBe(SB + BB);
  });
});

describe('E3 — new players', () => {
  it('a newcomer behind the button is dealt in at once and owes nothing', () => {
    const t = tableWith([STACK, STACK, STACK, STACK], { maxSeats: 6 });
    hand(t); // button 0, SB 1, BB 2
    t.sitDown('x', 5, STACK);
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, SB, BB, 0, 0], dealt: [0, 1, 2, 3, 5] });
  });

  it('a newcomer who is next after the big blind is the big blind', () => {
    const t = tableWith([STACK, STACK, STACK], { maxSeats: 6 });
    t.sitDown('far', 5, STACK);
    hand(t); // button 0, SB 1, BB 2
    t.sitDown('x', 3, STACK);
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, SB, BB, 0, 0] });
  });

  it('a newcomer between the button and the small blind waits for the button to pass, uncharged', () => {
    const t = tableWith([STACK, STACK, STACK], { maxSeats: 6 });
    t.sitDown('far', 4, STACK);
    hand(t); // button 0, SB 1, BB 2
    hand(t); // button 1, SB 2, BB 4
    t.sitDown('x', 3, STACK); // between the next button (2) and small blind (4)
    const waited = hand(t);
    expect(waited).toMatchObject({ spots: [2, 4, 0], dealt: [0, 1, 2, 4] });
    expect(t.seats[3]).toMatchObject({ missedBigBlind: false, missedSmallBlind: false });
    expect(t.missedBlindsOwed('x')).toBe(0);
    // The button has passed: in, for free, and the big blind reaches it in turn.
    expect(hand(t)).toMatchObject({ spots: [4, 0, 1], dealt: [0, 1, 2, 3, 4] });
    expect(hand(t)).toMatchObject({ spots: [0, 1, 2] });
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, SB, BB, 0, 0] });
  });

  it('a newcomer taking the seat the big blind just left posts the small blind there', () => {
    const t = table(5);
    hand(t); // button 0, SB 1, BB 2
    t.standUp('u2');
    t.sitDown('x', 2, STACK);
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, SB, BB, 0] });
  });
});

describe('E3 — together with the missed blind rule (E1)', () => {
  it('sitting out on your small blind leaves it dead and owed; never back in on the button', () => {
    const t = table(6);
    const total = chipsOnTable(t);
    hand(t); // button 0, SB 1, BB 2
    t.setSittingOut('u2', true); // just paid the big blind, skips the small one
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, 0, BB, 0, 0] });
    expect(t.seats[2]).toMatchObject({ missedSmallBlind: true, missedBigBlind: false });

    t.setSittingOut('u2', false);
    t.setMissedBlindChoice('u2', 'POST');
    // Seat 2 is the button seat this hand: it waits, the button is dead.
    expect(hand(t)).toMatchObject({ spots: [2, 3, 4], dealt: [0, 1, 3, 4, 5] });
    // The button has passed: in, posting the small blind it skipped (dead).
    t.startHand();
    expect(spots(t)).toEqual([3, 4, 5]);
    expect(dealt(t)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(t.seats[2]).toMatchObject({ deadThisHand: SB, committedThisStreet: 0 });
    foldOut(t);
    expect(chipsOnTable(t)).toBe(total);
  });

  it('sitting out on your big blind: it moves on to the next player and is owed', () => {
    const t = table(6);
    hand(t); // button 0, SB 1, BB 2
    t.setSittingOut('u3', true);
    expect(hand(t)).toMatchObject({ spots: [1, 2, 4], posted: [0, 0, SB, 0, BB, 0] });
    expect(t.seats[3]).toMatchObject({ missedBigBlind: true, missedSmallBlind: false });
    expect(hand(t)).toMatchObject({ spots: [2, 4, 5], posted: [0, 0, 0, 0, SB, BB] });
    expect(t.seats[3]).toMatchObject({ missedBigBlind: true, missedSmallBlind: true });

    // Back, posting: behind the button now, so in at once with both blinds.
    t.setSittingOut('u3', false);
    t.setMissedBlindChoice('u3', 'POST');
    expect(hand(t)).toMatchObject({ spots: [4, 5, 0], posted: [BB, 0, 0, BB + SB, 0, SB] });
  });

  it('waiting for the big blind: comes in exactly when it reaches the seat', () => {
    const t = table(6);
    hand(t); // button 0, SB 1, BB 2
    t.setSittingOut('u3', true);
    hand(t); // BB 4 — seat 3 missed it
    t.setSittingOut('u3', false);
    t.setMissedBlindChoice('u3', 'WAIT');
    for (const bb of [5, 0, 1, 2]) {
      const h = hand(t);
      expect(h.spots[2]).toBe(bb);
      expect(h.dealt).not.toContain(3);
    }
    expect(hand(t)).toMatchObject({ spots: [1, 2, 3], posted: [0, 0, SB, BB, 0, 0] });
    expect(t.missedBlindsOwed('u3')).toBe(0);
  });

  it('3-handed, the big blind sits out the next hand: it owes the small blind it skipped, not a second big blind', () => {
    const t = table(3);
    hand(t); // button 0, SB 1, BB 2
    t.setSittingOut('u2', true);
    expect(hand(t)).toMatchObject({ spots: [1, 1, 0], posted: [BB, SB, 0] }); // heads-up
    expect(t.seats[2]).toMatchObject({ missedSmallBlind: true, missedBigBlind: false });
    // Back without posting: in again when the big blind comes round to it.
    t.setSittingOut('u2', false);
    expect(hand(t)).toMatchObject({ spots: [0, 0, 1], dealt: [0, 1] });
    expect(hand(t)).toMatchObject({ spots: [0, 1, 2], posted: [0, SB, BB], dealt: [0, 1, 2] });
    expect(t.missedBlindsOwed('u2')).toBe(0);
  });

  it('standing up as the next small blind and sitting back down is not free', () => {
    const t = table(6);
    hand(t); // button 0, SB 1, BB 2
    t.standUp('u2');
    hand(t); // dead small blind on the empty seat 2
    t.sitDown('u2', 2, STACK);
    expect(t.missedBlindsOwed('u2')).toBe(SB);
  });

  it('the audit run with a dodger: honest players still pay one big blind per orbit', () => {
    const t = table(4);
    const paid = [0, 0, 0, 0];
    for (let h = 0; h < 200; h++) {
      // u3 sits out whenever a blind is about to reach it, and back in after.
      const next = (t.bigBlindPosition + 1) % 4;
      const dodge = h > 0 && (next === 3 || t.bigBlindPosition === 3);
      t.setSittingOut('u3', dodge);
      const out = hand(t);
      out.posted.forEach((p, i) => (paid[i]! += p));
    }
    // Three honest players share the blinds evenly; the dodger got nothing free.
    expect(Math.max(paid[0]!, paid[1]!, paid[2]!) - Math.min(paid[0]!, paid[1]!, paid[2]!)).toBeLessThanOrEqual(
      SB + BB,
    );
    expect(t.missedBlindsOwed('u3')).toBeGreaterThan(0);
  });
});

describe('E3 — fuzz: nobody skips or repeats a big blind, chips always balance', () => {
  it('random leaves, joins, sit-outs and returns over thousands of hands', () => {
    let hands = 0;
    let deadButtons = 0;
    let deadSmallBlinds = 0;
    let headsUpHands = 0;
    let waitedForButton = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const rand = mulberry32(seed * 7919);
      const ri = (k: number): number => Math.floor(rand() * k);
      const n = 3 + ri(7); // 3–9 seats
      const honest = 1 + ri(Math.min(3, n - 1)); // seats 0…honest-1 never leave or sit out
      const paced = seed % 2 === 0;
      const t = tableWith(
        Array.from({ length: n }, () => 500_000 + ri(20_000)),
        { rakePercent: seed % 3 === 0 ? 5 : 0, rakeCap: 0, pacedRunout: paced, shuffle: seededShuffle(rand) },
      );
      let total = chipsOnTable(t);
      let gone = 0;
      let rakeSum = 0;
      let uid = 0;
      let rakeBooked = true; // the last hand's rake is already in `rakeSum`
      const ctx = (): string => `seed=${seed} hand=${t.handNumber}`;
      const check = (): void => {
        const pendingRake = t.handInProgress || rakeBooked ? 0 : t.lastRake;
        if (chipsOnTable(t) + gone + rakeSum + pendingRake !== total) {
          throw new Error(`chips not conserved ${ctx()}`);
        }
        for (const s of t.seats) {
          if (s.stack < 0 || !Number.isInteger(s.stack)) throw new Error(`bad stack ${ctx()}`);
        }
      };
      const bigBlinds = new Map<string, number>(); // honest players: big blinds posted
      let lastBig: { seat: number; userId: string } | null = null;

      for (let h = 0; h < 50; h++) {
        // ---- between hands ----
        for (const s of t.seats) {
          if (s.index < honest) {
            if (s.stack < 10_000) {
              s.stack += 500_000;
              total += 500_000;
            }
            continue;
          }
          if (s.userId === null) {
            if (rand() < 0.25) {
              t.sitDown(`n${seed}_${uid++}`, s.index, 20_000);
              total += 20_000;
            }
            continue;
          }
          const r = rand();
          if (s.stack === 0 || r < 0.12) gone += t.standUp(s.userId);
          else if (r < 0.24) t.setSittingOut(s.userId, !s.sittingOutNextHand);
          else if (t.missedBlindsOwed(s.userId) > 0 && r < 0.6) {
            t.setMissedBlindChoice(s.userId, r < 0.45 ? 'POST' : 'WAIT');
          }
        }
        check();
        const willing = t.seats.filter((s) => s.userId !== null && s.stack > 0 && !s.sittingOutNextHand);
        if (willing.length < 2) {
          expect(t.dealableSeatCount(), ctx()).toBeLessThan(2);
          expect(() => t.startHand(), ctx()).toThrow();
          continue;
        }
        const square = willing.filter((s) => t.missedBlindsOwed(s.userId!) === 0).map((s) => s.index);
        const users = t.seats.map((s) => s.userId);
        const stacks = t.seats.map((s) => s.stack);
        const prev = { button: t.dealerButtonPosition, small: t.smallBlindPosition, big: t.bigBlindPosition };
        const planned = t.dealableSeatCount();

        // ---- deal ----
        rakeBooked = false;
        t.startHand();
        hands += 1;
        const [button, small, big] = spots(t) as [number, number, number];
        const inHand = dealt(t);
        const blind = posted(t);
        const ahead = (from: number, to: number): number => (to - from + n) % n;
        expect(inHand.length, ctx()).toBe(planned);
        expect(inHand.length, ctx()).toBeGreaterThanOrEqual(2);
        expect(inHand, ctx()).toContain(big);

        // The big blind always posts, and it is a different player from last hand.
        if (t.handInProgress) expect(t.seats[big]!.committedThisHand, ctx()).toBeGreaterThan(0);
        expect(blind[big]!, ctx()).toBeGreaterThanOrEqual(Math.min(BB, stacks[big]!));
        if (lastBig) {
          expect(big, ctx()).not.toBe(lastBig.seat);
          expect(users[big], ctx()).not.toBe(lastBig.userId);
        }
        // Nobody who wanted to play was passed by the big blind.
        if (prev.big >= 0) {
          for (const s of willing) {
            // (the last big blind's own seat is a full lap away, not zero)
            if ((ahead(prev.big, s.index) || n) < (ahead(prev.big, big) || n)) {
              throw new Error(`seat ${s.index} skipped the big blind ${ctx()}`);
            }
          }
        }
        // Last hand's big blind, still in the same seat and dealt in, is the small blind.
        if (lastBig && users[lastBig.seat] === lastBig.userId && inHand.includes(lastBig.seat)) {
          expect(small, ctx()).toBe(lastBig.seat);
          expect(blind[small]!, ctx()).toBe(Math.min(SB, stacks[small]!));
        }
        if (inHand.length === 2) {
          headsUpHands += 1;
          expect(button, ctx()).toBe(small);
          expect(inHand, ctx()).toContain(small);
          expect(t.currentTurn === small || !t.handInProgress || t.awaitingAdvance || t.currentTurn === big, ctx()).toBe(true);
        } else if (prev.big >= 0) {
          // Three or more: the button and small blind follow last hand's blinds.
          expect([button, small], ctx()).toEqual([prev.small, prev.big]);
          expect(new Set([button, small, big]).size, ctx()).toBe(3);
          expect(ahead(button, small), ctx()).toBeLessThan(ahead(button, big));
          if (!inHand.includes(button)) deadButtons += 1;
          if (!inHand.includes(small)) {
            deadSmallBlinds += 1;
            expect(blind[small], ctx()).toBe(0);
          }
          // Nobody is dealt in between the button and the big blind but the small blind.
          for (const i of inHand) {
            if (i !== small && i !== button && ahead(button, i) < ahead(button, big)) {
              throw new Error(`seat ${i} dealt in between the button and the blinds ${ctx()}`);
            }
          }
        }
        // A player who owes nothing either plays or waits free of charge.
        for (const i of square) {
          if (inHand.includes(i)) continue;
          waitedForButton += 1;
          expect(t.missedBlindsOwed(users[i]!), ctx()).toBe(0);
        }
        // Honest players are in every hand and only ever post their own blinds.
        for (let i = 0; i < honest; i++) {
          if (h > 0 || inHand.includes(i)) expect(inHand, ctx()).toContain(i);
          if (i !== small && i !== big) expect(blind[i], ctx()).toBe(0);
          if (i === big) bigBlinds.set(users[i]!, (bigBlinds.get(users[i]!) ?? 0) + 1);
        }
        lastBig = { seat: big, userId: users[big]! };
        check();

        // ---- play it out at random ----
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
          if (r < 0.02 && seat.index >= honest) gone += t.standUp(seat.userId!);
          else if (r < 0.5) act(t, A.FOLD);
          else if (st.canRaise && r < 0.6 && typeof st.minRaiseTo === 'number') {
            const cap = seat.committedThisStreet + seat.stack;
            act(t, A.RAISE, Math.min(cap, Math.max(st.minRaiseTo, st.currentBet + BB)));
          } else act(t, t.amountToCall(seat.userId!) > 0 ? A.CALL : A.CHECK);
          check();
        }
        rakeSum += t.lastRake;
        rakeBooked = true;
        check();
      }

      // The big blind goes round the players in turn: over any stretch, two
      // players who were there for all of it are never more than one apart.
      const counts = [...bigBlinds.values()];
      if (counts.length === honest && honest > 1) {
        expect(Math.max(...counts) - Math.min(...counts), `seed=${seed}`).toBeLessThanOrEqual(1);
      }
    }
    expect(hands).toBeGreaterThan(5_000);
    expect(deadButtons).toBeGreaterThan(200);
    expect(deadSmallBlinds).toBeGreaterThan(200);
    expect(headsUpHands).toBeGreaterThan(200);
    expect(waitedForButton).toBeGreaterThan(50);
  });
});
