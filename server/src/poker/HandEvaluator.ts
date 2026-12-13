import { RANKS, SUITS, type Card, type Rank, type Suit } from './cards';
import { type HandResult, SeatStatus } from './types';

/**
 * HandEvaluator — showdown maths for No Limit Hold'em and the Omaha family.
 *
 *   • evaluateHand()      hold'em: best 5-card hand out of 7, single comparable score
 *   • evaluateOmahaHand() Omaha: best hand using exactly 2 hole + exactly 3 board
 *   • calculateSidePots() split contributions into main + side pots
 *   • awardPots()         run the showdown on a table: evaluate, split, pay out
 *
 * Design notes:
 *   • `evaluateHand` categorises the 7 cards directly (counts + one straight
 *     scan) instead of iterating all C(7,5)=21 combinations — one evaluation per
 *     player per showdown.
 *   • Every hand collapses to an integer `score`; comparing two hands is a
 *     single `-`. Higher is better. Equal scores tie (chop).
 */

/* -------------------------------------------------------------------------- */
/*  Hand ranking                                                              */
/* -------------------------------------------------------------------------- */

export enum HandRank {
  HIGH_CARD = 1,
  PAIR = 2,
  TWO_PAIR = 3,
  THREE_OF_A_KIND = 4,
  STRAIGHT = 5,
  FLUSH = 6,
  FULL_HOUSE = 7,
  FOUR_OF_A_KIND = 8,
  STRAIGHT_FLUSH = 9,
  ROYAL_FLUSH = 10,
}

export interface HandEvaluation {
  rank: HandRank;
  /** e.g. "FULL_HOUSE" — the `HandRank` key. */
  rankName: string;
  /** The chosen best 5 cards, most significant first. */
  cards: Card[];
  /**
   * Single comparable value: `rank` then 5 tiebreaker rank-values packed in
   * base 16. `a.score - b.score` > 0 ⇒ a wins, 0 ⇒ chop.
   */
  score: number;
  /** The 5 ordered tiebreaker rank-values (2..14, 0 = unused). */
  tiebreakers: number[];
}

/** '2'->2 … 'T'->10 'J'->11 'Q'->12 'K'->13 'A'->14 */
const RANK_VALUE = Object.fromEntries(RANKS.map((r, i) => [r, i + 2])) as Record<
  Rank,
  number
>;

const rankValue = (card: Card): number => RANK_VALUE[card.rank];

/* -------------------------------------------------------------------------- */
/*  1. evaluateHand                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Best 5-card poker hand from 2 hole cards + up to 5 community cards.
 *
 * Hold'em rules: any of the pooled cards may be used together (best 5-of-7).
 * For Omaha's "exactly 2 hole + exactly 3 board" rule, use `evaluateOmahaHand`.
 *
 * @param holeCards      the player's private cards (usually 2).
 * @param communityCards the shared board (usually 5).
 * @throws if fewer than 5 total cards, more than 7, or any card is duplicated.
 */
export function evaluateHand(
  holeCards: readonly Card[],
  communityCards: readonly Card[],
): HandEvaluation {
  const all = [...holeCards, ...communityCards];

  if (all.length < 5 || all.length > 7) {
    throw new Error(
      `evaluateHand expects 5–7 cards, got ${all.length}`,
    );
  }
  return evaluateBestFromPool(all);
}

/**
 * Omaha-family showdown rule: unlike hold'em, a player MUST use exactly 2 of
 * their hole cards and exactly 3 of the 5 board cards — never more, never
 * fewer of either. Tries every hole-pair × board-triple combination (up to
 * C(6,2)×C(5,3) = 150 for PLO6) and keeps the best resulting 5-card hand.
 *
 * @param holeCards      the player's private cards (4 for PLO4, 5/6 for PLO5/6).
 * @param communityCards the shared board — must be the full 5 cards.
 * @throws if fewer than 4 hole cards, the board isn't exactly 5 cards, or any
 *         card is duplicated.
 */
