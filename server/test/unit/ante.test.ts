/**
 * Antes (Sprint 29): posted by every dealt-in player before the blinds,
 * straight into the pot; they count toward the pots a player can win, never
 * toward the street bet; a short stack goes all-in on the ante.
 */
import { describe, expect, it } from 'vitest';

import { computeRake, PlayerActionType as A, PokerTable, SeatStatus } from '../../src/poker';

function table(stacks: number[], ante: number, rakeBps = 0): PokerTable {
  const t = new PokerTable({
    tableId: 't-ante',
    smallBlind: 100,
    bigBlind: 200,
    ante,
    maxSeats: stacks.length,
    rakeBps,
    rakeCap: 0,
  });
  stacks.forEach((s, i) => t.sitDown(`p${i}`, i, s));
  t.startHand();
  return t;
}

const toAct = (t: PokerTable): string => t.seats[t.currentTurn]!.userId!;
const total = (t: PokerTable): number => t.seats.reduce((s, x) => s + x.stack, 0) + t.pot;

describe('antes', () => {
  it('every player antes before the blinds; the ante is not part of the street bet', () => {
    const t = table([10_000, 10_000, 10_000], 25);
    const log = t.handLog!;
    // 3-handed: button 0, SB 1, BB 2. Antes go clockwise from left of the button.
    expect(log.actions.map((a) => [a.type, a.seatIndex, a.amountCents, a.potAfterCents])).toEqual([
      ['POST_ANTE', 1, 25, 25],
      ['POST_ANTE', 2, 25, 50],
      ['POST_ANTE', 0, 25, 75],
      ['POST_SB', 1, 100, 175],
      ['POST_BB', 2, 200, 375],
    ]);
    expect(t.pot).toBe(375);
    expect(t.currentBet).toBe(200);
    expect(t.seats.map((s) => s.committedThisStreet)).toEqual([0, 100, 200]);
    expect(t.seats.map((s) => s.committedThisHand)).toEqual([25, 125, 225]);
    // The button still owes exactly the big blind to call.
    expect(t.amountToCall('p0')).toBe(200);
    expect(total(t)).toBe(30_000);
  });

  it('a stack smaller than the ante goes all-in on the ante and can still win that pot', () => {
    // Seat 1 (the small blind) has only 10 cents: all-in on the ante, posts no blind.
    const t = table([10_000, 10, 10_000], 25);
    expect(t.seats[1]!.status).toBe(SeatStatus.ALL_IN);
    expect(t.seats[1]!.stack).toBe(0);
    expect(t.seats[1]!.committedThisHand).toBe(10);
    expect(t.handLog!.actions.filter((a) => a.seatIndex === 1).map((a) => a.type)).toEqual(['POST_ANTE']);
    expect(total(t)).toBe(20_010);

    // Play it down: both others check/call to showdown.
    for (let guard = 0; guard < 50 && t.handInProgress; guard++) {
      const u = toAct(t);
      t.playerAction(u, t.amountToCall(u) > 0 ? A.CALL : A.CHECK);
    }
    const result = t.lastSettlement!;
    // The all-in player is eligible for the main pot: 10 from each of the 3.
    const main = result.awards[0]!;
    expect(main.amount).toBe(30);
    expect(main.eligibleSeatIndexes).toContain(1);
    // Conservation to the cent (no rake configured).
    expect(t.seats.reduce((s, x) => s + x.stack, 0)).toBe(20_010);
  });

  it('antes count toward the rake under the same rule (floor, cap)', () => {
    const t = table([10_000, 10_000], 50, 500);
    // Heads-up: button posts SB. Both antes (100) + blinds (300) = 400 preflop.
    expect(t.pot).toBe(400);
    for (let guard = 0; guard < 50 && t.handInProgress; guard++) {
      const u = toAct(t);
      t.playerAction(u, t.amountToCall(u) > 0 ? A.CALL : A.CHECK);
    }
    // Called to 200 each + 50 ante each = 500 pot, 5% = 25.
    expect(t.lastRake).toBe(computeRake(500, 5, 200, 500, 0));
    expect(t.lastRake).toBe(25);
    expect(t.seats.reduce((s, x) => s + x.stack, 0) + t.lastRake).toBe(20_000);
  });

  it('rejects a fractional or negative ante', () => {
    const mk = (ante: number) => () =>
      new PokerTable({ smallBlind: 1, bigBlind: 2, ante });
    expect(mk(0.5)).toThrow();
    expect(mk(-1)).toThrow();
    expect(() => new PokerTable({ smallBlind: 1, bigBlind: 2, ante: 0 })).not.toThrow();
  });
});
