import { describe, expect, it } from 'vitest';

import {
  awardPots,
  awardUncontested,
  computeRake,
  PlayerActionType as A,
  PokerTable,
  RAKE_CAP_BIG_BLINDS,
} from '../../src/poker';
import { awardable } from '../helpers/cards';

const FLOP = 3;
const RIVER = 5;

describe('computeRake — exact cents', () => {
  it('floors sub-cent fractions (the house never takes more than fee%)', () => {
    expect(computeRake(1_250, RIVER, 100, 500, 0)).toBe(62); // 0.625 → 0.62
    expect(computeRake(19, RIVER, 100, 500, 0)).toBe(0); // 0.0095 → 0
    expect(computeRake(20, RIVER, 100, 500, 0)).toBe(1);
    expect(computeRake(184_454, RIVER, 100, 650, 0)).toBe(11_989); // 1,844.54 at 6.5%
  });

  it('takes whole basis points only; rejects fractions and out-of-range', () => {
    expect(computeRake(10_000, RIVER, 100, 225, 0)).toBe(225);
    expect(() => computeRake(10_000, RIVER, 100, 2.5, 0)).toThrow(/whole number/);
    expect(() => computeRake(10_000, RIVER, 100, -1, 0)).toThrow(/whole number/);
    expect(() => computeRake(10_000, RIVER, 100, 10_001, 0)).toThrow(/whole number/);
  });

  it('fee 0 ⇒ no rake', () => {
    expect(computeRake(10_000, RIVER, 100, 0, 0)).toBe(0);
  });

  it('feeCap applies only when the table has one', () => {
    expect(computeRake(1_000_000, RIVER, 100, 500, 300)).toBe(300); // capped at 3.00
    expect(computeRake(4_000, RIVER, 100, 500, 300)).toBe(200); // under the cap
  });

  it('NO cap when the table has none (feeCap 0): huge pots rake the full percentage', () => {
    expect(computeRake(10_000_000, RIVER, 100, 500, 0)).toBe(500_000);
    expect(computeRake(1_000_000_000, RIVER, 100, 1000, 0)).toBe(100_000_000);
  });

  it('legacy default cap only when no cap was configured at all (undefined)', () => {
    expect(computeRake(1_000_000, RIVER, 100, 500, undefined)).toBe(RAKE_CAP_BIG_BLINDS * 100);
  });

  it('no flop, no drop: a pot that ends before the flop is never raked', () => {
    for (const board of [0, 1, 2]) {
      expect(computeRake(10_000, board, 100, 500, 0)).toBe(0);
    }
    expect(computeRake(10_000, FLOP, 100, 500, 0)).toBe(500);
  });

  it('never exceeds the pot', () => {
    expect(computeRake(10, RIVER, 100, 10000, 0)).toBe(10);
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
      { rakeBps: 500 },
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
      { rakeBps: 500 },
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
      { rakeBps: 500, rakeCap: 400, button: 3 },
    );
    const r = awardPots(t);
    expect(r.rake).toBe(400);
    expect(r.awards.reduce((s, a) => s + a.rake, 0)).toBe(400);
  });

  it('engine: a hand folded preflop records lastRake 0; a hand that sees a flop is raked', () => {
    const t = new PokerTable({ smallBlind: 50, bigBlind: 100, maxSeats: 6, rakeBps: 500, rakeCap: 0 });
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

describe('fee in basis points (Sprint 29) — same rake as the old whole-percent fee', () => {
  /** The pre-Sprint-29 formula: fee as a whole percent, cap as whole chips. */
  const oldRake = (pot: number, feePct: number, feeCapChips: number): number => {
    const r = Number((BigInt(pot) * BigInt(feePct * 100)) / 10_000n);
    const capped = feeCapChips > 0 ? Math.min(r, feeCapChips * 100) : r;
    return Math.min(capped, pot);
  };

  it('every existing whole-% fee + whole-chip cap charges exactly the same, to the cent', () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    for (let i = 0; i < 20_000; i++) {
      const fee = rnd(101); // 0..100 %
      const cap = rnd(4) === 0 ? 0 : rnd(50); // whole chips, 0 = uncapped
      const pot = rnd(3) === 0 ? rnd(1_000) : rnd(100_000_000);
      expect(computeRake(pot, RIVER, 100, fee * 100, cap * 100)).toBe(oldRake(pot, fee, cap));
    }
  });

  it('0.5% steps are exact (no float drift)', () => {
    expect(computeRake(10_000, RIVER, 100, 50, 0)).toBe(50); // 0.5% of 100.00
    expect(computeRake(10_000, RIVER, 100, 350, 0)).toBe(350); // 3.5%
    expect(computeRake(333, RIVER, 100, 450, 0)).toBe(14); // 14.985 → 14 (floored)
    expect(computeRake(1, RIVER, 100, 950, 0)).toBe(0);
  });

  it('never above the fee cap, at every 0.5% step', () => {
    for (let bps = 0; bps <= 1_000; bps += 50) {
      for (const pot of [1, 99, 12_345, 987_654, 50_000_000]) {
        const r = computeRake(pot, RIVER, 100, bps, 150);
        expect(r).toBeLessThanOrEqual(150);
        expect(r).toBe(Math.min(150, Math.floor((pot * bps) / 10_000)));
      }
    }
  });
});
