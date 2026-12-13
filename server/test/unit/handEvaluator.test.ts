import { describe, expect, it } from 'vitest';

import { compareEvaluations, evaluateHand, HandRank } from '../../src/poker';
import { cards } from '../helpers/cards';

const ev = (hole: string, board: string) => evaluateHand(cards(hole), cards(board));
const rankOf = (hole: string, board: string) => ev(hole, board).rank;
/** > 0 ⇒ a wins, 0 ⇒ chop. */
const cmp = (a: string, b: string, board: string) =>
  Math.sign(compareEvaluations(ev(a, board), ev(b, board)));

describe('evaluateHand — every category', () => {
  it.each([
    ['royal flush', 'As Ks', 'Qs Js Ts 2d 3c', HandRank.ROYAL_FLUSH],
    ['straight flush', '9h 8h', '7h 6h 5h Kd 2c', HandRank.STRAIGHT_FLUSH],
    ['steel wheel (A-5 straight flush)', 'Ad 2d', '3d 4d 5d Kc Qh', HandRank.STRAIGHT_FLUSH],
    ['four of a kind', '9c 9d', '9h 9s 2c 5d Kh', HandRank.FOUR_OF_A_KIND],
    ['full house', 'Kc Kd', 'Kh 7s 7c 2d 3h', HandRank.FULL_HOUSE],
    ['flush', 'Ah 9h', '2h 5h Jh Kc Qd', HandRank.FLUSH],
    ['straight', 'Tc Jd', 'Qh Ks Ac 2d 3h', HandRank.STRAIGHT],
    ['wheel (A-2-3-4-5)', 'Ac 2d', '3h 4s 5c 9d Kh', HandRank.STRAIGHT],
    ['three of a kind', '7c 7d', '7h Ks 2c 5d 9h', HandRank.THREE_OF_A_KIND],
    ['two pair', 'Ac Ad', 'Kh Ks 2c 5d 9h', HandRank.TWO_PAIR],
    ['pair', 'Ac Ad', 'Kh Qs 2c 5d 9h', HandRank.PAIR],
    ['high card', 'Ac Jd', 'Kh 8s 2c 5d 9h', HandRank.HIGH_CARD],
  ])('%s', (_name, hole, board, expected) => {
    const e = ev(hole, board);
    expect(e.rank).toBe(expected);
    expect(e.rankName).toBe(HandRank[expected]);
    expect(e.cards).toHaveLength(5);
  });

  it('categories order strictly: each beats the one below', () => {
    const hands: [string, string][] = [
      ['As Ks', 'Qs Js Ts 2d 3c'],
      ['9h 8h', '7h 6h 5h Kd 2c'],
      ['9c 9d', '9h 9s 2c 5d Kh'],
      ['Kc Kd', 'Kh 7s 7c 2d 3h'],
      ['Ah 9h', '2h 5h Jh Kc Qd'],
      ['Tc Jd', 'Qh Ks Ac 2d 3h'],
      ['7c 7d', '7h Ks 2c 5d 9h'],
      ['Ac Ad', 'Kh Ks 2c 5d 9h'],
      ['Ac Ad', 'Kh Qs 2c 5d 9h'],
      ['Ac Jd', 'Kh 8s 2c 5d 9h'],
    ];
    const scores = hands.map(([h, b]) => ev(h, b).score);
    for (let i = 1; i < scores.length; i++) expect(scores[i - 1]!).toBeGreaterThan(scores[i]!);
  });

  it('wheel is the lowest straight; 6-high straight beats it', () => {
    const board = '3h 4s 5c Kd Qh';
    expect(rankOf('Ac 2d', board)).toBe(HandRank.STRAIGHT);
    expect(ev('Ac 2d', board).tiebreakers[0]).toBe(5);
    expect(cmp('6c 2d', 'Ac 2d', board)).toBe(1);
  });

  it('ace-high straight beats king-high straight', () => {
    expect(cmp('Ac 2d', '9c 2h', 'Kh Qs Jc Td 3h')).toBe(1);
  });

  it('A-K-Q-J + 2 is not a straight (no wrap-around)', () => {
    expect(rankOf('Ac Kd', 'Qh Js 2c 7d 8h')).toBe(HandRank.HIGH_CARD);
  });

  it('picks the best 5 of 7 (flush over a straight on the same board)', () => {
    expect(rankOf('Ah 2h', '3h 4h 5c 9h Kd')).toBe(HandRank.FLUSH);
  });

  it('two full houses: trips rank decides, then the pair', () => {
    expect(cmp('Kc Kd', 'Qc Qd', 'Kh Qh 7s 7c 2d')).toBe(1); // KKK77 vs QQQ77
    expect(cmp('Ac 7d', 'Kc 7h', '7s 7c Ad Kd 2h')).toBe(1); // 777AA vs 777KK
  });
});