export function evaluateOmahaHand(
  holeCards: readonly Card[],
  communityCards: readonly Card[],
): HandEvaluation {
  if (holeCards.length < 4) {
    throw new Error(
      `evaluateOmahaHand expects at least 4 hole cards, got ${holeCards.length}`,
    );
  }
  if (communityCards.length !== 5) {
    throw new Error(
      `evaluateOmahaHand expects a full 5-card board, got ${communityCards.length}`,
    );
  }
  const seen = new Set(
    [...holeCards, ...communityCards].map((c) => `${c.rank}${c.suit}`),
  );
  if (seen.size !== holeCards.length + communityCards.length) {
    throw new Error('evaluateOmahaHand received duplicate cards');
  }

  let best: HandEvaluation | null = null;
  for (const holePair of kCombinations(holeCards, 2)) {
    for (const boardTriple of kCombinations(communityCards, 3)) {
      const candidate = evaluateBestFromPool([...holePair, ...boardTriple]);
      if (!best || candidate.score > best.score) best = candidate;
    }
  }
  return best!;
}

/** Every `k`-length combination of `items`, in lexicographic index order. */
function* kCombinations<T>(items: readonly T[], k: number): Generator<T[]> {
  const n = items.length;
  if (k > n) return;
  const indexes = Array.from({ length: k }, (_, i) => i);
  while (true) {
    yield indexes.map((i) => items[i]!);
    let i = k - 1;
    while (i >= 0 && indexes[i] === i + n - k) i--;
    if (i < 0) return;
    indexes[i]!++;
    for (let j = i + 1; j < k; j++) indexes[j] = indexes[j - 1]! + 1;
  }
}

/**
 * Categorise an already-validated pool of 5–7 unique cards and return its
 * single best 5-card hand. Shared core behind `evaluateHand` (7-card pool,
 * hold'em's free choice) and `evaluateOmahaHand` (5-card pool per combination).
 */
function evaluateBestFromPool(all: readonly Card[]): HandEvaluation {
  const seen = new Set(all.map((c) => `${c.rank}${c.suit}`));
  if (seen.size !== all.length) {
    throw new Error('evaluateHand received duplicate cards');
  }

  const byRankDesc = [...all].sort((a, b) => rankValue(b) - rankValue(a));

  // Rank multiplicities, ordered by count then value (pairs/trips/quads first).
  const countByValue = new Map<number, number>();
  for (const card of all) {
    const v = rankValue(card);
    countByValue.set(v, (countByValue.get(v) ?? 0) + 1);
  }
  const groups = [...countByValue.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || b.value - a.value);

  const trips = groups.filter((g) => g.count === 3);
  const pairs = groups.filter((g) => g.count === 2);
  const quad = groups.find((g) => g.count === 4);

  // Cards by suit; a flush needs 5+ of one suit.
  const bySuit = new Map<Suit, Card[]>();
  for (const card of all) {
    const list = bySuit.get(card.suit) ?? [];
    list.push(card);
    bySuit.set(card.suit, list);
  }
  let flushSuit: Suit | null = null;
  for (const suit of SUITS) {
    if ((bySuit.get(suit)?.length ?? 0) >= 5) {
      flushSuit = suit;
      break;
    }
  }

  const cardsOfValue = (value: number): Card[] =>
    all.filter((c) => rankValue(c) === value);

  /* 1. Straight flush / royal flush --------------------------------------- */
  if (flushSuit) {
    const flushCards = bySuit.get(flushSuit) as Card[];
    const sfHigh = bestStraightHigh(new Set(flushCards.map(rankValue)));
    if (sfHigh !== null) {
      const rank =
        sfHigh === 14 ? HandRank.ROYAL_FLUSH : HandRank.STRAIGHT_FLUSH;
      return build(rank, [sfHigh], pickStraight(flushCards, sfHigh));
    }
  }

  /* 2. Four of a kind --------------------------------------------------- */
  if (quad) {
    const kicker = byRankDesc.find((c) => rankValue(c) !== quad.value) as Card;
    return build(
      HandRank.FOUR_OF_A_KIND,
      [quad.value, rankValue(kicker)],
      [...cardsOfValue(quad.value), kicker],
    );
  }

  /* 3. Full house ----------------------------------------------------- */
  if (trips.length > 0) {
    const topTrips = trips[0]!;
    let pairValue = -1;
    if (trips.length > 1) pairValue = Math.max(pairValue, trips[1]!.value);
    if (pairs.length > 0) pairValue = Math.max(pairValue, pairs[0]!.value);
    if (pairValue > 0) {
      return build(
        HandRank.FULL_HOUSE,
        [topTrips.value, pairValue],
        [
          ...cardsOfValue(topTrips.value).slice(0, 3),
          ...cardsOfValue(pairValue).slice(0, 2),
        ],
      );
    }
  }

  /* 4. Flush -------------------------------------------------------- */
  if (flushSuit) {
    const flushTop5 = (bySuit.get(flushSuit) as Card[])
      .slice()
      .sort((a, b) => rankValue(b) - rankValue(a))
      .slice(0, 5);
    return build(HandRank.FLUSH, flushTop5.map(rankValue), flushTop5);
  }

  /* 5. Straight --------------------------------------------------- */
  const straightHigh = bestStraightHigh(new Set(all.map(rankValue)));
  if (straightHigh !== null) {
    return build(
      HandRank.STRAIGHT,
      [straightHigh],
      pickStraight(byRankDesc, straightHigh),
    );
  }

  /* 6. Three of a kind ----------------------------------------- */
  if (trips.length > 0) {
    const t = trips[0]!;
    const kickers = byRankDesc
      .filter((c) => rankValue(c) !== t.value)
      .slice(0, 2);
    return build(
      HandRank.THREE_OF_A_KIND,
      [t.value, ...kickers.map(rankValue)],
      [...cardsOfValue(t.value).slice(0, 3), ...kickers],
    );
  }

  /* 7. Two pair --------------------------------------------- */
  if (pairs.length >= 2) {
    const hi = pairs[0]!;
    const lo = pairs[1]!;
    const kicker = byRankDesc.find(
      (c) => rankValue(c) !== hi.value && rankValue(c) !== lo.value,
    ) as Card;
    return build(
      HandRank.TWO_PAIR,
      [hi.value, lo.value, rankValue(kicker)],
      [
        ...cardsOfValue(hi.value).slice(0, 2),
        ...cardsOfValue(lo.value).slice(0, 2),
        kicker,
      ],
    );
  }

  /* 8. One pair ------------------------------------------- */
  if (pairs.length === 1) {
    const p = pairs[0]!;
    const kickers = byRankDesc
      .filter((c) => rankValue(c) !== p.value)
      .slice(0, 3);
    return build(
      HandRank.PAIR,
      [p.value, ...kickers.map(rankValue)],
      [...cardsOfValue(p.value).slice(0, 2), ...kickers],
    );
  }

  /* 9. High card -------------------------------------- */
  const top5 = byRankDesc.slice(0, 5);
  return build(HandRank.HIGH_CARD, top5.map(rankValue), top5);
}

