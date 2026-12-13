import { describe, expect, it } from 'vitest';

import { type AwardableTable, awardPots, calculateSidePots } from '../../src/poker';
import { awardable } from '../helpers/cards';

/** pot = rake + Σ net, Σ gross = pot, committed = pot + returned, everything integer. */
function expectBalanced(t: AwardableTable, committed: number, r: ReturnType<typeof awardPots>) {
  const net = r.payouts.reduce((s, p) => s + p.net, 0);
  const gross = r.payouts.reduce((s, p) => s + p.gross, 0);
  expect(r.potTotal).toBe(r.rake + net);
  expect(gross).toBe(r.potTotal);
  expect(committed).toBe(r.potTotal + (r.uncalledReturned?.amount ?? 0));
  for (const p of r.payouts) {
    expect(p.gross).toBe(p.rake + p.net);
    expect(p.finalStack).toBe(t.seats[p.seatIndex]!.stack);
    expect(Number.isSafeInteger(p.net)).toBe(true);
  }
  expect(t.pot).toBe(0);
}

describe('calculateSidePots', () => {
  it('three different all-in levels ⇒ main + two side pots', () => {
    const pots = calculateSidePots([
      { seatIndex: 0, contributed: 100, eligible: true },
      { seatIndex: 1, contributed: 300, eligible: true },
      { seatIndex: 2, contributed: 600, eligible: true },
      { seatIndex: 3, contributed: 600, eligible: true },
    ]);
    expect(pots).toEqual([
      { amount: 400, eligibleSeatIndexes: [0, 1, 2, 3] },
      { amount: 600, eligibleSeatIndexes: [1, 2, 3] },
      { amount: 600, eligibleSeatIndexes: [2, 3] },
    ]);
  });

  it('folded money stays in the pot but the folder is never eligible', () => {
    const pots = calculateSidePots([
      { seatIndex: 0, contributed: 500, eligible: false },
      { seatIndex: 1, contributed: 200, eligible: true },
      { seatIndex: 2, contributed: 500, eligible: true },
    ]);
    expect(pots.reduce((s, p) => s + p.amount, 0)).toBe(1_200);
    for (const p of pots) expect(p.eligibleSeatIndexes).not.toContain(0);
  });

  it('a layer nobody eligible reached rolls into the last pot (no chips lost)', () => {
    const pots = calculateSidePots([
      { seatIndex: 0, contributed: 100, eligible: true },
      { seatIndex: 1, contributed: 900, eligible: false },
    ]);
    expect(pots).toEqual([{ amount: 1_000, eligibleSeatIndexes: [0] }]);
  });

  it('nothing contributed ⇒ no pots', () => {
    expect(calculateSidePots([])).toEqual([]);
    expect(calculateSidePots([{ seatIndex: 0, contributed: 0, eligible: true }])).toEqual([]);
  });
});

describe('awardPots — side pots with multiple all-ins', () => {
  it('short stack wins the main pot only; next best wins the side pot', () => {
    const t = awardable(
      [
        { stack: 0, committed: 1_000, hole: 'As Ad', allIn: true }, // best, shortest
        { stack: 0, committed: 3_000, hole: 'Ks Kd', allIn: true }, // second best
        { stack: 5_000, committed: 3_000, hole: 'Qs Qd' }, // worst, covers
      ],
      '2c 7h 9d Tc 3s',
      { rakePercent: 0 },
    );
    const r = awardPots(t);
    expectBalanced(t, 7_000, r);
    expect(r.awards.map((a) => [a.amount, a.winnerSeatIndexes])).toEqual([
      [3_000, [0]],
      [4_000, [1]],
    ]);
    expect(t.seats.map((s) => s.stack)).toEqual([3_000, 4_000, 5_000]);
  });

  it('four all-ins at four levels + a folder: every chip accounted for', () => {
    const t = awardable(
      [
        { stack: 0, committed: 500, hole: 'Kc Kh', allIn: true },
        { stack: 0, committed: 1_500, hole: 'Qc Qh', allIn: true },
        { stack: 0, committed: 2_500, hole: 'Jc Jh', allIn: true },
        { stack: 0, committed: 4_000, hole: 'Tc Th', allIn: true },
        { stack: 0, committed: 4_000, hole: '9c 9h' },
        { stack: 0, committed: 300, hole: '2c 3h', folded: true },
      ],
      'As 8d 7s 4c 2d',
      { rakePercent: 5, button: 5 },
    );
    const r = awardPots(t);
    expectBalanced(t, 12_800, r);
    // Each pot goes to the best hand eligible for it.
    expect(r.awards.map((a) => a.winnerSeatIndexes)).toEqual([[0], [1], [2], [3]]);
  });

  it('uncalled excess over the second-biggest stack is returned, not raked', () => {
    const t = awardable(
      [
        { stack: 0, committed: 10_000, hole: 'As Ad' },
        { stack: 0, committed: 2_000, hole: 'Ks Kd', allIn: true },
      ],
      '2c 7h 9d Tc 3s',
      { rakePercent: 5 },
    );
    const r = awardPots(t);
    expectBalanced(t, 12_000, r);
    expect(r.uncalledReturned).toEqual({ seatIndex: 0, amount: 8_000 });
    expect(r.potTotal).toBe(4_000);
    expect(r.rake).toBe(200);
  });
});

