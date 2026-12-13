/**
 * `evaluateHand` / `evaluateOmahaHand` / `compareEvaluations` checked against
 * an independent brute-force reference (`refRank5` in `engineTestKit.ts`: rank
 * one 5-card hand, enumerate every legal combination) on large seeded random
 * samples, plus the classic edge cases.
 */
import { describe, expect, it } from 'vitest';

import {
  type Card,
  compareEvaluations,
  createDeck,
  evaluateHand,
  evaluateOmahaHand,
  type HandEvaluation,
  HandRank,
} from '../../src/poker';
import { cards } from '../helpers/cards';
import {
  mulberry32,
  REF_CATEGORY,
  refBestHoldem,
  refBestOmaha,
  refCompare,
  refRank5,
} from './engineTestKit';

const SEED = Number(process.env.FUZZ_SEED ?? 20_261_209);
const SCALE = Math.max(1, Number(process.env.EVAL_SCALE ?? 1));
const sign = (n: number): number => (n > 0 ? 1 : n < 0 ? -1 : 0);
const key = (c: Card): string => `${c.rank}${c.suit}`;

/** Engine evaluation → the reference's `[category, ...tiebreakers]` shape. */
function asRef(e: HandEvaluation): number[] {
  const category = e.rank === HandRank.ROYAL_FLUSH ? 8 : e.rank - 1;
  const tb = [...e.tiebreakers];
  while (tb.length > 0 && tb[tb.length - 1] === 0) tb.pop();
  return [category, ...tb];
}

function expectSame(
  e: HandEvaluation,
  ref: number[],
  hole: readonly Card[],
  board: readonly Card[],
  omaha: boolean,
): void {
  const where = `hole=${hole.map(key).join(' ')} board=${board.map(key).join(' ')}`;
  // Same category and same tiebreakers…
  if (refCompare(asRef(e), ref) !== 0 || asRef(e)[0] !== ref[0]) {
    throw new Error(`evaluator mismatch: engine ${e.rankName} ${asRef(e)} vs reference ${ref} — ${where}`);
  }
  expect(e.rankName, where).toBe(
    e.rank === HandRank.ROYAL_FLUSH ? 'ROYAL_FLUSH' : REF_CATEGORY[ref[0]!],
  );
  // …and the five cards it reports really are that hand, drawn legally.
  expect(e.cards, where).toHaveLength(5);
  const pool = new Set([...hole, ...board].map(key));
  const used = e.cards.map(key);
  expect(new Set(used).size, where).toBe(5);
  for (const k of used) expect(pool.has(k), where).toBe(true);
  expect(refCompare(refRank5(e.cards), ref), where).toBe(0);
  if (omaha) {
    const holeKeys = new Set(hole.map(key));
    expect(used.filter((k) => holeKeys.has(k)), where).toHaveLength(2);
  }
}

/** Draw `n` distinct cards from `deck` (partial Fisher–Yates, in place). */
function draw(deck: Card[], n: number, rand: () => number): Card[] {
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rand() * (deck.length - i));
    const tmp = deck[i]!;
    deck[i] = deck[j]!;
    deck[j] = tmp;
  }
  return deck.slice(0, n);
}

interface SampleStats {
  hands: number;
  byCategory: number[];
  ties: number;
}

/** Deal two players + a board from `deck`, evaluate both ways, compare everything. */
function compareSample(
  deck: Card[],
  deals: number,
  holeCount: number,
  boardCount: number,
  rand: () => number,
): SampleStats {
  const omaha = holeCount > 2;
  const stats: SampleStats = { hands: 0, byCategory: REF_CATEGORY.map(() => 0), ties: 0 };
  for (let i = 0; i < deals; i++) {
    const dealt = draw(deck, holeCount * 2 + boardCount, rand);
    const holeA = dealt.slice(0, holeCount);
    const holeB = dealt.slice(holeCount, holeCount * 2);
    const board = dealt.slice(holeCount * 2);
    const engine = [holeA, holeB].map((h) =>
      omaha ? evaluateOmahaHand(h, board) : evaluateHand(h, board),
    );
    const ref = [holeA, holeB].map((h) => (omaha ? refBestOmaha(h, board) : refBestHoldem(h, board)));
    expectSame(engine[0]!, ref[0]!, holeA, board, omaha);
    expectSame(engine[1]!, ref[1]!, holeB, board, omaha);
    const engineSign = sign(compareEvaluations(engine[0]!, engine[1]!));
    const refSign = sign(refCompare(ref[0]!, ref[1]!));
    if (engineSign !== refSign) {
      throw new Error(
        `ordering mismatch: engine ${engineSign} vs reference ${refSign} — ` +
          `A=${holeA.map(key).join(' ')} B=${holeB.map(key).join(' ')} board=${board.map(key).join(' ')}`,
      );
    }
    expect(sign(compareEvaluations(engine[1]!, engine[0]!)) + engineSign).toBe(0);
    stats.hands += 2;
    stats.byCategory[ref[0]![0]!]! += 1;
    stats.byCategory[ref[1]![0]!]! += 1;
    if (refSign === 0) stats.ties += 1;
  }
  return stats;
}