/** `a.score - b.score` — positive ⇒ `a` is the better hand, 0 ⇒ chop. */
export function compareEvaluations(
  a: HandEvaluation,
  b: HandEvaluation,
): number {
  return a.score - b.score;
}

/**
 * Highest run of 5 consecutive rank-values present in `values`. Aces play high
 * or low (A-2-3-4-5 "wheel" ⇒ returns 5). `null` when there is no straight.
 */
function bestStraightHigh(values: ReadonlySet<number>): number | null {
  const set = new Set(values);
  if (set.has(14)) set.add(1); // wheel: treat the ace as a 1
  for (let high = 14; high >= 5; high--) {
    if ([0, 1, 2, 3, 4].every((k) => set.has(high - k))) return high;
  }
  return null;
}

/** Pull one card per rank-value of the `high`-topped straight out of `pool`. */
function pickStraight(pool: readonly Card[], high: number): Card[] {
  const wanted =
    high === 5
      ? [5, 4, 3, 2, 14] // wheel
      : [high, high - 1, high - 2, high - 3, high - 4];
  const out: Card[] = [];
  for (const value of wanted) {
    const card = pool.find((c) => rankValue(c) === value);
    if (card) out.push(card);
  }
  return out;
}

/** Pack a category + tiebreakers into `HandEvaluation`. */
function build(
  rank: HandRank,
  tiebreakers: number[],
  cards: Card[],
): HandEvaluation {
  const tb = [...tiebreakers];
  while (tb.length < 5) tb.push(0);
  tb.length = 5;

  // base-16 packing: max rank-value is 14, so 4 bits each; rank ≤ 10.
  let score = rank;
  for (const t of tb) score = score * 16 + t;

  return {
    rank,
    rankName: HandRank[rank] as string,
    cards: cards.slice(0, 5),
    score,
    tiebreakers: tb,
  };
}

