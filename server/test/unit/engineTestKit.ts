import {
  type Card,
  createDeck,
  PlayerActionType,
  PokerTable,
  type PokerTableConfig,
  SeatStatus,
} from '../../src/poker';
import { cards } from '../helpers/cards';

export const A = PlayerActionType;

/** Seeded PRNG (mulberry32) — reproducible fuzz; returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Deterministic Fisher–Yates for `PokerTableConfig.shuffle`. */
export function seededShuffle(rand: () => number): (deck: Card[]) => Card[] {
  return (deck) => {
    const out = [...deck];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = out[i]!;
      out[i] = out[j]!;
      out[j] = tmp;
    }
    return out;
  };
}

const key = (c: Card): string => `${c.rank}${c.suit}`;

/**
 * A `shuffle` that makes the engine draw exactly `drawOrder` first (the engine
 * pops from the end of the deck), then the remaining cards in any order.
 */
export function stackedDeck(drawOrder: readonly Card[]): (deck: Card[]) => Card[] {
  return () => {
    const used = new Set(drawOrder.map(key));
    if (used.size !== drawOrder.length) throw new Error('stackedDeck: duplicate card');
    const rest = createDeck().filter((c) => !used.has(key(c)));
    return [...rest, ...[...drawOrder].reverse()];
  };
}

/**
 * Rig a full hand. `dealOrder` = seat indexes in dealing order (clockwise
 * starting left of the button); `holes[seat]` = that seat's hole cards;
 * `board` = the 5 community cards. Burn cards are taken from the unused rest.
 */
export function riggedDeck(
  dealOrder: readonly number[],
  holes: Record<number, string>,
  board: string,
): (deck: Card[]) => Card[] {
  const holeCards = new Map(dealOrder.map((s) => [s, cards(holes[s] ?? '')]));
  const boardCards = cards(board);
  if (boardCards.length !== 5) throw new Error('riggedDeck: board must be 5 cards');
  const perPlayer = holeCards.get(dealOrder[0]!)!.length;
  const taken = new Set([...holeCards.values()].flat().concat(boardCards).map(key));
  const spare = createDeck().filter((c) => !taken.has(key(c)));
  const draw: Card[] = [];
  for (let round = 0; round < perPlayer; round++) {
    for (const seat of dealOrder) draw.push(holeCards.get(seat)![round]!);
  }
  draw.push(spare[0]!, boardCards[0]!, boardCards[1]!, boardCards[2]!);
  draw.push(spare[1]!, boardCards[3]!);
  draw.push(spare[2]!, boardCards[4]!);
  return stackedDeck(draw);
}

/** A table with `u0…` seated at seats 0…, one per stack. Rake off unless given. */
export function tableWith(
  stacks: readonly number[],
  config: Partial<PokerTableConfig> = {},
): PokerTable {
  const t = new PokerTable({
    smallBlind: 50,
    bigBlind: 100,
    maxSeats: Math.max(stacks.length, 2),
    rakePercent: 0,
    rakeCap: 0,
    ...config,
  });
  stacks.forEach((stack, i) => t.sitDown(`u${i}`, i, stack));
  return t;
}

/**
 * Drop every missed blind the hand start just recorded (audit E1). The older
 * fuzzers model a table where sitting back in is free, and keep testing the
 * betting / settlement core that way; the missed-blind rule has its own
 * suite (`missedBlinds.test.ts`). Call right after `startHand()`.
 */
export function forgiveMissedBlinds(t: PokerTable): void {
  for (const seat of t.seats) {
    seat.missedSmallBlind = false;
    seat.missedBigBlind = false;
  }
}

export interface BlindSpots {
  button: number;
  smallBlind: number;
  bigBlind: number;
}

/**
 * The dead button rule (audit E3) stated on its own, for the fuzzers: who is
 * dealt in and where the button and blinds are, given the seats that want to
 * play (none of them owing blinds) and where the blinds were last hand
 * (`null` = first hand). Shares no code with the engine.
 *
 *   • big blind: first willing seat after the last big blind;
 *   • small blind: the last big blind's seat — dead if nobody plays there;
 *   • button: the last small blind's seat — may be empty;
 *   • a seat between the button and the small blind waits one hand;
 *   • two players: the one who is not the big blind is button + small blind.
 */