const fullDeck = (): Card[] => createDeck();
/** Two suits only — flushes and straight flushes everywhere. */
const twoSuitDeck = (): Card[] => createDeck().filter((c) => c.suit === 's' || c.suit === 'h');
/** A–6 only — wheels, steel wheels, quads and boats everywhere. */
const lowDeck = (): Card[] => createDeck().filter((c) => 'A23456'.includes(c.rank));

describe(`hand evaluator vs brute-force reference (seed ${SEED})`, () => {
  it('hold’em: 50,000+ random 7-card hands rank and order identically', () => {
    const rand = mulberry32(SEED);
    const a = compareSample(fullDeck(), 20_000 * SCALE, 2, 5, rand); // 40k hands
    const b = compareSample(twoSuitDeck(), 4_000 * SCALE, 2, 5, rand); // 8k, flush-heavy
    const c = compareSample(lowDeck(), 4_000 * SCALE, 2, 5, rand); // 8k, wheel/quads-heavy
    const total = a.hands + b.hands + c.hands;
    const byCategory = REF_CATEGORY.map((_, i) => a.byCategory[i]! + b.byCategory[i]! + c.byCategory[i]!);
    console.log(
      `[evaluator] hold'em hands compared: ${total} (ties ${a.ties + b.ties + c.ties}) — ` +
        REF_CATEGORY.map((name, i) => `${name}:${byCategory[i]}`).join(' '),
    );
    expect(total).toBeGreaterThanOrEqual(50_000);
    for (const n of byCategory) expect(n).toBeGreaterThan(50); // every category well covered
    expect(a.ties + b.ties + c.ties).toBeGreaterThan(100);
  }, 20_000);

  it('hold’em on a flop / turn (5- and 6-card pools)', () => {
    const rand = mulberry32(SEED + 1);
    expect(compareSample(fullDeck(), 3_000, 2, 3, rand).hands).toBe(6_000);
    expect(compareSample(fullDeck(), 3_000, 2, 4, rand).hands).toBe(6_000);
    expect(compareSample(twoSuitDeck(), 1_000, 2, 4, rand).hands).toBe(2_000);
  });

  it('Omaha 4/5/6: 12,000+ random hands — exactly 2 hole + 3 board — rank and order identically', () => {
    const rand = mulberry32(SEED + 2);
    let total = 0;
    const byCategory = REF_CATEGORY.map(() => 0);
    for (const holeCount of [4, 5, 6]) {
      for (const [deck, deals] of [
        [fullDeck(), 1_400 * SCALE],
        [twoSuitDeck(), 300 * SCALE],
        [lowDeck(), 300 * SCALE],
      ] as const) {
        const s = compareSample(deck, deals, holeCount, 5, rand);
        total += s.hands;
        s.byCategory.forEach((n, i) => (byCategory[i]! += n));
      }
    }
    console.log(
      `[evaluator] Omaha hands compared: ${total} — ` +
        REF_CATEGORY.map((name, i) => `${name}:${byCategory[i]}`).join(' '),
    );
    expect(total).toBeGreaterThanOrEqual(10_000);
    for (const n of byCategory) expect(n).toBeGreaterThan(20);
  }, 20_000);
});

