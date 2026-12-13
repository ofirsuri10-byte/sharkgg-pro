import { createDeck, RANKS, type Card, type Rank, type Suit } from './cards';
import { evaluateHand, evaluateOmahaHand } from './HandEvaluator';
import type { PokerTable } from './PokerTable';
import { PlayerActionType, SeatStatus, type Seat } from './types';

/**
 * MockPlayerAI — decision-making for "God Mode" synthetic table occupants
 * (`mockSeatUser` in `TableController`).
 *
 * Each mock player is dealt a fixed, randomized style (`MockPlayerStyle`) —
 * a small set of thresholds loosely modelled on the classic tight/loose ×
 * passive/aggressive quadrant.
 *
 * Preflop: a Chen-formula-style estimate off the hole cards alone, against
 * the style's thresholds and the price it's facing.
 *
 * Postflop: deliberately NOT a "hand category → action" table (a straight is
 * a monster on K-8-3-2 and a bluff-catcher on a four-flush board). Instead
 * every decision is driven by a situational read (`readPostflopSituation`):
 *
 *   - equity    Monte Carlo showdown equity against the actual number of
 *               live opponents (multiway pots automatically dilute it), run
 *               out over the cards still to come, with opponents' hands drawn
 *               from a softly tightened range (they didn't fold preflop).
 *               Only public info + the bot's own hole cards — never another
 *               seat's cards.
 *   - strength  equity rescaled against a fair share of the pot
 *               (1 / players), so "ahead of the field" means the same thing
 *               heads-up and 4-way.
 *   - draw      equity minus "if it were checked down right now" equity
 *               (hold'em) — separates made hands from drawing hands for
 *               semi-bluffs.
 *   - texture   board wetness (live flush/straight draws with cards to come)
 *               and "scary" (a flush/straight/boat is already possible from
 *               the board) — drives protection sizing vs. pot control and
 *               how disguised a strong hand is on the river.
 *   - street    cards to come: protection and trapping only exist before
 *               the river; the river is pure value/bluff-catch.
 *   - SPR       effective stack vs pot: low SPR + strong ⇒ get it in.
 *   - price     pot odds when facing a bet, plus a re-raise brake when the
 *               bot has already put chips in this street (no 3-bet wars).
 *
 * This module is pure decision logic — it never mutates the table or talks
 * to sockets; the caller (`TableController`) applies the returned action via
 * `PokerTable.playerAction` and broadcasts the result.
 */

export enum MockPlayerStyle {
  TIGHT_AGGRESSIVE = 'TIGHT_AGGRESSIVE',
  LOOSE_AGGRESSIVE = 'LOOSE_AGGRESSIVE',
  TIGHT_PASSIVE = 'TIGHT_PASSIVE',
  LOOSE_PASSIVE = 'LOOSE_PASSIVE',
}

export interface MockDecision {
  action: PlayerActionType;
  /** Only set for RAISE — the total "raise to" amount for this street. */
  amount?: number;
}

interface StyleProfile {
  /* ---- preflop (Chen-score space) ---- */
  /** Minimum (noisy) hand strength needed to continue facing a bet. */
  playThreshold: number;
  /** Minimum (noisy) hand strength that opens up a bet/raise. */
  raiseThreshold: number;
  /** How much a bet's size relative to the pot pushes the fold threshold up. */
  potOddsSensitivity: number;
  /** Chance of betting/raising anyway on a whim, independent of strength. */
  bluffFrequency: number;
  /** Fraction of pot used to size a bet/raise (midpoint of a small range). */
  betSizing: number;

  /* ---- postflop (relative-strength space, see `PostflopSituation.strength`) ---- */
  /** Strength needed to bet for value when checked to. */
  valueLine: number;
  /** Strength needed to raise when facing a bet. */
  raiseLine: number;
  /** Equity the style will give up vs. exact pot odds when calling (looseness). */
  callSlack: number;
  /** Chance to slow-play a near-nut hand on a dry board with cards to come. */
  trapFrequency: number;
  /** Chance to bet/raise a real draw with cards to come (fold equity + outs). */
  semiBluffFrequency: number;
  /** Multiplier on the situational bet size. */
  sizingBias: number;
}