/* -------------------------------------------------------------------------- */
/*  2. calculateSidePots                                                      */
/* -------------------------------------------------------------------------- */

export interface PotContributor {
  seatIndex: number;
  /** Total chips this seat put into the pot this hand. */
  contributed: number;
  /** False ⇒ folded: the chips still count, but the seat cannot win. */
  eligible: boolean;
}

export interface Pot {
  amount: number;
  /** Seat indexes that can win this pot (ascending). */
  eligibleSeatIndexes: number[];
}

/**
 * Split contributions into a main pot and side pots.
 *
 * Walks the distinct contribution levels from low to high. Each layer holds
 * `(level - prevLevel) * (contributors who reached this level)` chips and is
 * won by the *eligible* seats among them. Adjacent layers with an identical
 * eligible set are merged. Chips at a layer with no eligible winner (everyone
 * there folded) roll up into the next pot.
 */
export function calculateSidePots(contributors: readonly PotContributor[]): Pot[] {
  const live = contributors.filter((c) => c.contributed > 0);
  if (live.length === 0) return [];

  const levels = [...new Set(live.map((c) => c.contributed))].sort(
    (a, b) => a - b,
  );

  const pots: Pot[] = [];
  let prevLevel = 0;
  let carry = 0;

  for (const level of levels) {
    const reached = live.filter((c) => c.contributed >= level);
    const amount = (level - prevLevel) * reached.length + carry;
    const eligible = reached
      .filter((c) => c.eligible)
      .map((c) => c.seatIndex)
      .sort((a, b) => a - b);
    prevLevel = level;

    if (eligible.length === 0) {
      carry = amount; // dead chips: fold them into the next (higher) pot
      continue;
    }
    carry = 0;

    const last = pots[pots.length - 1];
    if (last && sameSeats(last.eligibleSeatIndexes, eligible)) {
      last.amount += amount;
    } else {
      pots.push({ amount, eligibleSeatIndexes: eligible });
    }
  }

  // No higher pot to absorb trailing dead chips — attach to the last pot.
  if (carry > 0) {
    const last = pots[pots.length - 1];
    if (last) {
      last.amount += carry;
    } else {
      // Every chip in the middle is dead money (its owners folded / left) and
      // the only live seats put in nothing — e.g. both blinds walk away before
      // the first player acts. The live seats win it; it must not vanish.
      const eligible = contributors
        .filter((c) => c.eligible)
        .map((c) => c.seatIndex)
        .sort((a, b) => a - b);
      if (eligible.length > 0) pots.push({ amount: carry, eligibleSeatIndexes: eligible });
    }
  }

  return pots;
}

/** A contribution to a hand that is still being played — see `calculateLivePots`. */
export interface LivePotContributor {
  seatIndex: number;
  /** Total chips this seat put in this hand so far. */
  contributed: number;
  /** False ⇒ folded / gone: the chips still count, but the seat cannot win. */
  eligible: boolean;
  /** No chips behind — can only win the pots their contribution reached. */
  allIn: boolean;
}

/**
 * The pots of a hand **in progress**, for display.
 *
 * Unlike `calculateSidePots` (which settles a finished hand and so layers on
 * every distinct contribution), bets here may still be unanswered, so a new
 * pot starts only at an **all-in** level. A seat that can still act is
 * eligible for every pot; an all-in seat for the pots up to its own level;
 * a folded seat for none. Layers with the same eligible seats are merged and
 * empty layers dropped, so with no all-in there is exactly one pot.
 *
 * `Σ amount` always equals `Σ contributed`.
 */
export function calculateLivePots(
  contributors: readonly LivePotContributor[],
): Pot[] {
  const caps = [
    ...new Set(
      contributors
        .filter((c) => c.eligible && c.allIn && c.contributed > 0)
        .map((c) => c.contributed),
    ),
  ].sort((a, b) => a - b);

  const pots: Pot[] = [];
  let prev = 0;
  let carry = 0;
  for (const cap of [...caps, Infinity]) {
    const floor = prev;
    const amount =
      contributors.reduce(
        (sum, c) => sum + Math.max(0, Math.min(c.contributed, cap) - floor),
        0,
      ) + carry;
    prev = cap;
    if (amount === 0) continue;

    const eligible = contributors
      .filter((c) => c.eligible && (!c.allIn || c.contributed >= cap))
      .map((c) => c.seatIndex)
      .sort((a, b) => a - b);
    if (eligible.length === 0) {
      carry = amount; // dead chips: roll into the next pot
      continue;
    }
    carry = 0;

    const last = pots[pots.length - 1];
    if (last && sameSeats(last.eligibleSeatIndexes, eligible)) {
      last.amount += amount;
    } else {
      pots.push({ amount, eligibleSeatIndexes: eligible });
    }
  }

  if (carry > 0) {
    const last = pots[pots.length - 1];
    if (last) last.amount += carry;
    else pots.push({ amount: carry, eligibleSeatIndexes: [] });
  }
  return pots;
}