describe('hand evaluator: named edge cases', () => {
  const he = (hole: string, board: string): HandEvaluation => evaluateHand(cards(hole), cards(board));
  const om = (hole: string, board: string): HandEvaluation =>
    evaluateOmahaHand(cards(hole), cards(board));
  const beats = (a: HandEvaluation, b: HandEvaluation): void => {
    expect(compareEvaluations(a, b)).toBeGreaterThan(0);
    expect(compareEvaluations(b, a)).toBeLessThan(0);
  };
  const ties = (a: HandEvaluation, b: HandEvaluation): void => {
    expect(compareEvaluations(a, b)).toBe(0);
  };

  it('wheel (A-2-3-4-5) is a five-high straight: the lowest straight, above trips', () => {
    const wheel = he('Ah 2d', '3c 4s 5h Kd 9c');
    expect(wheel.rank).toBe(HandRank.STRAIGHT);
    expect(wheel.tiebreakers[0]).toBe(5);
    expect(wheel.cards.map((c) => c.rank).join('')).toBe('5432A');
    beats(he('6h 2d', '3c 4s 5h Kd 9c'), wheel); // six-high straight
    beats(wheel, he('Kh Kc', '3c 4s 5h Kd 9c')); // set of kings
    beats(he('Ah Kd', 'Qc Js Th 2d 3c'), wheel); // broadway
  });

  it('the ace does not wrap around (Q-K-A-2-3 is not a straight)', () => {
    const e = he('Qh Kd', 'Ac 2s 3h 8d 9c');
    expect(e.rank).toBe(HandRank.HIGH_CARD);
  });

  it('with six or seven in a row, the highest straight plays', () => {
    const e = he('8h 9d', '4c 5s 6h 7d Kc');
    expect(e.rank).toBe(HandRank.STRAIGHT);
    expect(e.tiebreakers[0]).toBe(9);
    // A-2-3-4-5-6: the six-high straight, not the wheel.
    expect(he('Ah 6d', '2c 3s 4h 5d Kc').tiebreakers[0]).toBe(6);
  });

  it('steel wheel is a five-high straight flush — not a royal, below a six-high straight flush', () => {
    const steel = he('Ah 2h', '3h 4h 5h Kd Kc');
    expect(steel.rank).toBe(HandRank.STRAIGHT_FLUSH);
    expect(steel.rankName).toBe('STRAIGHT_FLUSH');
    expect(steel.tiebreakers[0]).toBe(5);
    beats(steel, he('Kh Ks', '3h 4h 5h Kd Kc')); // quad kings
    beats(he('6h 2h', '3h 4h 5h Kd Kc'), steel);
    const royal = he('Ah Kh', 'Qh Jh Th 2d 3c');
    expect(royal.rank).toBe(HandRank.ROYAL_FLUSH);
    beats(royal, he('9h 8h', 'Qh Jh Th 2d 3c')); // queen-high straight flush
  });

  it('a straight flush is found even when a higher plain straight / flush card exists', () => {
    // Hearts 5-9 straight flush; the Ts makes a higher plain straight, the Ah a higher flush.
    const e = he('Ah Ts', '5h 6h 7h 8h 9h');
    expect(e.rank).toBe(HandRank.STRAIGHT_FLUSH);
    expect(e.tiebreakers[0]).toBe(9);
  });

  it('flush: the five highest of the suit, compared card by card', () => {
    const a = he('Ah 2h', 'Kh 9h 5h 4h 3d');
    expect(a.rank).toBe(HandRank.FLUSH);
    expect(a.tiebreakers).toEqual([14, 13, 9, 5, 4]);
    beats(a, he('Qh Jh', 'Kh 9h 5h 4h 3d'));
    // Same top four, the fifth card decides.
    beats(he('7h 2c', 'Ah Kh Qh 3h 2d'), he('6h 2s', 'Ah Kh Qh 3h 2d'));
  });

  it('kickers: every one counts, in order', () => {
    beats(he('Ah Kd', 'As 7c 5d 3h 2c'), he('Ad Qd', 'As 7c 5d 3h 2c')); // pair, 1st kicker
    beats(he('Ah 9d', 'As Kc Qd 3h 2c'), he('Ad 8d', 'As Kc Qd 3h 2c')); // pair, 3rd kicker
    ties(he('Ah 4d', 'As Kc Qd Jh 2c'), he('Ad 3d', 'As Kc Qd Jh 2c')); // 4th card never plays
    beats(he('Kh Qd', 'Ks Kc 7d 3h 2c'), he('Kd Jd', 'Ks Kc 7d 3h 2c')); // trips kicker
    beats(he('Ah 2d', 'Ks Kc 7d 7h 3c'), he('Qd Jd', 'Ks Kc 7d 7h 3c')); // two pair kicker
    beats(he('Ah 2d', '9s 9c 9d 9h 3c'), he('Kd Kh', '9s 9c 9d 9h 3c')); // quads on board: kicker
    beats(he('Ah 7d', 'Ks Qc 9d 5h 3c'), he('Ad 6d', 'Ks Qc 9d 5h 3c')); // high card, 5th card
  });

  it('three pairs: the two highest pairs and the best remaining kicker', () => {
    const e = he('Ah Ad', 'Ks Kc Qd Qh 2c');
    expect(e.rank).toBe(HandRank.TWO_PAIR);
    expect(e.tiebreakers.slice(0, 3)).toEqual([14, 13, 12]);
    // The third pair's rank is the kicker, beaten by a higher side card.
    beats(he('Ah Ad', 'Ks Kc Qd Qh 2c'), he('As Ac', 'Ks Kc Jd Jh 2c'));
  });

  it('full houses: trips rank first, then the pair; two sets make the best boat', () => {
    beats(he('Ah Ad', 'As 2c 2d 7h 9c'), he('Kh Kd', 'Ks Ac Ad 7h 9c')); // AAA22 > KKKAA
    const twoSets = he('9h 9d', '9s 5c 5d 5h Kc');
    expect(twoSets.rank).toBe(HandRank.FULL_HOUSE);
    expect(twoSets.tiebreakers.slice(0, 2)).toEqual([9, 5]);
    // Set + two pairs: the higher pair fills the boat.
    expect(he('9h 9d', '9s Kc Kd 5h 5c').tiebreakers.slice(0, 2)).toEqual([9, 13]);
  });

  it('the board plays: identical best hands tie regardless of hole cards', () => {
    ties(he('2c 3d', 'As Ks Qs Js Ts'), he('Kc Kh', 'As Ks Qs Js Ts'));
    ties(he('2c 3d', 'Ah Kd Qc Js 9h'), he('4c 5d', 'Ah Kd Qc Js 9h'));
    ties(he('Ac 2d', 'Kh Kd Kc Ks Qh'), he('Ad 3d', 'Kh Kd Kc Ks Qh'));
  });

  it('rejects duplicates and wrong card counts', () => {
    expect(() => he('Ah Ah', '2c 3d 4s 5h 9c')).toThrow(/duplicate/);
    expect(() => he('Ah Kh', '2c 3d')).toThrow(/5–7 cards/);
    expect(() => om('Ah Kh Qh', '2c 3d 4s 5h 9c')).toThrow(/at least 4/);
    expect(() => om('Ah Kh Qh Jh', '2c 3d 4s 5h')).toThrow(/5-card board/);
    expect(() => om('Ah Kh Qh 2c', '2c 3d 4s 5h 9c')).toThrow(/duplicate/);
  });

  it('Omaha: exactly two from the hand, exactly three from the board', () => {
    // Four hearts on the board + ONE heart in hand is not a flush.
    const oneHeart = om('Ah Kd Qc Js', '2h 5h 8h 9h 3c');
    expect(oneHeart.rank).toBeLessThan(HandRank.FLUSH);
    // Two hearts in hand + three on the board is.
    expect(om('Ah Kh Qc Js', '2h 5h 8h 9d 3c').rank).toBe(HandRank.FLUSH);
    // A straight on the board cannot simply be played.
    const boardStraight = om('2c 2d 3h 3s', '5h 6d 7c 8s 9h');
    expect(boardStraight.rank).toBeLessThan(HandRank.STRAIGHT);
    // Quads on the board: you still need two of your own — pocket pair makes a full house.
    const quadsBoard = om('Ah Ad Kc Qs', '9s 9c 9d 9h 3c');
    expect(quadsBoard.rank).toBe(HandRank.FULL_HOUSE);
    expect(quadsBoard.tiebreakers.slice(0, 2)).toEqual([9, 14]);
    // Four aces in hand: only two play.
    const fourAces = om('Ah Ad Ac As', 'Ks Qc 7d 5h 3c');
    expect(fourAces.rank).toBe(HandRank.PAIR);
    // Three of a suit in hand does not help beyond two.
    expect(om('Ah Kh Qh 2c', '3h 4h 9d Tc Js').rank).toBeLessThan(HandRank.FLUSH);
    // Wheel and steel wheel with two from the hand.
    const wheel = om('Ah 2d Kc Ks', '3c 4s 5h 9d Jc');
    expect(wheel.rank).toBe(HandRank.STRAIGHT);
    expect(wheel.tiebreakers[0]).toBe(5);
    const steel = om('Ah 2h Kc Ks', '3h 4h 5h 9d Jc');
    expect(steel.rank).toBe(HandRank.STRAIGHT_FLUSH);
    expect(steel.tiebreakers[0]).toBe(5);
  });
});
