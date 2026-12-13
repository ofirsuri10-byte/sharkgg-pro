import { describe, expect, it } from 'vitest';

import {
  autoRebuyAmountCents,
  clampQueuedRebuy,
  fitsUnderTableMax,
  rebuyHeadroomCents,
} from '../../src/poker';
import { computePlayerStats, pct, type PlayerStatCounts } from '../../src/services/PlayerStatsService';

const zero: PlayerStatCounts = {
  hands: 0, vpip: 0, pfr: 0, threeBet: 0, threeBetOpp: 0, sawFlop: 0,
  showedDown: 0, wonAtShowdown: 0, netCents: 0, biggestPotWonCents: 0, netBigBlinds: 0,
};

describe('computePlayerStats', () => {
  it('percentages are 0–100 with one decimal; no denominator ⇒ 0', () => {
    expect(pct(1, 3)).toBe(33.3);
    expect(pct(2, 3)).toBe(66.7);
    expect(pct(0, 0)).toBe(0);
    expect(computePlayerStats(zero)).toEqual({
      handsPlayed: 0, vpip: 0, pfr: 0, threeBet: 0, showdownPct: 0, wonAtShowdownPct: 0,
      netCents: 0, biggestPotWonCents: 0, bbPer100: 0,
    });
  });

  it('uses the right denominator for each stat', () => {
    const s = computePlayerStats({
      hands: 200, vpip: 50, pfr: 30, threeBet: 3, threeBetOpp: 40, sawFlop: 60,
      showedDown: 15, wonAtShowdown: 8, netCents: -12_345, biggestPotWonCents: 98_700, netBigBlinds: -23.4,
    });
    expect(s).toEqual({
      handsPlayed: 200,
      vpip: 25, // of hands
      pfr: 15, // of hands
      threeBet: 7.5, // of 3-bet opportunities
      showdownPct: 25, // of hands that saw the flop
      wonAtShowdownPct: 53.3, // of showdowns
      netCents: -12_345,
      biggestPotWonCents: 98_700,
      bbPer100: -11.7,
    });
  });
});

describe('rebuy cap math', () => {
  it('never lets the stack pass the table max', () => {
    expect(rebuyHeadroomCents(3_000, 10_000)).toBe(7_000);
    expect(rebuyHeadroomCents(12_000, 10_000)).toBe(0); // won above max — no rebuy room
    expect(fitsUnderTableMax(3_000, 7_000, 10_000)).toBe(true);
    expect(fitsUnderTableMax(3_000, 7_001, 10_000)).toBe(false);
  });

  it('clamps a queued rebuy to the headroom left at hand end', () => {
    expect(clampQueuedRebuy(2_000, 5_000, 10_000)).toBe(5_000);
    expect(clampQueuedRebuy(8_000, 5_000, 10_000)).toBe(2_000); // they won meanwhile
    expect(clampQueuedRebuy(10_500, 5_000, 10_000)).toBe(0);
  });

  it('auto-rebuy tops up to the target only below the min (or busted)', () => {
    expect(autoRebuyAmountCents(0, 10_000, 4_000, 10_000)).toBe(10_000);
    expect(autoRebuyAmountCents(3_900, 5_000, 4_000, 10_000)).toBe(1_100);
    expect(autoRebuyAmountCents(4_000, 5_000, 4_000, 10_000)).toBe(0); // at the min: fine
    expect(autoRebuyAmountCents(1_000, 50_000, 4_000, 10_000)).toBe(9_000); // target capped at max
    expect(autoRebuyAmountCents(0, 0, 0, 10_000)).toBe(0);
  });
});