/**
 * The unmatched part of the biggest bet: if exactly one seat put in strictly
 * more than everyone else and can still win, the excess was never called.
 * `null` when every chip is matched.
 */
export function findUncalledBet(
  contributors: readonly { seatIndex: number; contributed: number; eligible: boolean }[],
): { seatIndex: number; amount: number } | null {
  if (contributors.length === 0) return null;
  const sorted = [...contributors].sort((a, b) => b.contributed - a.contributed);
  const top = sorted[0]!;
  const secondLevel = sorted[1]?.contributed ?? 0;
  if (!top.eligible || top.contributed <= secondLevel) return null;
  return { seatIndex: top.seatIndex, amount: top.contributed - secondLevel };
}

function sameSeats(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}


/* -------------------------------------------------------------------------- */
/*  Rake                                                                      */
/* -------------------------------------------------------------------------- */

/** Legacy default rake (5%) in basis points, used only when a table doesn't specify one. */
export const DEFAULT_RAKE_BPS = 500;
/** Highest rake a table may configure: 100% in basis points. */
export const MAX_RAKE_BPS = 10_000;
/** Legacy default rake cap, in big blinds, used only when a table doesn't specify one. */
export const RAKE_CAP_BIG_BLINDS = 3;

/**
 * Rake for one finished hand, in cents (see `money.ts`), exact to the cent.
 *
 *   rake = floor(potCents × rakeBps / 10000), then min(cap, pot)
 *
 * **Sub-cent rule: round down.** Whatever fraction of a cent the percentage
 * produces stays with the player — the house never takes more than the
 * configured percentage (12.50 at 5% = 0.625 ⇒ rake 0.62). Integer/BigInt
 * math only; no float ever touches the pot.
 *
 * **No flop, no drop (Sprint 23):** a hand that ends before the flop is dealt
 * (`communityCardCount < 3` — a preflop fold win) is never raked. A preflop
 * all-in still runs the board out, so it *is* raked. (Sprint 19 had briefly
 * raked preflop folds too.)
 *
 * `rakeBps` is the table's `Table.feeBps`: a whole number of basis points
 * (500 = 5%, 50 = 0.5%), so every 0.5% step is exact. `rakeCap` is the
 * table's `Table.feeCapCents`:
 * `0` ⇒ uncapped; `undefined` ⇒ the legacy `RAKE_CAP_BIG_BLINDS × bigBlind`.
 * The result is always clamped to `potCents`.
 */
export function computeRake(
  potCents: number,
  communityCardCount: number,
  bigBlind: number,
  rakeBps: number = DEFAULT_RAKE_BPS,
  rakeCap?: number,
): number {
  assertRakeBps(rakeBps);
  if (communityCardCount < 3 || potCents <= 0 || bigBlind <= 0 || rakeBps === 0) {
    return 0;
  }
  // BigInt: exact for any pot; the quotient is floored (sub-cent stays with the players).
  const pct = Number((BigInt(potCents) * BigInt(rakeBps)) / 10_000n);
  const cap =
    rakeCap === undefined
      ? RAKE_CAP_BIG_BLINDS * bigBlind
      : rakeCap > 0
        ? rakeCap
        : Infinity; // explicit 0 ⇒ uncapped (mirrors `Table.feeCap`)
  return Math.min(pct, cap, potCents);
}

/** Throws unless `bps` is a whole number of basis points in 0..10000. */
export function assertRakeBps(bps: number): void {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > MAX_RAKE_BPS) {
    throw new Error(`rakeBps must be a whole number 0–${MAX_RAKE_BPS}, got ${bps}`);
  }
}