export function deadButtonDeal(
  seatCount: number,
  willing: readonly number[],
  last: BlindSpots | null,
): BlindSpots & { dealt: number[] } {
  const ring = (from: number): number[] =>
    Array.from({ length: seatCount }, (_u, k) => (from + 1 + k) % seatCount);
  const sorted = [...willing].sort((a, b) => a - b);
  if (last === null) {
    const button = sorted[0]!;
    const rest = ring(button).filter((i) => i !== button && willing.includes(i));
    return sorted.length === 2
      ? { dealt: sorted, button, smallBlind: button, bigBlind: rest[0]! }
      : { dealt: sorted, button, smallBlind: rest[0]!, bigBlind: rest[1]! };
  }
  const bigBlind = ring(last.bigBlind).find((i) => willing.includes(i))!;
  const waiting: number[] = [];
  for (const i of ring(last.smallBlind)) {
    if (i === last.bigBlind) break;
    waiting.push(i);
  }
  const dealt = sorted.filter((i) => i === bigBlind || !waiting.includes(i));
  if (dealt.length >= 3) {
    return { dealt, button: last.smallBlind, smallBlind: last.bigBlind, bigBlind };
  }
  const other =
    dealt.find((i) => i !== bigBlind) ??
    ring(bigBlind)
      .reverse()
      .find((i) => i !== bigBlind && willing.includes(i))!;
  return {
    dealt: [bigBlind, other].sort((a, b) => a - b),
    button: other,
    smallBlind: other,
    bigBlind,
  };
}

/** Act for whoever is on the clock. */
export function act(t: PokerTable, action: PlayerActionType, amount = 0): void {
  const seat = t.seats[t.currentTurn];
  if (!seat?.userId) throw new Error('act(): nobody is to act');
  t.playerAction(seat.userId, action, amount);
}

/** Every chip on the table right now: stacks + the pot. */
export function chipsOnTable(t: PokerTable): number {
  return t.seats.reduce((sum, s) => sum + s.stack, 0) + t.pot;
}

export const stacksOf = (t: PokerTable): number[] => t.seats.map((s) => s.stack);
export const statusOf = (t: PokerTable): SeatStatus[] => t.seats.map((s) => s.status);

/* -------------------------------------------------------------------------- */
/*  Reference hand evaluator — deliberately naive, shares no code with the    */
/*  engine. Ranks ONE 5-card hand, then brute-forces every legal 5-card       */
/*  combination. Used by the evaluator comparison test and the engine fuzz.   */
/* -------------------------------------------------------------------------- */

const REF_RANKS = '23456789TJQKA';

/** Categories, worst → best. (A royal flush is just the ace-high straight flush.) */
export const REF_CATEGORY = [
  'HIGH_CARD',
  'PAIR',
  'TWO_PAIR',
  'THREE_OF_A_KIND',
  'STRAIGHT',
  'FLUSH',
  'FULL_HOUSE',
  'FOUR_OF_A_KIND',
  'STRAIGHT_FLUSH',
] as const;

/**
 * Rank exactly five cards as `[category, ...tiebreakers]`; compare two results
 * with `refCompare`. Category index follows `REF_CATEGORY`.
 */
export function refRank5(five: readonly Card[]): number[] {
  if (five.length !== 5) throw new Error('refRank5 needs exactly 5 cards');
  const values = five.map((c) => REF_RANKS.indexOf(c.rank) + 2).sort((a, b) => b - a);
  const flush = five.every((c) => c.suit === five[0]!.suit);

  const distinct = [...new Set(values)];
  let straightHigh = 0;
  if (distinct.length === 5) {
    if (values[0]! - values[4]! === 4) straightHigh = values[0]!;
    else if (values.join(',') === '14,5,4,3,2') straightHigh = 5; // the wheel
  }

  // How many of each value, biggest group first, then highest value first.
  const groups = distinct
    .map((v) => ({ v, n: values.filter((x) => x === v).length }))
    .sort((a, b) => b.n - a.n || b.v - a.v);
  const shape = groups.map((g) => g.n).join('');
  const byGroup = groups.map((g) => g.v);

  if (flush && straightHigh) return [8, straightHigh];
  if (shape === '41') return [7, ...byGroup];
  if (shape === '32') return [6, ...byGroup];
  if (flush) return [5, ...values];
  if (straightHigh) return [4, straightHigh];
  if (shape === '311') return [3, ...byGroup];
  if (shape === '221') return [2, ...byGroup];
  if (shape === '2111') return [1, ...byGroup];
  return [0, ...values];
}

/** > 0 ⇒ `a` is the better hand, 0 ⇒ tie. */
export function refCompare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function choose<T>(items: readonly T[], k: number): T[][] {
  if (k === 0) return [[]];
  if (items.length < k) return [];
  const [first, ...rest] = items;
  return [...choose(rest, k - 1).map((c) => [first as T, ...c]), ...choose(rest, k)];
}

function bestOf(candidates: readonly Card[][]): number[] {
  let best: number[] | null = null;
  for (const five of candidates) {
    const rank = refRank5(five);
    if (!best || refCompare(rank, best) > 0) best = rank;
  }
  if (!best) throw new Error('no 5-card combination');
  return best;
}

/** Hold'em: the best five of all the cards, any mix. */
export function refBestHoldem(hole: readonly Card[], board: readonly Card[]): number[] {
  return bestOf(choose([...hole, ...board], 5));
}

/** Omaha: exactly two hole cards + exactly three board cards. */
export function refBestOmaha(hole: readonly Card[], board: readonly Card[]): number[] {
  const out: Card[][] = [];
  for (const two of choose(hole, 2)) for (const three of choose(board, 3)) out.push([...two, ...three]);
  return bestOf(out);
}