// Balanced God Mode bots: defend cheap opens (no fold-fest) but do NOT
// endlessly 3-bet each other — re-raises need real strength.
const STYLE_PROFILES: Record<MockPlayerStyle, StyleProfile> = {
  [MockPlayerStyle.TIGHT_AGGRESSIVE]: {
    playThreshold: 0.26,
    raiseThreshold: 0.55,
    potOddsSensitivity: 0.16,
    bluffFrequency: 0.05,
    betSizing: 0.6,
    valueLine: 0.42,
    raiseLine: 0.64,
    callSlack: 0.02,
    trapFrequency: 0.15,
    semiBluffFrequency: 0.35,
    sizingBias: 1,
  },
  [MockPlayerStyle.LOOSE_AGGRESSIVE]: {
    playThreshold: 0.16,
    raiseThreshold: 0.48,
    potOddsSensitivity: 0.1,
    bluffFrequency: 0.1,
    betSizing: 0.7,
    valueLine: 0.36,
    raiseLine: 0.57,
    callSlack: 0.05,
    trapFrequency: 0.1,
    semiBluffFrequency: 0.5,
    sizingBias: 1.1,
  },
  [MockPlayerStyle.TIGHT_PASSIVE]: {
    playThreshold: 0.32,
    raiseThreshold: 0.72,
    potOddsSensitivity: 0.2,
    bluffFrequency: 0.02,
    betSizing: 0.5,
    valueLine: 0.52,
    raiseLine: 0.72,
    callSlack: 0,
    trapFrequency: 0.3,
    semiBluffFrequency: 0.1,
    sizingBias: 0.85,
  },
  [MockPlayerStyle.LOOSE_PASSIVE]: {
    playThreshold: 0.14,
    raiseThreshold: 0.78,
    potOddsSensitivity: 0.08,
    bluffFrequency: 0.03,
    betSizing: 0.45,
    valueLine: 0.56,
    raiseLine: 0.76,
    callSlack: 0.07,
    trapFrequency: 0.3,
    semiBluffFrequency: 0.08,
    sizingBias: 0.8,
  },
};

/** Mild TAG lean — still mixed, not a LAG raise farm. */
export function randomMockPlayerStyle(): MockPlayerStyle {
  const weighted: MockPlayerStyle[] = [
    MockPlayerStyle.TIGHT_AGGRESSIVE,
    MockPlayerStyle.TIGHT_AGGRESSIVE,
    MockPlayerStyle.TIGHT_AGGRESSIVE,
    MockPlayerStyle.LOOSE_AGGRESSIVE,
    MockPlayerStyle.TIGHT_PASSIVE,
    MockPlayerStyle.LOOSE_PASSIVE,
  ];
  return weighted[Math.floor(Math.random() * weighted.length)]!;
}

/* -------------------------------------------------------------------------- */
/*  Preflop hand strength (0..1, higher is better)                            */
/* -------------------------------------------------------------------------- */

const RANK_VALUE = Object.fromEntries(
  RANKS.map((r, i) => [r, i + 2]),
) as Record<Rank, number>;

/** Chen-formula points for a single card (A=10 down to 2=1). */
function chenHighCardPoints(value: number): number {
  if (value === 14) return 10; // Ace
  if (value === 13) return 8; // King
  if (value === 12) return 7; // Queen
  if (value === 11) return 6; // Jack
  return value / 2; // 10..2 -> 5..1
}

/**
 * Chen-formula-style strength for one 2-card combo, normalized to ~0..1
 * (AA scores 1; the weakest hands score near 0). Standard Chen tops out at
 * 20 points (pocket aces); everything else naturally falls under that.
 */
function chenScore(a: Card, b: Card): number {
  const hi = Math.max(RANK_VALUE[a.rank], RANK_VALUE[b.rank]);
  const lo = Math.min(RANK_VALUE[a.rank], RANK_VALUE[b.rank]);

  let points = chenHighCardPoints(hi);
  if (hi === lo) {
    points = Math.max(points * 2, 5); // pair
  } else {
    if (a.suit === b.suit) points += 2; // suited
    const gap = hi - lo - 1;
    if (gap === 1) points -= 1;
    else if (gap === 2) points -= 2;
    else if (gap === 3) points -= 4;
    else if (gap >= 4) points -= 5;
    // Both cards under a queen and 0-1 gap: live straight-both-ways draw.
    if (gap <= 1 && hi <= 12) points += 1;
  }
  return Math.max(points, 0) / 20;
}

