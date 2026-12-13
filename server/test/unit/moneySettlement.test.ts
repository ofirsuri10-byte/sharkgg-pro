/**
 * Vitest port of the engine half of `npm run check:money`
 * (`src/scripts/moneySettlementCheck.ts`) — the wallet half lives in
 * `test/integration/wallet.test.ts`. The script still runs standalone.
 */
import { describe, expect, it } from 'vitest';

import {
  awardPots,
  awardUncontested,
  centsToChipAmount,
  evaluateHand,
  evaluateOmahaHand,
  formatCents,
  parseChipAmountToCents,
  parseCents,
  percentOfCents,
  PlayerActionType,
  PokerTable,
  SeatStatus,
  splitUsedCards,
  chipsToCents,
  centsFromDb,
} from '../../src/poker';
import { awardable, cards, seededRandom } from '../helpers/cards';

describe('settlement (ported from check:money)', () => {
  it('ClubGG reference: 1,844.54 at 6.5% ⇒ rake 119.89, stack 3,273.88 ⇒ 4,998.53', () => {
    const t = awardable(
      [
        { stack: 327_388, committed: 92_227, hole: 'As Ah' },
        { stack: 0, committed: 92_227, hole: '7c 2d' },
      ],
      'Ad Kc 9h 5s 3d',
      { rakePercent: 6.5, button: 1 },
    );
    const r = awardPots(t);
    expect(r.rake).toBe(11_989);
    expect(formatCents(r.rake)).toBe('119.89');
    expect(r.payouts[0]!.gross).toBe(184_454);
    expect(formatCents(r.payouts[0]!.finalStack)).toBe('4998.53');
  });

  it('uncalled raise after the flop is returned before rake', () => {
    const t = awardable(
      [
        { stack: 0, committed: 1_000, hole: '' },
        { stack: 0, committed: 200, hole: '', folded: true },
      ],
      'Ad Kc 9h',
      { rakePercent: 5 },
    );
    const r = awardUncontested(t);
    expect(r.uncalledReturned).toEqual({ seatIndex: 0, amount: 800 });
    expect(r.potTotal).toBe(400);
    expect(r.rake).toBe(20);
    expect(t.seats[0]!.stack).toBe(800 + 380);
  });

  it("used cards: hold'em pocket aces use both; board plays uses none; Omaha always 2+3", () => {
    const aa = cards('As Ah');
    let u = splitUsedCards(evaluateHand(aa, cards('Ad Kc 9h 5s 3d')), aa);
    expect([u.holeCards.length, u.boardCards.length]).toEqual([2, 3]);
    const junk = cards('2c 3d');
    u = splitUsedCards(evaluateHand(junk, cards('Ts Jh Qd Kc Ah')), junk);
    expect([u.holeCards.length, u.boardCards.length]).toEqual([0, 5]);
    const plo = cards('As Ks Qs Js');
    u = splitUsedCards(evaluateOmahaHand(plo, cards('Ts 9s 2d 3c 4h')), plo);
    expect([u.holeCards.length, u.boardCards.length]).toEqual([2, 3]);
  });
});