/* -------------------------------------------------------------------------- */
/*  3. awardPots / awardUncontested                                           */
/* -------------------------------------------------------------------------- */

/** The slice of a table `awardPots` needs. Both `PokerTable` and
 *  `PokerTableState` satisfy this structurally. Mutated in place.
 *  All money is integer cents. */
export interface AwardableTable {
  seats: {
    index: number;
    status: SeatStatus;
    stack: number;
    holeCards: Card[];
    committedThisHand: number;
    /** Part of `committedThisHand` posted dead (missed small blind) — never a bet. */
    deadThisHand?: number;
  }[];
  communityCards: Card[];
  pot: number;
  bigBlind: number;
  /** Odd-cent split remainders go to the first winner left of this seat. */
  dealerButtonPosition: number;
  lastHandResult: HandResult | null;
  /** This table's configured rake in basis points — see `computeRake`. */
  rakeBps: number;
  /** Rake cap in cents; `0` ⇒ uncapped, `undefined` ⇒ legacy cap. */
  rakeCap?: number;
  /**
   * Hole cards dealt per player — 2 for hold'em, 4/5/6 for the Omaha family.
   * Anything over 2 switches showdown evaluation to `evaluateOmahaHand`'s
   * "exactly 2 hole + exactly 3 board" rule instead of hold'em's free choice.
   */
  holeCardsPerPlayer: number;
  /**
   * Chips committed this hand by players who stood up mid-hand (their seat is
   * already wiped). Settled as folded, ineligible contributions — dead money.
   */
  departedContributions?: readonly number[];
}

/** One winner's slice of one pot. All cents. `gross = rake + net`. */
export interface WinnerShare {
  seatIndex: number;
  /** Pot share before rake — what the table displays as "+X". */
  gross: number;
  /** This share's part of the hand's rake. Internal/admin only — never broadcast. */
  rake: number;
  /** `gross - rake`: what actually lands on the stack. */
  net: number;
}

export interface PotAward {
  potIndex: number;
  /** Pot size before rake, in cents. */
  amount: number;
  /** Rake taken out of this pot, in cents. */
  rake: number;
  eligibleSeatIndexes: number[];
  /** Winners in odd-cent order: clockwise starting left of the button. */
  winnerSeatIndexes: number[];
  perWinner: WinnerShare[];
  /** Evaluated hands of every seat contesting this pot (empty on a fold win). */
  showdown: { seatIndex: number; evaluation: HandEvaluation }[];
}

export interface AwardResult {
  awards: PotAward[];
  /** Per-seat totals across all pots (cents). */
  payouts: {
    seatIndex: number;
    gross: number;
    rake: number;
    net: number;
    /** The seat's stack after everything was paid. */
    finalStack: number;
  }[];
  /** Σ pot amounts before rake (after any uncalled bet was returned). */
  potTotal: number;
  /** Σ net payouts. Always `potTotal - rake`. */
  totalAwarded: number;
  /** Cents removed as rake. Internal/admin only — never broadcast. */
  rake: number;
  /** An uncalled final bet returned to its bettor before the split, if any. */
  uncalledReturned: { seatIndex: number; amount: number } | null;
}

/**
 * Run the showdown: return any uncalled bet, build the pots, rake, evaluate
 * every live hand once, and pay the winners.
 *
 * Mutates `table`: adds winnings (and any returned bet) to `seats[].stack`,
 * zeroes `table.pot`, and writes `table.lastHandResult`.
 */
export function awardPots(table: AwardableTable): AwardResult {
  const isOmaha = table.holeCardsPerPlayer > 2;
  const seatByIndex = new Map(table.seats.map((s) => [s.index, s]));
  const evalCache = new Map<number, HandEvaluation>();
  const evaluate = (seatIndex: number): HandEvaluation => {
    const cached = evalCache.get(seatIndex);
    if (cached) return cached;
    const seat = seatByIndex.get(seatIndex)!;
    const evaluation = isOmaha
      ? evaluateOmahaHand(seat.holeCards, table.communityCards)
      : evaluateHand(seat.holeCards, table.communityCards);
    evalCache.set(seatIndex, evaluation);
    return evaluation;
  };

  return settleHand(table, false, (pot) => {
    const showdown = pot.eligibleSeatIndexes.map((seatIndex) => ({
      seatIndex,
      evaluation: evaluate(seatIndex),
    }));
    const bestScore = Math.max(...showdown.map((s) => s.evaluation.score));
    const winners = showdown
      .filter((s) => s.evaluation.score === bestScore)
      .map((s) => s.seatIndex);
    return { winners, showdown };
  });
}