/**
 * Preflop strength with no board yet: for hold'em this is just `chenScore`
 * on the pair; for Omaha (4-6 hole cards) a player keeps exactly 2 at
 * showdown, so use the best 2-card combo the hand contains as the estimate —
 * a reasonable stand-in for full Omaha preflop equity tables.
 */
function estimatePreflopStrength(holeCards: readonly Card[]): number {
  let best = 0;
  for (let i = 0; i < holeCards.length; i++) {
    for (let j = i + 1; j < holeCards.length; j++) {
      best = Math.max(best, chenScore(holeCards[i]!, holeCards[j]!));
    }
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/*  Postflop read: equity + board texture                                     */
/* -------------------------------------------------------------------------- */

/**
 * Monte Carlo budget. Hold'em is cheap (~10ms for 400 trials 6-way). An Omaha
 * showdown costs C(hole,2)×10 combos per player, so its trial count is scaled
 * down to a fixed evaluation budget to keep a decision from stalling the
 * event loop (PLO6 6-way would otherwise take ~150ms).
 */
const EQUITY_TRIALS_HOLDEM = 400;
const OMAHA_COMBO_BUDGET = 12_000;
const EQUITY_TRIALS_OMAHA_MIN = 30;
const EQUITY_TRIALS_OMAHA_MAX = 120;
/** Opponents still in postflop didn't fold preflop — soft floor on their Chen score. */
const OPPONENT_RANGE_FLOOR = 0.15;
/** Re-draws allowed per opponent hand below the floor (soft filter, not a hard cut). */
const OPPONENT_RANGE_REDRAWS = 3;

interface EquityRead {
  /** Share of the pot won at showdown after the full run-out, 0..1. */
  equity: number;
  /**
   * Share won if the hand were checked down on the *current* board, 0..1.
   * Hold'em only (Omaha's 2+3 rule needs a full board); `null` otherwise.
   */
  equityNow: number | null;
}

const cardKey = (c: Card): string => `${c.rank}${c.suit}`;

/**
 * Monte Carlo showdown equity vs `opponents` unknown hands. Uses only the
 * bot's own hole cards and the public board — other seats' hole cards are
 * never read.
 */
function estimateEquity(
  holeCards: readonly Card[],
  board: readonly Card[],
  opponents: number,
  holeCardsPerPlayer: number,
  rangeFloor: number,
): EquityRead {
  const isOmaha = holeCardsPerPlayer > 2;
  const known = new Set([...holeCards, ...board].map(cardKey));
  const stub = createDeck().filter((c) => !known.has(cardKey(c)));
  const combosPerHand = ((holeCardsPerPlayer * (holeCardsPerPlayer - 1)) / 2) * 10;
  const trials = isOmaha
    ? Math.max(
        EQUITY_TRIALS_OMAHA_MIN,
        Math.min(
          EQUITY_TRIALS_OMAHA_MAX,
          Math.round(OMAHA_COMBO_BUDGET / ((opponents + 1) * combosPerHand)),
        ),
      )
    : EQUITY_TRIALS_HOLDEM;
  const toCome = 5 - board.length;
  const trackNow = !isOmaha && board.length < 5;

  let won = 0;
  let wonNow = 0;
  let done = 0;

  for (let t = 0; t < trials; t++) {
    // Partial Fisher–Yates: `stub[0..next)` is this trial's dealt prefix.
    let next = 0;
    const draw = (): Card | undefined => {
      if (next >= stub.length) return undefined;
      const j = next + Math.floor(Math.random() * (stub.length - next));
      const tmp = stub[next]!;
      stub[next] = stub[j]!;
      stub[j] = tmp;
      return stub[next++];
    };

    const oppHands: Card[][] = [];
    let short = false;
    for (let o = 0; o < opponents && !short; o++) {
      let hand: Card[] = [];
      for (let attempt = 0; attempt <= OPPONENT_RANGE_REDRAWS; attempt++) {
        const start = next;
        hand = [];
        for (let k = 0; k < holeCardsPerPlayer; k++) {
          const c = draw();
          if (!c) {
            short = true;
            break;
          }
          hand.push(c);
        }
        if (short) break;
        if (
          attempt === OPPONENT_RANGE_REDRAWS ||
          estimatePreflopStrength(hand) >= rangeFloor
        ) {
          break;
        }
        // Rejected: put the cards back into the undealt part of the stub.
        next = start;
      }
      oppHands.push(hand);
    }
    const runout: Card[] = [];
    for (let k = 0; k < toCome && !short; k++) {
      const c = draw();
      if (!c) short = true;
      else runout.push(c);
    }
    if (short) continue;

    const fullBoard = [...board, ...runout];
    const score = (hole: readonly Card[], b: readonly Card[]): number =>
      isOmaha ? evaluateOmahaHand(hole, b).score : evaluateHand(hole, b).score;

    won += shareOfPot(score(holeCards, fullBoard), oppHands.map((h) => score(h, fullBoard)));
    if (trackNow) {
      wonNow += shareOfPot(
        score(holeCards, board),
        oppHands.map((h) => score(h, board)),
      );
    }
    done++;
  }

  if (done === 0) return { equity: 1 / (opponents + 1), equityNow: null };
  return {
    equity: won / done,
    equityNow: trackNow ? wonNow / done : isOmaha ? null : won / done,
  };
}

/** 1 for an outright win, 1/k for a k-way chop, 0 for a loss. */
function shareOfPot(mine: number, theirs: readonly number[]): number {
  let tied = 1;
  for (const s of theirs) {
    if (s > mine) return 0;
    if (s === mine) tied++;
  }
  return 1 / tied;
}

interface BoardTexture {
  /** 0..1 — how many live draws the board offers with cards still to come (0 on the river). */
  wetness: number;
  /**
   * A flush / straight / full house is already possible from the board alone —
   * a strong made hand here is "obvious", so worse hands pay off less.
   */
  scary: boolean;
}

function readBoardTexture(board: readonly Card[]): BoardTexture {
  const suitCounts = new Map<Suit, number>();
  const rankCounts = new Map<number, number>();
  const values = new Set<number>();
  for (const c of board) {
    suitCounts.set(c.suit, (suitCounts.get(c.suit) ?? 0) + 1);
    const v = RANK_VALUE[c.rank];
    rankCounts.set(v, (rankCounts.get(v) ?? 0) + 1);
    values.add(v);
  }
  if (values.has(14)) values.add(1); // wheel
  const maxSuit = Math.max(0, ...suitCounts.values());
  const maxOfRank = Math.max(0, ...rankCounts.values());
  const pairedRanks = [...rankCounts.values()].filter((n) => n >= 2).length;

  // Most distinct board ranks inside any 5-rank straight window.
  let maxInWindow = 0;
  for (let low = 1; low <= 10; low++) {
    let n = 0;
    for (let v = low; v < low + 5; v++) if (values.has(v)) n++;
    maxInWindow = Math.max(maxInWindow, n);
  }

  let wetness = 0;
  if (board.length < 5) {
    if (maxSuit === 2) wetness += 0.35; // flush draw live
    else if (maxSuit >= 3) wetness += 0.25; // flush out; 4-flush still to come
    if (maxInWindow >= 4) wetness += 0.45;
    else if (maxInWindow === 3) wetness += 0.35;
    else if (maxInWindow === 2) wetness += 0.1;
    if (pairedRanks > 0) wetness *= 0.8; // paired boards carry fewer live draws
  }

  return {
    wetness: Math.min(1, wetness),
    scary: maxSuit >= 3 || maxInWindow >= 3 || maxOfRank >= 3 || pairedRanks >= 2,
  };
}

export interface PostflopSituation {
  equity: number;
  /**
   * Equity rescaled against a fair share of the pot: 0 = exactly your share
   * (1/players), 1 = a lock, negative = behind the field.
   */
  strength: number;
  /** equity − equityNow: how much of the equity is still to come (draws). 0 when unknown. */
  drawEquity: number;
  opponents: number;
  cardsToCome: number;
  texture: BoardTexture;
  /** Effective stack behind / pot. */
  spr: number;
  toCall: number;
  /** toCall / (pot + toCall) — the equity a call needs to break even. */
  potOdds: number;
  /** Bot already put chips in this street and got raised — re-raise brake. */
  reRaised: boolean;
  /** Some opponent still has chips behind to respond to a bet. */
  canPressure: boolean;
  /** Highest total any opponent can reach this street (no point betting past it). */
  opponentCoverTo: number;
}

/** Exported for `scripts/botDecisionSmoke.ts`; the game loop only calls `decideMockAction`. */
export function readPostflopSituation(
  table: PokerTable,
  seat: Seat,
  toCall: number,
): PostflopSituation {
  const opps = table.seats.filter(
    (s) =>
      s.index !== seat.index &&
      (s.status === SeatStatus.ACTIVE || s.status === SeatStatus.ALL_IN),
  );
  const opponents = Math.max(1, opps.length);
  const potOdds = toCall / Math.max(table.pot + toCall, 1);

  // Money in against us ⇒ the continuing range is stronger than "didn't fold preflop".
  const rangeFloor = OPPONENT_RANGE_FLOOR + Math.min(0.12, potOdds * 0.3);
  const { equity, equityNow } = estimateEquity(
    seat.holeCards,
    table.communityCards,
    opponents,
    table.holeCardsPerPlayer,
    rangeFloor,
  );

  const fair = 1 / (opponents + 1);
  const strength = (equity - fair) / (1 - fair);

  const maxOppBehind = Math.max(0, ...opps.map((s) => s.stack));
  const effective = Math.min(seat.stack, maxOppBehind);

  return {
    equity,
    strength,
    drawEquity: equityNow === null ? 0 : Math.max(0, equity - equityNow),
    opponents,
    cardsToCome: 5 - table.communityCards.length,
    texture: readBoardTexture(table.communityCards),
    spr: effective / Math.max(table.pot, 1),
    toCall,
    potOdds,
    reRaised: seat.committedThisStreet > 0 && toCall > 0,
    canPressure: opps.some((s) => s.status === SeatStatus.ACTIVE && s.stack > 0),
    opponentCoverTo: Math.max(0, ...opps.map((s) => s.committedThisStreet + s.stack)),
  };
}

/* -------------------------------------------------------------------------- */
/*  Decision                                                                  */
/* -------------------------------------------------------------------------- */

const JITTER = 0.08;
/** Postflop jitter is smaller — the Monte Carlo read already carries noise. */
const POSTFLOP_JITTER = 0.04;

/** `[lo, hi]` -> a uniform random value in that range. */
function randomBetween(lo: number, hi: number): number {
  return lo + Math.random() * (hi - lo);
}

/**
 * Size a preflop bet/raise: a random fraction of the pot around the style's
 * `betSizing` midpoint, floored at the minimum legal raise and capped at
 * shoving the seat's whole stack.
 */
function sizeRaise(table: PokerTable, seat: Seat, profile: StyleProfile): number {
  const minTo = table.minRaiseTo();
  const allInTo = seat.committedThisStreet + seat.stack;
  const potSizedIncrement = Math.round(
    table.pot * randomBetween(profile.betSizing - 0.15, profile.betSizing + 0.2),
  );
  const raiseTo = Math.max(minTo, table.currentBet + Math.max(potSizedIncrement, table.bigBlind));
  return Math.min(raiseTo, allInTo);
}

type BetIntent = 'value' | 'semiBluff' | 'bluff';

/**
 * Situational postflop sizing, as a fraction of the pot (after calling):
 *  - cards to come: size up with board wetness (charge draws / protect),
 *    stay small on dry boards (nothing to protect against, keep worse in);
 *  - river: a strong hand on a board where it's obvious gets a moderate
 *    size (worse hands won't call big); a disguised one goes big;
 *  - then SPR commitment: if the bet would leave a stack that's tiny next
 *    to the pot, just move in — or when SPR is already low and we're ahead.
 */
function sizePostflopBet(
  table: PokerTable,
  seat: Seat,
  sit: PostflopSituation,
  profile: StyleProfile,
  intent: BetIntent,
): number {
  const s = Math.max(0, Math.min(1, sit.strength));
  let fraction: number;
  if (intent === 'bluff') {
    fraction = 0.6;
  } else if (intent === 'semiBluff') {
    fraction = 0.45 + 0.3 * sit.texture.wetness;
  } else if (sit.cardsToCome > 0) {
    fraction = 0.33 + 0.5 * sit.texture.wetness + 0.15 * s;
  } else {
    fraction = sit.texture.scary ? 0.4 + 0.25 * s : 0.5 + 0.55 * s;
  }
  fraction *= profile.sizingBias * randomBetween(0.9, 1.1);

  const potAfterCall = table.pot + sit.toCall;
  const allInTo = seat.committedThisStreet + seat.stack;
  const capTo = Math.min(allInTo, Math.max(sit.opponentCoverTo, table.currentBet + 1));

  let raiseTo = table.currentBet + Math.round(potAfterCall * fraction);
  raiseTo = Math.max(raiseTo, table.minRaiseTo(), table.currentBet + table.bigBlind);

  if (intent === 'value') {
    const behindAfter = allInTo - raiseTo;
    const potAfterBet = potAfterCall + (raiseTo - table.currentBet) * 2;
    const committed = behindAfter < potAfterBet * 0.35;
    const shallow = sit.spr <= 1.3 && sit.strength >= profile.valueLine;
    if (committed || shallow) raiseTo = allInTo;
  }
  // Capping at what opponents can cover must never leave an illegal
  // (sub-minimum, non-all-in) raise — fall back to the min-raise instead.
  const capped = Math.min(raiseTo, capTo);
  return capped >= table.minRaiseTo() ? capped : Math.min(table.minRaiseTo(), allInTo);
}

/**
 * Near-nut hand, dry board, heads-up, cards to come, and stacks deep enough
 * that there's still money to win later — the only spot a trap makes sense.
 */
function wantsToTrap(sit: PostflopSituation, strength: number, profile: StyleProfile): boolean {
  return (
    sit.cardsToCome > 0 &&
    sit.spr > 2 &&
    sit.opponents === 1 &&
    sit.texture.wetness < 0.25 &&
    strength >= 0.8 &&
    Math.random() < profile.trapFrequency
  );
}

/** A real draw with cards to come, few opponents to get through, price not prohibitive. */
function hasSemiBluff(sit: PostflopSituation): boolean {
  return (
    sit.cardsToCome > 0 &&
    sit.opponents <= 2 &&
    sit.drawEquity >= 0.12 &&
    sit.strength < 0.4
  );
}

function decidePostflop(
  table: PokerTable,
  seat: Seat,
  profile: StyleProfile,
  toCall: number,
): MockDecision {
  const sit = readPostflopSituation(table, seat, toCall);
  const strength = sit.strength + randomBetween(-POSTFLOP_JITTER, POSTFLOP_JITTER);
  const allInTo = seat.committedThisStreet + seat.stack;
  const canRaise =
    sit.canPressure && allInTo > table.currentBet && sit.opponentCoverTo > table.currentBet;
  const raise = (intent: BetIntent): MockDecision => ({
    action: PlayerActionType.RAISE,
    amount: sizePostflopBet(table, seat, sit, profile, intent),
  });

  if (toCall === 0) {
    if (!canRaise) return { action: PlayerActionType.CHECK };
    if (strength >= profile.valueLine) {
      return wantsToTrap(sit, strength, profile)
        ? { action: PlayerActionType.CHECK }
        : raise('value');
    }
    if (hasSemiBluff(sit) && Math.random() < profile.semiBluffFrequency) {
      return raise('semiBluff');
    }
    // Pure bluff only where fold equity is real: heads-up, checked to on the
    // river, and the board itself tells a strong-hand story.
    if (
      sit.cardsToCome === 0 &&
      sit.opponents === 1 &&
      sit.texture.scary &&
      strength < 0.1 &&
      Math.random() < profile.bluffFrequency
    ) {
      return raise('bluff');
    }
    return { action: PlayerActionType.CHECK };
  }

  // Facing a bet: equity vs. price. Draws with cards to come and deep stacks
  // behind get a little implied-odds credit.
  const impliedCredit = sit.cardsToCome > 0 && sit.spr > 3 ? 0.03 : 0;
  const required = sit.potOdds - profile.callSlack - impliedCredit;
  const continues = sit.equity >= required;

  const raiseLine = profile.raiseLine + (sit.reRaised ? 0.15 : 0) + (sit.opponents > 1 ? 0.05 : 0);
  if (canRaise && strength >= raiseLine) {
    return wantsToTrap(sit, strength, profile)
      ? { action: PlayerActionType.CALL }
      : raise('value');
  }
  if (!continues) return { action: PlayerActionType.FOLD };
  if (
    canRaise &&
    !sit.reRaised &&
    sit.opponents === 1 &&
    hasSemiBluff(sit) &&
    Math.random() < profile.semiBluffFrequency * 0.5
  ) {
    return raise('semiBluff');
  }
  return { action: PlayerActionType.CALL };
}

function decidePreflop(
  table: PokerTable,
  seat: Seat,
  profile: StyleProfile,
  toCall: number,
): MockDecision {
  const strength =
    estimatePreflopStrength(seat.holeCards) + randomBetween(-JITTER, JITTER);

  const bluffing = Math.random() < profile.bluffFrequency;
  const canRaise = seat.committedThisStreet + seat.stack > table.currentBet;

  const bb = Math.max(table.bigBlind, 1);
  const toCallBb = toCall / bb;
  // Already a heated pot (open + raise) — chill.
  const potIsHot = table.currentBet >= bb * 4 || toCallBb >= 3.5;

  if (toCall === 0) {
    // Nothing to call: bet if strong (or rare bluff), else check.
    if (canRaise && (bluffing || strength >= profile.raiseThreshold)) {
      return { action: PlayerActionType.RAISE, amount: sizeRaise(table, seat, profile) };
    }
    return { action: PlayerActionType.CHECK };
  }

  // Facing a bet: pot odds push the continue line; cheap BB-defends call more.
  const potOdds = toCall / Math.max(table.pot + toCall, 1);
  const cheapPrice = toCallBb <= 2.5 || potOdds <= 0.28;
  const trash = strength < 0.12;
  const requiredToContinue = cheapPrice
    ? Math.min(profile.playThreshold, 0.2)
    : profile.playThreshold + potOdds * profile.potOddsSensitivity;

  if (!bluffing && strength < requiredToContinue && !(cheapPrice && !trash)) {
    return { action: PlayerActionType.FOLD };
  }

  // Re-raise only with real heat — never chain LAG 3-bets for sport.
  const raiseLine = potIsHot
    ? profile.raiseThreshold + 0.22
    : profile.raiseThreshold;
  if (
    canRaise &&
    strength >= raiseLine &&
    (bluffing ? strength >= profile.raiseThreshold : true) &&
    (!potIsHot || Math.random() < 0.35)
  ) {
    return { action: PlayerActionType.RAISE, amount: sizeRaise(table, seat, profile) };
  }
  return { action: PlayerActionType.CALL };
}

/**
 * Decide a mock player's next move. Pure function of the live table's public
 * state plus this player's own hole cards — never mutates anything.
 */
export function decideMockAction(
  table: PokerTable,
  userId: string,
  style: MockPlayerStyle,
): MockDecision {
  const seat = table.getSeatOf(userId);
  if (!seat) return { action: PlayerActionType.FOLD };

  const profile = STYLE_PROFILES[style];
  const toCall = table.amountToCall(userId);
  const decision =
    table.communityCards.length < 3
      ? decidePreflop(table, seat, profile, toCall)
      : decidePostflop(table, seat, profile, toCall);
  return clampToPotLimit(table, userId, decision, toCall);
}

/** Pot-limit tables: shrink an over-cap raise to the cap (or just call if no legal raise fits). */
function clampToPotLimit(
  table: PokerTable,
  userId: string,
  decision: MockDecision,
  toCall: number,
): MockDecision {
  // The engine refuses a raise from a seat that may only call or fold (short
  // all-in did not reopen the betting, everyone else is all-in, …).
  if (decision.action === PlayerActionType.RAISE && !table.canRaise()) {
    return { action: toCall > 0 ? PlayerActionType.CALL : PlayerActionType.CHECK };
  }
  const maxTo = table.maxRaiseTo();
  if (
    decision.action !== PlayerActionType.RAISE ||
    maxTo === null ||
    decision.amount === undefined ||
    decision.amount <= maxTo
  ) {
    return decision;
  }
  const seat = table.getSeatOf(userId);
  const allInTo = seat ? seat.committedThisStreet + seat.stack : 0;
  if (maxTo >= table.minRaiseTo() || maxTo >= allInTo) {
    return { action: PlayerActionType.RAISE, amount: maxTo };
  }
  return { action: toCall > 0 ? PlayerActionType.CALL : PlayerActionType.CHECK };
}

