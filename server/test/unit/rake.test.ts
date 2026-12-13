import { describe, expect, it } from 'vitest';

import {
  awardPots,
  awardUncontested,
  computeRake,
  PlayerActionType as A,
  percentToBasisPoints,
  PokerTable,
  RAKE_CAP_BIG_BLINDS,
} from '../../src/poker';
import { awardable } from '../helpers/cards';

const FLOP = 3;
const RIVER = 5;

describe('computeRake — exact cents', () => {
  it('floors sub-cent fractions (the house never takes more than fee%)', () => {
    expect(computeRake(1_250, RIVER, 100, 5, 0)).toBe(62); // 0.625 → 0.62
    expect(computeRake(19, RIVER, 100, 5, 0)).toBe(0); // 0.0095 → 0
    expect(computeRake(20, RIVER, 100, 5, 0)).toBe(1);
    expect(computeRake(184_454, RIVER, 100, 6.5, 0)).toBe(11_989); // 1,844.54 at 6.5%
  });

  it('honours 2-decimal fees exactly; rejects finer', () => {
    expect(computeRake(10_000, RIVER, 100, 2.25, 0)).toBe(225);
    expect(percentToBasisPoints(2.5)).toBe(250);
    expect(() => percentToBasisPoints(2.555)).toThrow(/2 decimals/);
  });

  it('fee 0 ⇒ no rake', () => {
    expect(computeRake(10_000, RIVER, 100, 0, 0)).toBe(0);
  });

  it('feeCap applies only when the table has one', () => {
    expect(computeRake(1_000_000, RIVER, 100, 5, 300)).toBe(300); // capped at 3.00
    expect(computeRake(4_000, RIVER, 100, 5, 300)).toBe(200); // under the cap
  });

  it('NO cap when the table has none (feeCap 0): huge pots rake the full percentage', () => {
    expect(computeRake(10_000_000, RIVER, 100, 5, 0)).toBe(500_000);
    expect(computeRake(1_000_000_000, RIVER, 100, 10, 0)).toBe(100_000_000);
  });

  it('legacy default cap only when no cap was configured at all (undefined)', () => {
    expect(computeRake(1_000_000, RIVER, 100, 5, undefined)).toBe(RAKE_CAP_BIG_BLINDS * 100);
  });

  it('no flop, no drop: a pot that ends before the flop is never raked', () => {
    for (const board of [0, 1, 2]) {
      expect(computeRake(10_000, board, 100, 5, 0)).toBe(0);
    }
    expect(computeRake(10_000, FLOP, 100, 5, 0)).toBe(500);
  });

  it('never exceeds the pot', () => {
    expect(computeRake(10, RIVER, 100, 100, 0)).toBe(10);
  });
});

describe('rake through settlement', () => {
  it('preflop fold win: no rake, the whole pot goes to the winner', () => {
    const t = awardable(
      [
        { stack: 0, committed: 300, hole: '' },
        { stack: 0, committed: 300, hole: '', folded: true },
      ],
      '',
      { rakePercent: 5 },
    );
    const r = awardUncontested(t);
    expect(r.rake).toBe(0);
    expect(t.seats[0]!.stack).toBe(600);
  });

  it('flop fold win: raked', () => {
    const t = awardable(
      [
        { stack: 0, committed: 625, hole: '' },
        { stack: 0, committed: 625, hole: '', folded: true },
      ],
      'Ad Kc 9h',
      { rakePercent: 5 },
    );
    const r = awardUncontested(t);
    expect(r.rake).toBe(62);
    expect(t.seats[0]!.stack).toBe(1_188);
  });

  it('rake cap is per hand, spread over side pots in proportion (main pot first for leftovers)', () => {
    const t = awardable(
      [
        { stack: 0, committed: 1_033, hole: 'As Ad', allIn: true },
        { stack: 0, committed: 5_017, hole: 'Ks Kd' },
        { stack: 2_000, committed: 5_017, hole: 'Qs Qd' },
        { stack: 0, committed: 777, hole: 'Js Jd', folded: true },
      ],
      '2c 7h 9d Tc 3s',
      { rakePercent: 5, rakeCap: 400, button: 3 },
    );
    const r = awardPots(t);
    expect(r.rake).toBe(400);
    expect(r.awards.reduce((s, a) => s + a.rake, 0)).toBe(400);
  });

  it('engine: a hand folded preflop records lastRake 0; a hand that sees a flop is raked', () => {
    const t = new PokerTable({ smallBlind: 50, bigBlind: 100, maxSeats: 6, rakePercent: 5, rakeCap: 0 });
    t.sitDown('a', 0, 10_000);
    t.sitDown('b', 1, 10_000);
    t.startHand();
    const first = t.seats[t.currentTurn]!.userId!;
    t.playerAction(first, A.FOLD);
    expect(t.handInProgress).toBe(false);
    expect(t.lastRake).toBe(0);
    expect(t.seats.reduce((s, x) => s + x.stack, 0)).toBe(20_000);

    t.startHand();
    t.playerAction(t.seats[t.currentTurn]!.userId!, A.CALL);
    t.playerAction(t.seats[t.currentTurn]!.userId!, A.CHECK); // → flop
    expect(t.communityCards).toHaveLength(3);
    t.playerAction(t.seats[t.currentTurn]!.userId!, A.RAISE, 100);
    t.playerAction(t.seats[t.currentTurn]!.userId!, A.FOLD);
    expect(t.lastRake).toBe(10); // 5% of the 2.00 called pot (the 1.00 bet is returned)
    expect(t.seats.reduce((s, x) => s + x.stack, 0)).toBe(20_000 - 10);
  });
});