describe('evaluateHand — kickers', () => {
  it('pair: kicker decides', () => {
    expect(cmp('Ac Kd', 'Ah Qd', 'As 7c 5d 3h 2s')).toBe(1);
  });

  it('pair: second and third kickers decide', () => {
    expect(cmp('Ac 9d', 'Ah 8d', 'As Kc Qd 3h 2s')).toBe(1);
  });

  it('two pair: fifth-card kicker decides', () => {
    expect(cmp('Ac 2d', 'Qc 3d', 'Kh Ks 9c 9d 4h')).toBe(1); // KK99A vs KK99Q
  });

  it('two pair on board: best kicker plays (three pairs available → best two + kicker)', () => {
    // Board KK99 + 4; hand 44 makes a third pair but still plays KK99 + kicker.
    const e = ev('4c 4d', 'Kh Ks 9c 9d Ah');
    expect(e.rank).toBe(HandRank.TWO_PAIR);
    expect(e.tiebreakers).toEqual([13, 9, 14, 0, 0]);
  });

  it('trips: kickers decide', () => {
    expect(cmp('Kd 3c', 'Qd Jc', '7h 7s 7c 5d 2h')).toBe(1);
  });

  it('quads: kicker decides', () => {
    expect(cmp('Ac 2d', 'Kc 2h', '9h 9s 9c 9d 3h')).toBe(1);
  });

  it('flush: compares all five cards', () => {
    expect(cmp('Kh 3h', 'Qh 9h', 'Ah 8h 6h 2c 4d')).toBe(1);
  });

  it('high card: fifth kicker decides', () => {
    expect(cmp('7c 2d', '6c 2h', 'Ah Kd Qs 9c 3h')).toBe(1);
  });
});

describe('evaluateHand — ties', () => {
  it('board plays for both ⇒ exact chop', () => {
    expect(cmp('2c 3d', '2h 3s', 'Ts Jh Qd Kc Ah')).toBe(0);
  });

  it('same hand, different suits ⇒ chop', () => {
    expect(cmp('Ac Kd', 'Ah Ks', 'Qc Jd 9h 4s 2c')).toBe(0);
  });

  it('kicker below the fifth card does not count', () => {
    // Both play AA KQJ — the 3 vs 2 is the 6th card.
    expect(cmp('Ac 3d', 'Ad 2h', 'As Kc Qd Jh 7s')).toBe(0);
  });

  it('same straight with an extra card ⇒ chop', () => {
    expect(cmp('9c 2d', '9h 3s', '5c 6d 7h 8s Kc')).toBe(0);
  });
});

describe('evaluateHand — input validation', () => {
  it('rejects fewer than 5 or more than 7 cards', () => {
    expect(() => evaluateHand(cards('As Ks'), cards('Qs Js'))).toThrow(/5–7/);
    expect(() => evaluateHand(cards('As Ks Ah'), cards('Qs Js Ts 2d 3c'))).toThrow(/5–7/);
  });
});