describe('fuzz: full hands through PokerTable conserve chips to the cent', () => {
  it('2,000+ random hands (side pots, chops, walk-outs, paced mode)', () => {
    const rand = seededRandom(42);
    let hands = 0;
    let sidePots = 0;
    let chops = 0;
    let walkouts = 0;
    let pauses = 0;
    for (let game = 0; game < 400; game++) {
      const t = new PokerTable({
        smallBlind: 5 + (game % 3),
        bigBlind: 10 + (game % 7),
        maxSeats: 6,
        rakePercent: [0, 2.5, 5, 6.5, 10][game % 5]!,
        rakeCap: game % 2 === 0 ? 0 : 250,
        holeCardsPerPlayer: game % 4 === 0 ? 4 : 2,
        pacedRunout: game % 2 === 1,
      });
      const ids = ['a', 'b', 'c', 'd', 'e', 'f'].slice(0, 2 + (game % 5));
      ids.forEach((id, i) => t.sitDown(id, i, 1_000 + Math.floor(rand() * 5_000)));
      let bank = t.seats.reduce((s, x) => s + x.stack, 0);

      for (let hand = 0; hand < 50; hand++) {
        if (t.seats.filter((s) => s.userId && s.stack > 0).length < 2) break;
        const before = t.seats.reduce((s, x) => s + x.stack, 0) + t.pot;
        t.startHand();
        let left = 0;
        let guard = 0;
        while (t.handInProgress && guard++ < 500) {
          if (t.awaitingAdvance) {
            expect(t.currentTurn).toBe(-1);
            pauses += 1;
            const walker = t.seats.find((x) => x.userId && x.status !== SeatStatus.FOLDED);
            if (walker && rand() < 0.1) {
              left += t.standUp(walker.userId!);
            }
            t.continueRunout();
            continue;
          }
          const seat = t.seats[t.currentTurn]!;
          const toCall = t.amountToCall(seat.userId!);
          const roll = rand();
          if (roll < 0.02 && !t.lastHandResult) {
            left += t.standUp(seat.userId!);
            continue;
          }
          try {
            if (roll < 0.15) t.playerAction(seat.userId!, PlayerActionType.FOLD);
            else if (roll < 0.35) {
              const to = t.minRaiseTo() + Math.floor(rand() * rand() * seat.stack);
              t.playerAction(seat.userId!, PlayerActionType.RAISE, to);
            } else if (toCall === 0) t.playerAction(seat.userId!, PlayerActionType.CHECK);
            else t.playerAction(seat.userId!, PlayerActionType.CALL);
          } catch {
            t.playerAction(seat.userId!, toCall === 0 ? PlayerActionType.CHECK : PlayerActionType.FOLD);
          }
        }
        expect(t.handInProgress).toBe(false);
        hands += 1;
        if (left > 0) walkouts += 1;
        if (t.lastShowdown && t.lastShowdown.awards.length > 1) sidePots += 1;
        if (t.lastShowdown?.awards.some((a) => a.winnerSeatIndexes.length > 1)) chops += 1;
        const after = t.seats.reduce((s, x) => s + x.stack, 0) + left;
        expect(t.pot).toBe(0);
        expect(before).toBe(after + t.lastRake);
        expect(Number.isSafeInteger(t.lastRake) && t.lastRake >= 0).toBe(true);
        const s = t.lastSettlement;
        if (s) expect(s.potTotal).toBe(s.rake + s.payouts.reduce((a, p) => a + p.net, 0));
        bank -= t.lastRake + left;
        for (const id of ids) {
          if (!t.getSeatOf(id)) {
            const free = t.seats.findIndex((x) => x.status === SeatStatus.EMPTY);
            if (free >= 0) {
              t.sitDown(id, free, 2_000);
              bank += 2_000;
            }
          }
        }
        expect(t.seats.reduce((a, x) => a + x.stack, 0)).toBe(bank);
      }
    }
    expect(hands).toBeGreaterThanOrEqual(2_000);
    expect(sidePots).toBeGreaterThan(0);
    expect(chops).toBeGreaterThan(0);
    expect(walkouts).toBeGreaterThan(0);
    expect(pauses).toBeGreaterThan(0);
  });
});

describe('money helpers', () => {
  it('chip amounts parse to exact cents (string arithmetic, no float rounding)', () => {
    expect(parseChipAmountToCents('714.11')).toBe(71_411);
    expect(parseChipAmountToCents(714.11)).toBe(71_411);
    expect(parseChipAmountToCents(0.1)).toBe(10);
    expect(parseChipAmountToCents('-12.5')).toBe(-1_250);
    expect(parseChipAmountToCents(1_000)).toBe(100_000);
    expect(parseChipAmountToCents('1.005')).toBeNull(); // sub-cent rejected, not rounded
    expect(parseChipAmountToCents(1e21)).toBeNull();
    expect(parseChipAmountToCents('abc')).toBeNull();
    expect(parseChipAmountToCents(Number.NaN)).toBeNull();
    expect(parseChipAmountToCents({})).toBeNull();
  });

  it('cents ⇄ display amounts', () => {
    expect(centsToChipAmount(71_411)).toBe(714.11);
    expect(JSON.stringify(centsToChipAmount(71_411))).toBe('714.11');
    expect(() => centsToChipAmount(1.5)).toThrow();
    expect(formatCents(-5)).toBe('-0.05');
    expect(formatCents(184_454)).toBe('1844.54');
  });

  it('parseCents accepts only whole cents', () => {
    expect(parseCents(5)).toBe(5);
    expect(parseCents(' -12 ')).toBe(-12);
    expect(parseCents(1.5)).toBeNull();
    expect(parseCents('1.50')).toBeNull();
    expect(parseCents(null)).toBeNull();
  });

  it('percentOfCents floors (sub-cent stays with the house)', () => {
    expect(percentOfCents(71_411, 30)).toBe(21_423);
    expect(() => percentOfCents(100, 101)).toThrow();
    expect(() => percentOfCents(-1, 10)).toThrow();
  });

  it('chipsToCents / centsFromDb guard precision', () => {
    expect(chipsToCents(25)).toBe(2_500);
    expect(() => chipsToCents(2.5)).toThrow();
    expect(centsFromDb(71_411n)).toBe(71_411);
    expect(centsFromDb(null)).toBe(0);
    expect(() => centsFromDb(2n ** 60n)).toThrow(/safe range/);
  });
});