describe('awardPots — split pots and odd cents', () => {
  const chop = (button: number, committed = [334, 333, 334], rakePercent = 0) =>
    awardable(
      [
        { stack: 0, committed: committed[0]!, hole: '2c 3d' },
        { stack: 0, committed: committed[1]!, hole: '4c 5d', folded: true },
        { stack: 0, committed: committed[2]!, hole: '2h 3s' },
      ],
      'Ts Jh Qd Kc Ah',
      { rakePercent, button },
    );

  it('even split: both winners get exactly half', () => {
    const t = chop(0, [500, 0, 500]);
    const r = awardPots(t);
    expectBalanced(t, 1_000, r);
    expect(r.awards[0]!.perWinner.map((w) => w.gross)).toEqual([500, 500]);
  });

  it('odd cent goes to the first winner clockwise from the button — deterministic', () => {
    for (const [button, first] of [
      [0, 2],
      [1, 2],
      [2, 0],
    ] as const) {
      for (let run = 0; run < 3; run++) {
        const t = chop(button);
        const r = awardPots(t);
        expectBalanced(t, 1_001, r);
        expect(r.awards[0]!.perWinner[0]).toMatchObject({ seatIndex: first, gross: 501 });
        expect(r.awards[0]!.perWinner[1]!.gross).toBe(500);
      }
    }
  });

  it('three-way chop of 10.00: 3.34 / 3.33 / 3.33, total conserved', () => {
    const t = awardable(
      [
        { stack: 0, committed: 333, hole: '2c 3d' },
        { stack: 0, committed: 333, hole: '2h 3s' },
        { stack: 0, committed: 333, hole: '4h 5s' },
        { stack: 0, committed: 1, hole: '6h 7s', folded: true }, // 1 cent dead money
      ],
      'Ts Jh Qd Kc Ah',
      { rakePercent: 0, button: 3 },
    );
    const r = awardPots(t);
    expectBalanced(t, 1_000, r);
    expect(r.awards[0]!.perWinner.map((w) => [w.seatIndex, w.gross])).toEqual([
      [0, 334],
      [1, 333],
      [2, 333],
    ]);
  });

  it('raked split: gross and net both split with the same odd-cent order, rake ≥ 0 each', () => {
    const t = chop(0, [334, 333, 334], 5);
    const r = awardPots(t);
    expectBalanced(t, 1_001, r);
    expect(r.rake).toBe(50);
    expect(r.awards[0]!.perWinner.map((w) => [w.seatIndex, w.gross, w.rake, w.net])).toEqual([
      [2, 501, 25, 476],
      [0, 500, 25, 475],
    ]);
  });

  it('split side pot: main pot to the short stack, side pot chopped', () => {
    const t = awardable(
      [
        { stack: 0, committed: 1_000, hole: 'As Ad', allIn: true },
        { stack: 0, committed: 3_001, hole: 'Ks Kd' },
        { stack: 0, committed: 3_001, hole: 'Kc Kh' },
      ],
      '2c 7h 9d Tc 3s',
      { rakePercent: 0, button: 0 },
    );
    const r = awardPots(t);
    expectBalanced(t, 7_002, r);
    expect(r.awards[0]!.winnerSeatIndexes).toEqual([0]);
    expect(r.awards[1]!.amount).toBe(4_002);
    expect(r.awards[1]!.perWinner.map((w) => w.gross)).toEqual([2_001, 2_001]);
  });
});
