import { describe, expect, it } from 'vitest';

import {
  awardPots,
  evaluateHand,
  evaluateOmahaHand,
  HandRank,
  splitUsedCards,
} from '../../src/poker';
import { awardable, cards } from '../helpers/cards';

const omaha = (hole: string, board: string) => evaluateOmahaHand(cards(hole), cards(board));

/** Every Omaha variant: the same 2-card core padded out to 4 / 5 / 6 hole cards. */
const VARIANTS = [
  ['PLO4', 4],
  ['PLO5', 5],
  ['PLO6', 6],
] as const;

describe('Omaha — must use exactly 2 hole cards + 3 board cards', () => {
  it.each(VARIANTS)('%s: four hearts on board + one heart in hand is NOT a flush', (_v, n) => {
    const hole = ['Ah', 'Kc', 'Qd', 'Js', '3c', '4d'].slice(0, n).join(' ');
    const board = '2h 5h 8h Th 9c';
    expect(evaluateHand(cards('Ah Kc'), cards(board)).rank).toBe(HandRank.FLUSH); // hold'em would
    expect(omaha(hole, board).rank).not.toBe(HandRank.FLUSH);
  });

  it.each(VARIANTS)('%s: four-flush in hand + three on board ⇒ flush from exactly 2', (_v, n) => {
    const hole = ['Ah', 'Kh', 'Qh', 'Jh', '3c', '4d'].slice(0, n).join(' ');
    const e = omaha(hole, '2h 5h 8h Tc 9c');
    expect(e.rank).toBe(HandRank.FLUSH);
    const used = splitUsedCards(e, cards(hole));
    expect(used.holeCards).toHaveLength(2);
    expect(used.boardCards).toHaveLength(3);
  });

  it.each(VARIANTS)('%s: board quads cannot all play (only 3 board cards)', (_v, n) => {
    const hole = ['Ac', 'Kd', '2c', '3d', '4h', '6h'].slice(0, n).join(' ');
    const e = omaha(hole, '9h 9s 9c 9d Qh');
    // Best: 999 + two hole cards — never four nines.
    expect(e.rank).not.toBe(HandRank.FOUR_OF_A_KIND);
    expect(e.rank).toBe(HandRank.THREE_OF_A_KIND);
  });

  it.each(VARIANTS)('%s: a board straight needs two hole cards to play', (_v, n) => {
    // Board 5-6-7-8-K; one 9 in hand is not enough (hold'em would have a straight).
    const hole = ['9c', '2d', '2h', 'Kd', 'Qs', '3s'].slice(0, n).join(' ');
    expect(evaluateHand(cards('9c 2d'), cards('5c 6d 7h 8s Kc')).rank).toBe(HandRank.STRAIGHT);
    expect(omaha(hole, '5c 6d 7h 8s Kc').rank).not.toBe(HandRank.STRAIGHT);
    // 9 + 4 in hand with 5-6-7 ⇒ 4-5-6-7-8? needs 8 too: 9-T in hand ⇒ 6-7-8-9-T.
    const withTen = ['9c', 'Td', '2h', 'Kd', 'Qs', '3s'].slice(0, n).join(' ');
    expect(omaha(withTen, '5c 6d 7h 8s Kc').rank).toBe(HandRank.STRAIGHT);
  });

  it.each(VARIANTS)('%s: three of a kind in hand only counts as a pair + board', (_v, n) => {
    const hole = ['Ac', 'Ad', 'Ah', '2c', '3d', '4s'].slice(0, n).join(' ');
    expect(omaha(hole, 'Kc Qd 9h 7s 5c').rank).toBe(HandRank.PAIR);
  });

  it('showdown through awardPots uses the Omaha rule when holeCardsPerPlayer > 2', () => {
    // Seat 0 holds one heart: a nut flush in hold'em, only a pair of deuces
    // in Omaha. Seat 1 makes 5-6-7-8-9 with 7-6 + 5-8-9 and must win.
    const board = '2h 5h 8h Jh 9c';
    expect(evaluateHand(cards('Ah 2c'), cards(board)).rank).toBe(HandRank.FLUSH);
    const t = awardable(
      [
        { stack: 0, committed: 1_000, hole: 'Ah 2c 3d 4s' },
        { stack: 0, committed: 1_000, hole: 'Kc Kd 7s 6s' },
      ],
      board,
      { rakePercent: 0, holeCards: 4 },
    );
    const r = awardPots(t);
    expect(r.awards[0]!.winnerSeatIndexes).toEqual([1]);
  });

  it('validates input: ≥ 4 hole cards, exactly 5 board cards, no duplicates', () => {
    expect(() => omaha('Ah Kh Qh', '2c 3c 4c 5c 6c')).toThrow(/at least 4/);
    expect(() => omaha('Ah Kh Qh Jh', '2c 3c 4c 5c')).toThrow(/5-card board/);
    expect(() => omaha('Ah Kh Qh Jh', 'Ah 3c 4c 5c 6c')).toThrow(/duplicate/);
  });
});
