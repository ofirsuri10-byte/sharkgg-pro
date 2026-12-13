/**
 * Audit E2 — a stale action must never land on a newer decision.
 *
 * Every turn the engine hands out has its own `turnSeq`. An action that names
 * a `turnSeq` is applied only while that exact turn is still open.
 */
import { describe, expect, it } from 'vitest';

import { PokerActionError } from '../../src/poker';
import { A, stacksOf, tableWith } from './engineTestKit';

/** Heads-up, 100.00 each, blinds 0.50 / 1.00. Seat 0 or 1 is to act preflop. */
function headsUp() {
  const t = tableWith([10_000, 10_000]);
  t.startHand();
  return t;
}
const actor = (t: ReturnType<typeof headsUp>) => t.seats[t.currentTurn]!.userId!;

function refusalCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PokerActionError);
    return (err as PokerActionError).code;
  }
  throw new Error('expected the action to be refused');
}

describe('stale actions (audit E2)', () => {
  it('the state carries the turn id, and it changes with every new decision', () => {
    const t = headsUp();
    const first = t.getState().turnSeq;
    expect(first).toBe(t.turnSeq);
    t.playerAction(actor(t), A.CALL, 0, first);
    expect(t.getState().turnSeq).toBe(first + 1);
  });

  it('a duplicate CALL after the opponent goes all-in is refused and moves no chips', () => {
    const t = headsUp();
    const hero = actor(t);
    const heroSeat = t.seats[t.currentTurn]!.index;
    const seq = t.turnSeq;

    // Hero calls the small bet…
    t.playerAction(hero, A.CALL, 0, seq);
    // …the opponent shoves…
    t.playerAction(actor(t), A.RAISE, 10_000, t.turnSeq);
    expect(actor(t)).toBe(hero);
    expect(t.turnSeq).toBe(seq + 2);
    const before = { stacks: stacksOf(t), pot: t.pot, state: JSON.stringify(t.getState()) };

    // …and the very same CALL arrives again (double tap / delayed packet).
    expect(refusalCode(() => t.playerAction(hero, A.CALL, 0, seq))).toBe('STALE_ACTION');

    expect(stacksOf(t)).toEqual(before.stacks);
    expect(t.pot).toBe(before.pot);
    expect(JSON.stringify(t.getState())).toBe(before.state);
    expect(t.seats[heroSeat]!.stack).toBe(9_900); // only the first call was paid
    expect(actor(t)).toBe(hero); // still hero's decision
  });

  it('a wrong turn id is refused; the current one is accepted', () => {
    const t = headsUp();
    const hero = actor(t);
    const seq = t.turnSeq;
    for (const wrong of [seq - 1, seq + 1, 0, -1, Number.NaN, 1.5]) {
      if (wrong === seq) continue;
      expect(refusalCode(() => t.playerAction(hero, A.CALL, 0, wrong))).toBe('STALE_ACTION');
    }
    expect(t.turnSeq).toBe(seq);
    t.playerAction(hero, A.CALL, 0, seq);
    expect(actor(t)).not.toBe(hero);
  });

  it('an action for a turn of a finished hand is refused as stale', () => {
    const t = headsUp();
    const hero = actor(t);
    const seq = t.turnSeq;
    t.playerAction(hero, A.FOLD, 0, seq);
    expect(t.handInProgress).toBe(false);
    expect(refusalCode(() => t.playerAction(hero, A.FOLD, 0, seq))).toBe('STALE_ACTION');
    // The next hand's first turn has a new id — the old one never matches again.
    t.startHand();
    expect(t.turnSeq).toBeGreaterThan(seq);
    expect(refusalCode(() => t.playerAction(actor(t), A.CALL, 0, seq))).toBe('STALE_ACTION');
  });
});
