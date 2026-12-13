import { describe, expect, it } from 'vitest';

import { PlayerActionType as A, PokerActionError, PokerTable } from '../../src/poker';

/** 3 players: p0 button, p1 SB, p2 BB; first to act preflop = p0 (UTG/button). */
function make(holeCards: number, stacks = [1_000_000, 1_000_000, 1_000_000], potLimit?: boolean) {
  const t = new PokerTable({
    smallBlind: 5_000,
    bigBlind: 10_000,
    maxSeats: 3,
    holeCardsPerPlayer: holeCards,
    potLimit,
    rakePercent: 0,
    rakeCap: 0,
  });
  stacks.forEach((s, i) => t.sitDown(`p${i}`, i, s));
  t.startHand();
  return t;
}

const actor = (t: PokerTable) => t.seats[t.currentTurn]!.userId!;

function raiseError(fn: () => unknown): PokerActionError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PokerActionError);
    return e as PokerActionError;
  }
  throw new Error('expected a pot-limit rejection');
}

describe('pot-limit (PLO) raise cap', () => {
  it('preflop max = currentBet + pot after calling', () => {
    const t = make(4);
    // pot = 15_000 (blinds), bet 10_000, UTG owes 10_000 ⇒ 10_000 + 15_000 + 10_000
    expect(t.pot).toBe(15_000);
    expect(t.maxRaiseTo()).toBe(35_000);
    expect(t.getState().maxRaiseTo).toBe(35_000);
    expect(t.getState().potLimit).toBe(true);
  });

  it('rejects an over-cap raise (and an all-in shove deeper than the cap) with a code', () => {
    const t = make(4);
    const e = raiseError(() => t.playerAction(actor(t), A.RAISE, 1_000_000));
    expect(e.code).toBe('RAISE_ABOVE_POT_LIMIT');
    expect(e.message).toContain('35000');
    // state untouched; the exact cap is accepted
    expect(t.currentBet).toBe(10_000);
    t.playerAction(actor(t), A.RAISE, 35_000);
    expect(t.currentBet).toBe(35_000);
  });

  it('postflop max after a bet: currentBet + pot + amountToCall', () => {
    const t = make(4);
    while (t.communityCards.length < 3) {
      const u = actor(t);
      t.playerAction(u, t.amountToCall(u) > 0 ? A.CALL : A.CHECK);
    }
    expect(t.pot).toBe(30_000);
    expect(t.maxRaiseTo()).toBe(30_000); // nothing to call: pot-size bet
    t.playerAction(actor(t), A.RAISE, 30_000); // pot bet
    // pot 60_000, bet 30_000, next owes 30_000 ⇒ 30_000 + 60_000 + 30_000
    expect(t.pot).toBe(60_000);
    expect(t.maxRaiseTo()).toBe(120_000);
    expect(raiseError(() => t.playerAction(actor(t), A.RAISE, 120_001)).code).toBe(
      'RAISE_ABOVE_POT_LIMIT',
    );
    t.playerAction(actor(t), A.RAISE, 120_000);
    expect(t.currentBet).toBe(120_000);
  });

  it('allows a short-stack all-in that fits under the cap', () => {
    const t = make(4, [20_000, 1_000_000, 1_000_000]);
    // p0 acts first with 20_000 total; cap 35_000 ⇒ shoving 20_000 (even asking for more) is legal
    t.playerAction(actor(t), A.RAISE, 999_999);
    const p0 = t.seats[0]!;
    expect(p0.stack).toBe(0);
    expect(t.currentBet).toBe(20_000);
  });

  it('rejects an all-in whose stack exceeds the cap', () => {
    const t = make(4, [36_000, 1_000_000, 1_000_000]);
    expect(raiseError(() => t.playerAction(actor(t), A.RAISE, 36_000)).code).toBe(
      'RAISE_ABOVE_POT_LIMIT',
    );
  });

  it('no-limit hold\'em is unaffected', () => {
    const t = make(2);
    expect(t.potLimit).toBe(false);
    expect(t.maxRaiseTo()).toBeNull();
    expect(t.getState().maxRaiseTo).toBeNull();
    t.playerAction(actor(t), A.RAISE, 1_000_000);
    expect(t.seats[0]!.stack).toBe(0);
    expect(t.currentBet).toBe(1_000_000);
  });

  it('potLimit can be forced on for hold\'em or off for Omaha', () => {
    expect(make(2, undefined, true).maxRaiseTo()).toBe(35_000);
    expect(make(4, undefined, false).maxRaiseTo()).toBeNull();
  });
});
