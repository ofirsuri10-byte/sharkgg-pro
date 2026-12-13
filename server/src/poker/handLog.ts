import { type Card, cardToString } from './cards';
import type { AwardResult } from './HandEvaluator';
import { HandPhase } from './types';

/**
 * Hand history capture (Sprint 24) — pure, no DB.
 *
 * `PokerTable` appends to a `HandLog` while a hand runs (start stacks + hole
 * cards at the deal, every blind / action with its cents, departures);
 * `buildHandRecord` turns the finished log + the engine's settlement into a
 * plain `HandRecord`, which `HandHistoryService` persists in one transaction.
 * `computeHandStatFlags` derives the per-hand HUD flags from the action list
 * (used at write time, and unit-tested on its own).
 *
 * Every amount is integer cents.
 */

export type HandStreetName = 'PREFLOP' | 'FLOP' | 'TURN' | 'RIVER' | 'SHOWDOWN';

export type HandActionKind =
  | 'POST_ANTE'
  | 'POST_SB'
  | 'POST_BB'
  | 'POST_STRADDLE'
  | 'FOLD'
  | 'CHECK'
  | 'CALL'
  | 'BET'
  | 'RAISE'
  | 'ALL_IN';

export interface HandLogAction {
  /** 0-based order within the hand. */
  seq: number;
  street: HandStreetName;
  userId: string | null;
  seatIndex: number | null;
  type: HandActionKind;
  /** Chips this action added to the pot. */
  amountCents: number;
  /** The player's total committed on this street after the action. */
  totalBetCents: number;
  /** Pot right after the action. */
  potAfterCents: number;
}

export interface HandLogPlayer {
  seatIndex: number;
  userId: string;
  /** Stack at the deal, before blinds. */
  startStackCents: number;
  holeCards: Card[];
  /** Set if they stood up mid-hand: the stack they left with (cashed out then). */
  departedStackCents?: number;
}

export interface HandLog {
  handNumber: number;
  startedAt: Date;
  dealerSeat: number;
  smallBlindCents: number;
  bigBlindCents: number;
  players: HandLogPlayer[];
  actions: HandLogAction[];
}

export function streetOf(phase: HandPhase): HandStreetName {
  switch (phase) {
    case HandPhase.PRE_FLOP:
      return 'PREFLOP';
    case HandPhase.FLOP:
      return 'FLOP';
    case HandPhase.TURN:
      return 'TURN';
    case HandPhase.RIVER:
      return 'RIVER';
    default:
      return 'SHOWDOWN';
  }
}

/* -------------------------------------------------------------------------- */
/*  Per-hand stat flags                                                       */
/* -------------------------------------------------------------------------- */

export interface HandStatFlags {
  /** Voluntarily put chips in preflop (call / bet / raise — blinds don't count). */
  vpip: boolean;
  /** Raised preflop (any bet above the current level). */
  pfr: boolean;
  /** Made the second preflop raise (a re-raise of the open). */
  threeBet: boolean;
  /** Faced exactly one preflop raise (the open) with a decision to make. */
  threeBetOpp: boolean;
  /** Still in the hand when the flop was dealt. */
  sawFlop: boolean;
}

/**
 * Derive one player's HUD flags from a hand's action list. Aggression is
 * reconstructed from the betting levels, so an `ALL_IN` counts as a raise
 * only if it went above the street's current bet, otherwise as a call.
 * `boardCount` = community cards dealt by hand end. `userId` must have been
 * dealt into the hand.
 */
export function computeHandStatFlags(
  actions: readonly HandLogAction[],
  userId: string,
  boardCount: number,
): HandStatFlags {
  const flags: HandStatFlags = {
    vpip: false,
    pfr: false,
    threeBet: false,
    threeBetOpp: false,
    sawFlop: false,
  };
  let currentBet = 0;
  /** Voluntary preflop raises so far (the BB post is level 0, the open is 1). */
  let raises = 0;
  let foldedPreflop = false;
  for (const a of actions) {
    if (a.street !== 'PREFLOP') break;
    // Antes are forced, never voluntary (no VPIP), and are not a street bet.
    if (a.type === 'POST_ANTE') continue;
    if (a.type === 'POST_SB' || a.type === 'POST_BB' || a.type === 'POST_STRADDLE') {
      currentBet = Math.max(currentBet, a.totalBetCents);
      continue;
    }
    const aggressive =
      (a.type === 'BET' || a.type === 'RAISE' || a.type === 'ALL_IN') &&
      a.totalBetCents > currentBet;
    if (a.userId === userId) {
      if (raises === 1) flags.threeBetOpp = true;
      if (a.type === 'FOLD') foldedPreflop = true;
      if (a.type !== 'FOLD' && a.type !== 'CHECK' && a.amountCents > 0) flags.vpip = true;
      if (aggressive) {
        flags.pfr = true;
        if (raises === 1) flags.threeBet = true;
      }
    }
    if (aggressive) {
      raises += 1;
      currentBet = a.totalBetCents;
    }
  }
  // Every logged player was dealt in; they saw the flop unless they folded first.
  flags.sawFlop = !foldedPreflop && boardCount >= 3;
  return flags;
}

/* -------------------------------------------------------------------------- */
/*  Pot reconstruction from the action log                                    */
/* -------------------------------------------------------------------------- */