/**
 * Everyone else folded: return the winner's uncalled bet, rake the rest and
 * pay it to them. Same money rules as `awardPots` (no cards evaluated).
 */
export function awardUncontested(table: AwardableTable): AwardResult {
  return settleHand(table, true, (pot) => ({
    winners: pot.eligibleSeatIndexes,
    showdown: [],
  }));
}

/**
 * Shared settlement core. Every amount is integer cents, and on return:
 *
 *   Σ committedThisHand = potTotal + uncalledReturned
 *   potTotal            = rake + Σ net          (asserted — throws otherwise)
 *
 * Rake is computed once on the whole hand (so a per-hand cap applies once),
 * then spread across the pots in proportion to their size (floor, leftover
 * cents to the earliest pot that can take one — main pot first). Within a pot,
 * the gross and the net are each split evenly between the winners; odd cents
 * go one each to the winners in clockwise order starting left of the button.
 * Because both splits use the same order, `rake = gross - net` is never
 * negative for any winner.
 */
function settleHand(
  table: AwardableTable,
  uncontested: boolean,
  pickWinners: (pot: Pot) => {
    winners: number[];
    showdown: PotAward['showdown'];
  },
): AwardResult {
  const departed = table.departedContributions ?? [];
  const committedTotal =
    table.seats.reduce((sum, s) => sum + s.committedThisHand, 0) +
    departed.reduce((sum, c) => sum + c, 0);
  const isLive = (s: { status: SeatStatus }): boolean =>
    s.status === SeatStatus.ACTIVE || s.status === SeatStatus.ALL_IN;
  const contributors: PotContributor[] = [
    ...table.seats
      // A live seat counts even with nothing in yet: it can still win dead money.
      .filter((s) => s.committedThisHand > 0 || isLive(s))
      .map((s) => ({
        seatIndex: s.index,
        contributed: s.committedThisHand - (s.deadThisHand ?? 0),
        eligible: isLive(s),
      })),
    // Seat index is irrelevant for an ineligible contributor; keep it unique.
    // Dead money = chips of players who stood up + missed blinds posted dead.
    ...[...departed, ...table.seats.map((s) => s.deadThisHand ?? 0)]
      .filter((c) => c > 0)
      .map((c, i) => ({ seatIndex: -1 - i, contributed: c, eligible: false })),
  ];

  const seatByIndex = new Map(table.seats.map((s) => [s.index, s]));

  /* Return an uncalled bet: if one seat put in strictly more than everyone
     else, the excess was never matched and goes straight back — unraked. */
  const uncalledReturned = findUncalledBet(contributors);
  if (uncalledReturned) {
    contributors.find((c) => c.seatIndex === uncalledReturned.seatIndex)!.contributed -=
      uncalledReturned.amount;
    const seat = seatByIndex.get(uncalledReturned.seatIndex);
    if (seat) seat.stack += uncalledReturned.amount;
  }

  const pots = calculateSidePots(contributors);
  const potTotal = pots.reduce((sum, p) => sum + p.amount, 0);

  const rake = computeRake(
    potTotal,
    table.communityCards.length,
    table.bigBlind,
    table.rakeBps,
    table.rakeCap,
  );
  const rakeByPot = allocateRake(rake, pots);

  const n = table.seats.length;
  const button = table.dealerButtonPosition;
  // Clockwise distance from the seat left of the button (button itself last).
  const oddCentOrder = (seatIndex: number): number =>
    button < 0 ? seatIndex : (seatIndex - button - 1 + n) % n;

  const totals = new Map<number, { gross: number; rake: number; net: number }>();
  const awards: PotAward[] = pots.map((pot, potIndex) => {
    const { winners, showdown } = pickWinners(pot);
    const ordered = [...winners].sort(
      (a, b) => oddCentOrder(a) - oddCentOrder(b),
    );
    const potRake = rakeByPot[potIndex]!;
    const grossSplit = splitEvenly(pot.amount, ordered.length);
    const netSplit = splitEvenly(pot.amount - potRake, ordered.length);

    const perWinner: WinnerShare[] = ordered.map((seatIndex, i) => {
      const gross = grossSplit[i]!;
      const net = netSplit[i]!;
      const share = { seatIndex, gross, rake: gross - net, net };
      const t = totals.get(seatIndex) ?? { gross: 0, rake: 0, net: 0 };
      t.gross += share.gross;
      t.rake += share.rake;
      t.net += share.net;
      totals.set(seatIndex, t);
      return share;
    });

    return {
      potIndex,
      amount: pot.amount,
      rake: potRake,
      eligibleSeatIndexes: pot.eligibleSeatIndexes,
      winnerSeatIndexes: ordered,
      perWinner,
      showdown,
    };
  });

  let totalAwarded = 0;
  for (const [seatIndex, t] of totals) {
    const seat = seatByIndex.get(seatIndex);
    if (seat) seat.stack += t.net;
    totalAwarded += t.net;
  }

  // Money must balance to the cent — refuse to finish a hand that doesn't.
  const grossPaid = awards.reduce(
    (sum, a) => sum + a.perWinner.reduce((s, w) => s + w.gross, 0),
    0,
  );
  const returned = uncalledReturned?.amount ?? 0;
  if (
    table.pot !== committedTotal ||
    potTotal !== rake + totalAwarded ||
    grossPaid !== potTotal ||
    committedTotal !== potTotal + returned ||
    [...totals.values()].some((t) => t.rake < 0 || t.net < 0)
  ) {
    throw new Error(
      `settlement does not balance: committed=${committedTotal} pot=${potTotal} ` +
        `rake=${rake} net=${totalAwarded} gross=${grossPaid} returned=${returned}`,
    );
  }

  const allWinners = [...totals.keys()].sort(
    (a, b) => oddCentOrder(a) - oddCentOrder(b),
  );
  table.pot = 0;
  table.lastHandResult = {
    uncontested,
    potAwarded: totalAwarded,
    winnerSeatIndexes: allWinners,
  };

  return {
    awards,
    payouts: allWinners.map((seatIndex) => ({
      seatIndex,
      ...totals.get(seatIndex)!,
      finalStack: seatByIndex.get(seatIndex)?.stack ?? 0,
    })),
    potTotal,
    totalAwarded,
    rake,
    uncalledReturned,
  };
}

/**
 * Spread `rake` over `pots` in proportion to their size. Floor each share,
 * then hand the leftover cents one at a time to the earliest pot (main pot
 * first) that still has room. Never takes more from a pot than it holds.
 */
function allocateRake(rake: number, pots: readonly Pot[]): number[] {
  const total = pots.reduce((sum, p) => sum + p.amount, 0);
  if (rake <= 0 || total <= 0) return pots.map(() => 0);
  const shares = pots.map((p) =>
    Number((BigInt(rake) * BigInt(p.amount)) / BigInt(total)),
  );
  let leftover = rake - shares.reduce((a, b) => a + b, 0);
  while (leftover > 0) {
    const i = shares.findIndex((s, idx) => s < pots[idx]!.amount);
    if (i < 0) break; // unreachable: rake ≤ total
    shares[i]! += 1;
    leftover -= 1;
  }
  return shares;
}

/** `amount` split into `ways` integer parts; the first `amount % ways` get +1. */
function splitEvenly(amount: number, ways: number): number[] {
  if (ways <= 0) return [];
  const base = Math.floor(amount / ways);
  const odd = amount - base * ways;
  return Array.from({ length: ways }, (_, i) => base + (i < odd ? 1 : 0));
}

/**
 * Which of a player's cards make their best 5, split by where they came from.
 * `HandEvaluation.cards` holds the actual card objects drawn from the pool,
 * so identity (rank + suit) is exact. Hold'em: any mix of 0–2 hole cards;
 * Omaha: always exactly 2 hole + 3 board.
 */
export function splitUsedCards(
  evaluation: HandEvaluation,
  holeCards: readonly Card[],
): { holeCards: Card[]; boardCards: Card[] } {
  const key = (c: Card): string => `${c.rank}${c.suit}`;
  const hole = new Set(holeCards.map(key));
  const used = { holeCards: [] as Card[], boardCards: [] as Card[] };
  for (const card of evaluation.cards) {
    (hole.has(key(card)) ? used.holeCards : used.boardCards).push({ ...card });
  }
  return used;
}