/** Σ chips each player put in over the hand, from the action log alone. */
export function contributionsFromActions(
  actions: readonly HandLogAction[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of actions) {
    if (a.userId === null || a.amountCents <= 0) continue;
    out.set(a.userId, (out.get(a.userId) ?? 0) + a.amountCents);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/*  Hand record                                                               */
/* -------------------------------------------------------------------------- */

export interface HandRecordPlayer {
  userId: string;
  nickname: string;
  isMock: boolean;
  seatIndex: number;
  startStackCents: number;
  endStackCents: number;
  netCents: number;
  wonCents: number;
  holeCards: string[];
  showedDown: boolean;
  wonAtShowdown: boolean;
  flags: HandStatFlags;
}

export interface HandRecordPot {
  potIndex: number;
  amountCents: number;
  rakeCents: number;
  eligibleUserIds: string[];
  winners: { userId: string; amountCents: number }[];
}

export interface HandRecord {
  tableId: string;
  clubId: string;
  handNumber: number;
  gameType: string;
  tableName: string;
  smallBlindCents: number;
  bigBlindCents: number;
  dealerSeat: number;
  board: string[];
  potCents: number;
  rakeCents: number;
  startedAt: Date;
  endedAt: Date;
  players: HandRecordPlayer[];
  actions: HandLogAction[];
  pots: HandRecordPot[];
}

/** The slice of the finished engine `buildHandRecord` reads. */
export interface FinishedHandView {
  seats: readonly { index: number; userId: string | null; stack: number; status: string }[];
  communityCards: readonly Card[];
  /** Per-pot settlement; null only for a dead pot with nobody left. */
  lastSettlement: AwardResult | null;
  /** Non-null iff the hand reached a contested showdown. */
  lastShowdown: AwardResult | null;
  lastRake: number;
}

export interface HandRecordContext {
  tableId: string;
  clubId: string;
  gameType: string;
  tableName: string;
  nicknameOf: (userId: string) => string | undefined;
  isMock: (userId: string) => boolean;
  endedAt?: Date;
}

/**
 * Turn a finished hand into its persistable record. Must be called right
 * after the hand ends, before any seat changes (busted seats, queued rebuys).
 */
export function buildHandRecord(
  log: HandLog,
  table: FinishedHandView,
  ctx: HandRecordContext,
): HandRecord {
  const userAtSeat = new Map(log.players.map((p) => [p.seatIndex, p.userId]));
  const settlement = table.lastSettlement;
  const contested = table.lastShowdown !== null;

  const pots: HandRecordPot[] = (settlement?.awards ?? []).map((award) => ({
    potIndex: award.potIndex,
    amountCents: award.amount,
    rakeCents: award.rake,
    eligibleUserIds: award.eligibleSeatIndexes
      .map((i) => userAtSeat.get(i))
      .filter((u): u is string => u !== undefined),
    winners: award.perWinner
      .filter((w) => userAtSeat.has(w.seatIndex))
      .map((w) => ({ userId: userAtSeat.get(w.seatIndex)!, amountCents: w.gross })),
  }));

  const wonBySeat = new Map<number, number>();
  for (const p of settlement?.payouts ?? []) wonBySeat.set(p.seatIndex, p.gross);

  const boardCount = table.communityCards.length;
  const players: HandRecordPlayer[] = log.players.map((p) => {
    const seat = table.seats[p.seatIndex];
    const stillSeated = p.departedStackCents === undefined && seat?.userId === p.userId;
    const endStackCents = stillSeated ? seat!.stack : (p.departedStackCents ?? 0);
    const live = stillSeated && (seat!.status === 'ACTIVE' || seat!.status === 'ALL_IN');
    const showedDown = contested && live;
    const wonCents = stillSeated ? (wonBySeat.get(p.seatIndex) ?? 0) : 0;
    return {
      userId: p.userId,
      nickname: ctx.nicknameOf(p.userId) ?? p.userId,
      isMock: ctx.isMock(p.userId),
      seatIndex: p.seatIndex,
      startStackCents: p.startStackCents,
      endStackCents,
      netCents: endStackCents - p.startStackCents,
      wonCents,
      holeCards: p.holeCards.map(cardToString),
      showedDown,
      wonAtShowdown: showedDown && wonCents > 0,
      flags: computeHandStatFlags(log.actions, p.userId, boardCount),
    };
  });

  return {
    tableId: ctx.tableId,
    clubId: ctx.clubId,
    handNumber: log.handNumber,
    gameType: ctx.gameType,
    tableName: ctx.tableName,
    smallBlindCents: log.smallBlindCents,
    bigBlindCents: log.bigBlindCents,
    dealerSeat: log.dealerSeat,
    board: table.communityCards.map(cardToString),
    potCents: settlement?.potTotal ?? 0,
    rakeCents: table.lastRake,
    startedAt: log.startedAt,
    endedAt: ctx.endedAt ?? new Date(),
    players,
    actions: log.actions.map((a) => ({ ...a })),
    pots,
  };
}

/** Board split per street, for `HandDetail.streets`. */
export function boardByStreet(board: readonly string[]): {
  FLOP: string[];
  TURN: string[];
  RIVER: string[];
} {
  return {
    FLOP: board.slice(0, 3),
    TURN: board.slice(3, 4),
    RIVER: board.slice(4, 5),
  };
}
