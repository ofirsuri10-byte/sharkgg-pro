import { randomUUID } from 'node:crypto';

import type { Server, Socket } from 'socket.io';
import { type GameType, TableStatus } from '@prisma/client';

import { clientIpFrom } from '../lib/clientIp';
import { devToolsAllowed } from '../lib/config';
import { prisma } from '../lib/prisma';
import {
  autoRebuyAmountCents,
  type AwardResult,
  buildHandRecord,
  centsFromDb,
  clampQueuedRebuy,
  fitsUnderTableMax,
  centsToChipAmount,
  decideMockAction,
  formatCents,
  parseCents,
  HandPhase,
  type HandRecord,
  type MockPlayerStyle,
  PlayerActionType,
  PokerTable,
  type PokerTableState,
  randomMockPlayerStyle,
  SeatStatus,
  splitUsedCards,
  PokerActionError,
} from '../poker';
import { distributeRakeCommissions } from '../services/AgentCommissionService';
import { creditCashOut, debitBuyInAndSeat, debitRebuy } from '../services/BankrollService';
import { lastHandNumber, persistHand } from '../services/HandHistoryService';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  TableActionError,
  type TableErrorCode,
} from '../services/errors';
import type { LeaveSeatInfo } from '../services/MembershipService';
import { recordPlayerSession } from '../services/LedgerService';
import {
  type HandEndStakes,
  settleStake,
  syncStakesAfterHand,
} from '../services/SeatStakeService';
import {
  HOLE_CARDS_BY_GAME_TYPE,
  maxSeatsForGameType,
} from '../services/TableService';
import {
  armActionClock,
  clearActionClock,
  getActionClock,
  _resetActionClocks,
} from '../socket/actionClock';
import { redactStateFor } from '../socket/redact';
import { makeSafeOn } from '../socket/safeHandler';
import { TableChatError, TableChatStore } from '../socket/tableChat';
import type {
  AutoRebuyAck,
  ClientToServerEvents,
  ClubTableUpdatePayload,
  HandResultPayload,
  InterServerEvents,
  PokerActionName,
  PublicShowdown,
  RebuyAck,
  RebuyFailedPayload,
  SeatAck,
  SeatUpdateReason,
  ServerToClientEvents,
  ShowdownWinnerPayload,
  SocketData,
  TableChatAck,
  WatchClubAck,
} from '../socket/events';

/**
 * TableController — bridges Socket.io rooms to live `PokerTable` engines.
 *
 * Sprint 13 "authoritative turn loop":
 *   - state is broadcast **per viewer** — you only ever receive your own hole
 *     cards (`redactStateFor`); everyone's cards reveal only at a real showdown.
 *   - a server-side action clock (`Table.actionTime`) drives the hand: the seat
 *     to act gets `server:actionPrompt { deadline }`; on expiry the server
 *     auto-CHECKs (if legal) else auto-FOLDs and moves on.
 *   - explicit seat lifecycle: `client:sitDown` / `standUp` / `sitOut` / `sitIn`.
 *     `client:joinTable` enters the room and (legacy) best-effort auto-seats.
 *   - `client:resync` re-sends the caller's redacted state, no side effects.
 *   - hardening: JWT-expiry check, ban check, per-socket action throttle.
 *
 * Sprint 23: `table:chat` / `table:emote` for anyone in the room (seated or
 * spectating), rate-limited per user; last 50 messages replayed as
 * `chatHistory` on the join/sitDown ack and the `client:resync` reply.
 */

export type IO = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;
type TableSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

/*
 * Showdown pacing (tune after QA). The engine runs in `pacedRunout` mode, so
 * it parks the hand instead of dealing/awarding inside a player action, and
 * these timers drive each beat. None of them touch the action clock — nobody
 * can act while the hand is parked.
 *
 *   last river action ──SHOWDOWN_REVEAL_MS──▶ award (`server:handResult`)
 *   award ──POST_AWARD_HOLD_MS──▶ next hand dealt
 *   all-in runout: action closes ─RUNOUT_STREET_MS─▶ flop ─RUNOUT_STREET_MS─▶
 *     turn ─RUNOUT_STREET_MS─▶ river ─SHOWDOWN_REVEAL_MS─▶ award
 */
/** Final board + face-up hands sit still this long before the pot is awarded. */
const SHOWDOWN_REVEAL_MS = 1_200;
/** Beat between streets of an all-in runout (hands are already face up). */
const RUNOUT_STREET_MS = 1_000;
/**
 * From the award to the next deal (fold wins too). Must cover the client's
 * pot flight (~1.4s) + "+X" win badge (~3.3s); no one can start a hand early
 * during it (see `tryStartHand`).
 */
const POST_AWARD_HOLD_MS = 5_000;
/**
 * Test / soak only: `TABLE_PACING_SCALE` (0 < x ≤ 1) shrinks the showdown /
 * runout / post-award pauses and the per-socket action throttle so thousands
 * of hands can be played quickly. Ignored on a real deployment
 * (`devToolsAllowed()` is false there) — production pacing can't be changed
 * from the environment.
 */
function paced(ms: number): number {
  const raw = process.env.TABLE_PACING_SCALE;
  if (!raw || !devToolsAllowed()) return ms;
  const scale = Number(raw);
  if (!Number.isFinite(scale) || scale <= 0 || scale > 1) return ms;
  return Math.max(1, Math.round(ms * scale));
}
/**
 * How long a busted (0-stack) player keeps their seat, sitting out, to rebuy
 * before being stood up. `BUST_GRACE_MS` env overrides (tests); read per call.
 */
export const DEFAULT_BUST_GRACE_MS = 30_000;
function bustGraceMs(): number {
  const n = Number(process.env.BUST_GRACE_MS);
  return Number.isFinite(n) && n >= 0 && process.env.BUST_GRACE_MS ? n : DEFAULT_BUST_GRACE_MS;
}
/**
 * Reconnect grace: how long a seated player whose last socket dropped stays
 * dealt in (the action clock auto-checks/folds their turns) before being sat
 * out. `DISCONNECT_GRACE_MS` env overrides; read per call. `0` ⇒ no grace
 * (sat out the moment they drop).
 */
export const DEFAULT_DISCONNECT_GRACE_MS = 60_000;
function disconnectGraceMs(): number {
  const raw = process.env.DISCONNECT_GRACE_MS;
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? n : DEFAULT_DISCONNECT_GRACE_MS;
}
/**
 * Away auto stand-up: a seat kept for a player who left the screen / never
 * reconnected (`live.away`) is stood up and cashed out after this long, so
 * chips and seats aren't held forever by someone who is gone. Counted from the
 * moment they are sat out as away (for a dropped socket: after the reconnect
 * grace). Never mid-hand for a dealt-in seat. `AWAY_STANDUP_MS` env overrides;
 * `0` disables it.
 */
export const DEFAULT_AWAY_STANDUP_MS = 15 * 60_000;
function awayStandUpMs(): number {
  const raw = process.env.AWAY_STANDUP_MS;
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? n : DEFAULT_AWAY_STANDUP_MS;
}
/** Legacy `joinTable` auto buy-in, in big blinds (clamped to buy-in bounds + balance). */
const LEGACY_AUTO_BUY_IN_BB = 100;
/** Minimum gap between a socket's `client:playerAction`s. */
const MIN_ACTION_GAP_MS = 250;
/** Defensive clamp on `Table.actionTime` (mirrors the Sprint 8 rules). */
const ACTION_TIME_MIN_SEC = 5;
const ACTION_TIME_MAX_SEC = 120;
/** God Mode synthetic seats — see `mockSeatUser`. */
const MOCK_USER_ID_PREFIX = 'mock-';
/**
 * Realistic "thinking time" window before a mock player acts. Comfortably
 * under `ACTION_TIME_MIN_SEC` so the AI always beats the real action clock.
 */
const MOCK_THINK_MIN_MS = 1_000;
const MOCK_THINK_MAX_MS = 3_000;

/**
 * Money units: the engine, the socket, the club wallet
 * (`ClubMember.chipsCents`) and the ledgers are all integer **cents** — a
 * stack moves to/from the wallet exactly, to the cent. Only the `Table` config
 * columns (blinds, buy-in bounds, fee cap) are whole chips, lifted here with
 * `chipsToCents`.
 */
interface LiveTable {
  table: PokerTable;
  clubId: string;
  /**
   * Auto Start (`Table.autoStartPlayers`): a table that is not dealing waits
   * for this many funded players before its first hand. Once it is dealing it
   * keeps going with 2+, like ClubGG; it re-arms when it stops (under 2).
   */
  autoStartPlayers: number;
  /** True from the first hand dealt until the table runs out of players. */
  dealing: boolean;
  /** Seconds a player has to act (from `Table.actionTime`). */
  actionTimeSec: number;
  /** Buy-in bounds, in cents. */
  buyInMin: number;
  buyInMax: number;
  /**
   * The table was deleted mid-hand: no one may join, and instead of dealing
   * the next hand the post-award step shuts it down (`closeLiveTable`).
   */
  closing: boolean;
  gameType: GameType;
  /** Display name for hand history, e.g. "NLH 1/2" (tables have no name column). */
  tableName: string;
  /** userId -> nickname at the deal of the current hand (for hand history). */
  handNicknames: Map<string, string>;
  /** userId -> auto-rebuy target stack, cents. Present ⇔ enabled. Cleared on stand-up. */
  autoRebuy: Map<string, number>;
  /**
   * userIds whose seat was kept after they left the room / dropped (sat out,
   * stack intact). Cleared when they rejoin (auto sit-in) or stand up.
   */
  away: Set<string>;
  /** userId -> rebuy requested while dealt in; applied when the hand ends. */
  queuedRebuys: Map<string, number>;
  /** Rebuy debits in flight — no hand is dealt around one (like `pendingSeatClaims`). */
  rebuysInFlight: number;
  /** userId -> tail of that seat's rebuy queue (one rebuy at a time per seat). */
  rebuyChains: Map<string, Promise<void>>;
  /** End-of-hand rebuy processing; the next deal waits for it. */
  endOfHandWork: Promise<void> | null;
  /** userId -> bust-grace expiry (epoch ms) + its timer. Present ⇔ seat held at 0 chips. */
  bustGrace: Map<string, { until: number; timer: ReturnType<typeof setTimeout> }>;
  /**
   * userId -> seated player whose last socket dropped and who hasn't come
   * back. While the reconnect grace runs, `until`/`timer` are set and the
   * player is still dealt in; once it expires both are null and the player is
   * sat out (`away`). Removed when they rejoin or the seat is vacated.
   */
  disconnected: Map<
    string,
    { until: number | null; timer: ReturnType<typeof setTimeout> | null }
  >;
  /**
   * Players who asked to stand up while all-in in a running hand. Standing up
   * right away would wipe the seat and forfeit their share of the pot, so the
   * stand-up + cash-out is deferred to the end of that hand (before the next
   * deal). They are not dealt into another hand.
   */
  pendingLeave: Set<string>;
  /** Hand number whose end has been processed (`broadcastTable`) — once per hand. */
  settledHandNumber: number;
  /**
   * Hand-history snapshot taken the instant a stand-up ended the hand. The
   * leaver's cash-out is awaited before the hand-end broadcast, and in that
   * gap another player may leave too; without this snapshot their row would
   * be recorded from an empty seat (end stack 0).
   */
  endedHandRecord: HandRecord | null;
  /** userId -> pending away auto stand-up (see `DEFAULT_AWAY_STANDUP_MS`). */
  awayTimers: Map<string, ReturnType<typeof setTimeout>>;
  /**
   * userId -> chips (cents) a real player left in the *running* hand's pot by
   * standing up mid-hand. Dead money: awarded with the pot when the hand ends
   * (then cleared), returned to them only if the hand is voided by a restart.
   */
  departedThisHand: Map<string, number>;
  /**
   * Tail of this table's money queue (`withTableLock`): buy-ins, rebuys,
   * cash-outs and the end-of-hand journal sync commit one at a time, in the
   * order the table produced them, so the crash-safety journal
   * (`TableSeatStake`) always replays the in-memory history in order.
   */
  moneyChain: Promise<void>;
  /** Last occupancy sent to the club lobby (`syncLobby`), to emit only on change. */
  lobbySig: string | null;
  /** Game Restriction "IP": one player per IP address at this table. */
  restrictIp: boolean;
  /** Game Restriction "Chatting": no table chat (emotes still allowed). */
  restrictChat: boolean;
  /**
   * userId -> IP the seat was claimed from (only when `restrictIp`). Entries of
   * users no longer seated / claiming are ignored, then overwritten.
   */
  seatIps: Map<string, string>;
}

/** Run `fn` after every earlier money operation of this table has settled. */
function withTableLock<T>(live: LiveTable, fn: () => Promise<T>): Promise<T> {
  const run = live.moneyChain.then(fn);
  live.moneyChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Wait until the table's money queue is empty (it may grow while we wait). */
async function tableMoneySettled(live: LiveTable): Promise<void> {
  for (;;) {
    const tail = live.moneyChain;
    const work = live.endOfHandWork;
    const rebuys = [...live.rebuyChains.values()];
    await tail;
    if (work) await work.catch(() => undefined);
    await Promise.all(rebuys);
    if (
      tail === live.moneyChain &&
      live.endOfHandWork === null &&
      live.rebuyChains.size === 0
    ) {
      return;
    }
  }
}

/**
 * Set by `shutdownAllLiveTables` (SIGTERM / fatal error): from then on no
 * seat, rebuy, action or new hand is accepted — every stack is on its way
 * back to its wallet.
 */
let shuttingDown = false;

export function isShuttingDown(): boolean {
  return shuttingDown;
}

/** Fire-and-forget DB writes (hand history) a graceful shutdown waits for. */
const backgroundWrites = new Set<Promise<unknown>>();
function trackBackground(p: Promise<unknown>): void {
  backgroundWrites.add(p);
  void p.then(
    () => backgroundWrites.delete(p),
    () => backgroundWrites.delete(p),
  );
}

/**
 * The process's single `io` instance, stashed here so REST routes (which
 * never see the socket layer directly) can trigger a broadcast — see
 * `setIo` (called once from `index.ts`) and `mockSeatUser` below.
 */
let ioInstance: IO | null = null;

/** Called once from `index.ts` right after the Socket.io server is created. */
export function setIo(instance: IO): void {
  ioInstance = instance;
}

function getIoOrThrow(): IO {
  if (!ioInstance) throw new Error('socket.io server not initialized');
  return ioInstance;
}

/** tableId -> running engine. Lives for the process; rebuilt lazily on demand. */
const liveTables = new Map<string, LiveTable>();
/** tableId -> pending "deal next hand" timer (the post-award hold). */
const nextHandTimers = new Map<string, NodeJS.Timeout>();
/** tableId -> pending runout / showdown-reveal step (see `scheduleRunoutStep`). */
const runoutTimers = new Map<string, NodeJS.Timeout>();
/**
 * Tables deleted during this process's lifetime — guards the window where a
 * load that read the row before the delete would otherwise register a live
 * engine for a table that no longer exists.
 */
const deletedTableIds = new Set<string>();
/** userId -> public nickname, stamped onto broadcast seats. */
const nicknameByUserId = new Map<string, string>();
/**
 * userId -> avatar info, stamped onto broadcast seats. Unlike nickname (free
 * on the JWT), this requires a DB read — refreshed whenever the user enters a
 * table (`client:joinTable` / `client:sitDown`), which always happens before
 * they can occupy a seat other players will see.
 */
const avatarByUserId = new Map<
  string,
  { avatarUri: string | null; avatarDefaultId: string | null }
>();
/**
 * Mock (God Mode) userId -> its assigned play style, stamped on at seat time
 * and read every time it's that seat's turn — see `syncActionClock` /
 * `decideMockAction`.
 */
const mockStyleByUserId = new Map<string, MockPlayerStyle>();
/** tableId -> pending "mock player is thinking" timer. */
const mockMoveTimers = new Map<string, NodeJS.Timeout>();
/** Table chat history + chat/emote rate limits (in-memory only). */
const tableChat = new TableChatStore();

function isMockUserId(userId: string): boolean {
  return userId.startsWith(MOCK_USER_ID_PREFIX);
}

/* -------------------------------------------------------------------------- */
/*  Registry                                                                  */
/* -------------------------------------------------------------------------- */

async function getOrCreateLiveTable(tableId: string): Promise<LiveTable> {
  if (shuttingDown) {
    throw new TableActionError('TABLE_CLOSED', 'the server is restarting — try again in a minute');
  }
  const cached = liveTables.get(tableId);
  if (cached) {
    if (cached.closing) {
      throw new TableActionError('TABLE_CLOSED', 'this table is closing — pick another table');
    }
    return cached;
  }

  const row = await prisma.table.findUnique({
    where: { id: tableId },
    select: {
      id: true,
      clubId: true,
      gameType: true,
      // Money in exact cents / basis points (Sprint 29). The legacy whole-chip
      // columns are never read for play.
      smallBlindCents: true,
      bigBlindCents: true,
      buyInMinCents: true,
      buyInMaxCents: true,
      feeBps: true,
      feeCapCents: true,
      anteCents: true,
      autoStartPlayers: true,
      maxPlayers: true,
      actionTime: true,
      restrictions: true,
      status: true,
      deletedAt: true,
    },
  });
  // Hand numbers continue across restarts (hand history is unique per table +
  // number). Fail-soft: a lookup error must not keep the table from opening.
  let handNumberSeed = 0;
  if (row && !row.deletedAt) {
    try {
      handNumberSeed = await lastHandNumber(tableId);
    } catch (err) {
      console.error(`[hands] could not read the last hand number of ${tableId}`, err);
    }
  }

  if (!row || row.deletedAt || deletedTableIds.has(tableId)) {
    throw new TableActionError('TABLE_NOT_FOUND', 'this table no longer exists');
  }
  // WAITING / RUNNING / ACTIVE are all joinable; only PAUSED is closed.
  if (row.status === TableStatus.PAUSED) {
    throw new TableActionError('TABLE_CLOSED', 'this table is paused by the club');
  }
  const holeCardsPerPlayer = HOLE_CARDS_BY_GAME_TYPE[row.gameType];
  if (holeCardsPerPlayer === undefined) {
    throw new Error(`unsupported game type: ${row.gameType}`);
  }

  // Legacy rows can have more seats than their game allows (PLO6 is 5-max;
  // PLO5 at 9-max overruns one deck) — seat only as many as may play. New
  // tables can't be created that way (`TableService`).
  const maxSeats = Math.min(row.maxPlayers, maxSeatsForGameType(row.gameType));
  if (maxSeats < row.maxPlayers) {
    console.warn(
      `[table] ${row.id}: ${row.gameType} ${row.maxPlayers}-max exceeds its seat limit — seating ${maxSeats}`,
    );
  }

  const live: LiveTable = {
    clubId: row.clubId,
    autoStartPlayers: clamp(row.autoStartPlayers, 2, maxSeats),
    dealing: false,
    actionTimeSec: clamp(
      row.actionTime,
      ACTION_TIME_MIN_SEC,
      ACTION_TIME_MAX_SEC,
    ),
    buyInMin: centsFromDb(row.buyInMinCents),
    buyInMax: centsFromDb(row.buyInMaxCents),
    closing: false,
    gameType: row.gameType,
    tableName: `${row.gameType} ${formatBlind(centsFromDb(row.smallBlindCents))}/${formatBlind(centsFromDb(row.bigBlindCents))}`,
    handNicknames: new Map(),
    autoRebuy: new Map(),
    away: new Set(),
    queuedRebuys: new Map(),
    rebuysInFlight: 0,
    rebuyChains: new Map(),
    endOfHandWork: null,
    bustGrace: new Map(),
    disconnected: new Map(),
    pendingLeave: new Set(),
    settledHandNumber: -1,
    endedHandRecord: null,
    awayTimers: new Map(),
    departedThisHand: new Map(),
    moneyChain: Promise.resolve(),
    lobbySig: null,
    restrictIp: row.restrictions.includes('IP'),
    restrictChat: row.restrictions.includes('CHATTING'),
    seatIps: new Map(),
    table: new PokerTable({
      tableId: row.id,
      // Server-timed showdown/runout beats — see SHOWDOWN_REVEAL_MS & co.
      pacedRunout: true,
      smallBlind: centsFromDb(row.smallBlindCents),
      bigBlind: centsFromDb(row.bigBlindCents),
      // Posted by every dealt-in player before the blinds (0 = none).
      ante: centsFromDb(row.anteCents),
      maxSeats,
      // Drives both dealing (hole cards per player) and, for Omaha, showdown
      // evaluation rules — see `PokerTableConfig.holeCardsPerPlayer`.
      holeCardsPerPlayer,
      // `Table.feeBps` / `Table.feeCapCents` drive rake.
      // The cap is always passed — a real row's `0` means uncapped, never
      // "not configured" (see `PokerTableConfig.rakeCap`).
      rakeBps: row.feeBps,
      rakeCap: centsFromDb(row.feeCapCents),
    }),
  };
  live.table.handNumber = handNumberSeed;
  // Re-check after the await: the table may have been deleted (or another
  // load won the race) while the row was being read.
  if (deletedTableIds.has(tableId)) {
    throw new TableActionError('TABLE_NOT_FOUND', 'this table no longer exists');
  }
  const raced = liveTables.get(tableId);
  if (raced) return raced;
  liveTables.set(tableId, live);
  return live;
}

/**
 * Tear down the live game of a table that was just deleted
 * (`TableService.deleteTable`). Between hands it closes at once; mid-hand the
 * hand plays out first so every pot is awarded and rake recorded, and the
 * post-award step (`scheduleNextHand`) closes it instead of dealing again.
 * Either way no one can join from now on. Safe to call for a table that was
 * never loaded.
 */
export async function closeLiveTable(tableId: string): Promise<void> {
  deletedTableIds.add(tableId);
  const live = liveTables.get(tableId);
  if (!live) return;
  live.closing = true;
  if (live.table.handInProgress) return;
  await shutdownLiveTable(getIoOrThrow(), tableId, live);
}

/**
 * Every seat `userId` holds at a live table of `clubId` — the input to
 * `MembershipService.leaveClub`, which refuses the leave while any of them
 * still has chips behind or is contesting a hand.
 */
export function getClubSeatsOf(clubId: string, userId: string): LeaveSeatInfo[] {
  const out: LeaveSeatInfo[] = [];
  for (const [tableId, live] of liveTables) {
    if (live.clubId !== clubId) continue;
    const seat = live.table.getSeatOf(userId);
    if (!seat) continue;
    out.push({
      tableId,
      stackCents: seat.stack,
      inHand:
        live.table.handInProgress &&
        (seat.status === SeatStatus.ACTIVE || seat.status === SeatStatus.ALL_IN),
    });
  }
  return out;
}

/**
 * Chips `userId` currently has in play across every live table, in cents: each
 * seat's stack plus, mid-hand, what they've committed to a pot they're still
 * contesting (a folded seat's committed chips are already lost, so they don't
 * count). In-memory only — 0 when they aren't seated anywhere.
 */
export function getUserInPlayCents(userId: string): number {
  let total = 0;
  for (const live of liveTables.values()) {
    const seat = live.table.getSeatOf(userId);
    if (!seat) continue;
    total += seat.stack;
    if (
      live.table.handInProgress &&
      (seat.status === SeatStatus.ACTIVE || seat.status === SeatStatus.ALL_IN)
    ) {
      total += seat.committedThisHand;
    }
  }
  return total;
}

/**
 * After a successful club leave: vacate the user's (empty-stack) seats at the
 * club's live tables and drop their sockets from those rooms, so they stop
 * receiving the table feed. Any stack still found (it can't be — `leaveClub`
 * requires zero) goes through the normal cash-out path.
 */
export async function removeUserFromClubTables(
  clubId: string,
  userId: string,
): Promise<void> {
  // No longer a member: stop their sockets' live-lobby feed for this club.
  if (ioInstance) {
    for (const s of await ioInstance.in(clubLobbyRoom(clubId)).fetchSockets()) {
      if (s.data.userId === userId) s.leave(clubLobbyRoom(clubId));
    }
  }
  for (const [tableId, live] of liveTables) {
    if (live.clubId !== clubId) continue;
    const io = getIoOrThrow();
    const seat = live.table.getSeatOf(userId);
    if (seat) {
      const seatIndex = seat.index;
      const wasInProgress = live.table.handInProgress;
      if (await standUpAndCashOut(live, userId)) {
        emitSeatUpdate(io, tableId, seatIndex, userId, 'STOOD_UP');
        broadcastTable(io, tableId, live, wasInProgress);
      }
    }
    for (const s of await io.in(tableId).fetchSockets()) {
      if (s.data.userId === userId) s.leave(tableId);
    }
  }
}

export interface KickResult {
  tableId: string;
  userId: string;
  seatIndex: number;
  /** God Mode bot — nothing was cashed out. */
  isMock: boolean;
  /** Stack the seat held when kicked, in cents (returned to the club balance for real players). */
  stack: number;
}

/**
 * Staff kick (club OWNER / platform ADMIN — authorized by the route via
 * `assertCanKickFromTable`): vacate `userId`'s seat at `tableId` and cash
 * them out exactly like a voluntary stand-up. Between hands only — mid-hand
 * `PokerTable.standUp` would fold the seat, which a kick must never do.
 * Works for God Mode bots too. The kicked user's sockets get `server:kicked`
 * and are dropped from the room (they may rejoin — a kick is not a ban); the
 * room sees `server:seatUpdate` with reason `KICKED`.
 *
 * @throws {NotFoundError} the table isn't live in `clubId` or `userId` isn't seated.
 * @throws {ConflictError} a hand is in progress, or the table is closing.
 */
export async function kickFromLiveTable(
  clubId: string,
  tableId: string,
  userId: string,
): Promise<KickResult> {
  const live = liveTables.get(tableId);
  const seat =
    live && live.clubId === clubId ? live.table.getSeatOf(userId) : null;
  if (!live || !seat) throw new NotFoundError('seated player', userId);
  if (live.closing || shuttingDown) throw new ConflictError('table is closing');
  // Let a rebuy that is mid-commit land on the stack before it is cashed out.
  await live.rebuyChains.get(userId);
  if (liveTables.get(tableId) !== live || live.table.getSeatOf(userId) !== seat) {
    throw new NotFoundError('seated player', userId);
  }
  // Checked synchronously right before `standUpAndCashOut` vacates the seat
  // (no await in between), so a hand can't be dealt in the gap.
  if (live.table.handInProgress) {
    throw new ConflictError(
      'a hand is in progress — players can only be removed between hands',
    );
  }

  const io = getIoOrThrow();
  const seatIndex = seat.index;
  const stack = seat.stack;
  let cashOutError: unknown = null;
  try {
    await standUpAndCashOut(live, userId);
  } catch (err) {
    // The seat is already vacated by now — still tell everyone, then fail.
    cashOutError = err;
    console.error(`[table] cash-out of kicked ${userId} on ${tableId} failed`, err);
  }

  emitSeatUpdate(io, tableId, seatIndex, userId, 'KICKED');
  for (const s of await io.in(tableId).fetchSockets()) {
    if (s.data.userId !== userId) continue;
    s.emit('server:kicked', { tableId, seatIndex, reason: 'KICKED_BY_STAFF', stack });
    s.leave(tableId);
  }
  broadcastTable(io, tableId, live, false);
  console.log(`[table] kicked ${userId} from seat ${seatIndex} on ${tableId}`);

  if (cashOutError) throw cashOutError;
  return { tableId, userId, seatIndex, isMock: isMockUserId(userId), stack };
}

/**
 * Nickname of God Mode bot `userId` if it's seated at a live table of
 * `clubId`, else null (also null for any non-`mock-*` id). Lets the stats
 * route treat a seated bot as a valid stats target without a DB row.
 */
export function findSeatedMockNickname(
  clubId: string,
  userId: string,
): string | null {
  if (!isMockUserId(userId)) return null;
  for (const live of liveTables.values()) {
    if (live.clubId === clubId && live.table.getSeatOf(userId)) {
      return nicknameByUserId.get(userId) ?? userId;
    }
  }
  return null;
}

/**
 * Stand everyone up (real players are cashed out to their club balance), tell
 * the room the table is gone, and drop every socket, timer and cache entry for
 * it. Only called between hands, so every stack is whole.
 */
async function shutdownLiveTable(
  io: IO,
  tableId: string,
  live: LiveTable,
): Promise<void> {
  if (liveTables.get(tableId) !== live) return; // already shut down
  // Unregister first so socket handlers (leave / disconnect / stand up) can no
  // longer reach it — each seat is cashed out exactly once, right here.
  liveTables.delete(tableId);
  const pending = nextHandTimers.get(tableId);
  if (pending) clearTimeout(pending);
  nextHandTimers.delete(tableId);
  const runout = runoutTimers.get(tableId);
  if (runout) clearTimeout(runout);
  runoutTimers.delete(tableId);
  clearMockMoveTimer(tableId);
  clearActionClock(tableId);
  for (const g of live.bustGrace.values()) clearTimeout(g.timer);
  live.bustGrace.clear();
  for (const d of live.disconnected.values()) if (d.timer) clearTimeout(d.timer);
  live.disconnected.clear();
  for (const timer of live.awayTimers.values()) clearTimeout(timer);
  live.awayTimers.clear();
  tableChat.clearTable(tableId);

  const seated = live.table.seats
    .filter((s) => s.userId !== null)
    .map((s) => ({ userId: s.userId!, seatIndex: s.index }));
  for (const { userId, seatIndex } of seated) {
    try {
      await standUpAndCashOut(live, userId);
      emitSeatUpdate(io, tableId, seatIndex, userId, 'STOOD_UP');
    } catch (err) {
      // Keep going: one failed credit must not strand everyone else's stack.
      console.error(
        `[table] cash-out of ${userId} failed while closing ${tableId}`,
        err,
      );
    }
  }

  io.to(tableId).emit('server:tableClosed', { tableId, reason: 'DELETED' });
  io.in(tableId).socketsLeave(tableId);
  // No longer in `liveTables`, so `emitSeatUpdate` above couldn't reach the lobby.
  syncLobby(io, tableId, live);
  console.log(`[table] closed deleted table ${tableId} (${seated.length} seat(s) cleared)`);
}

export interface ShutdownReport {
  /** Live tables that were closed. */
  tables: number;
  /** Seats (real players) whose chips went back to the wallet. */
  seatsCashedOut: number;
  cashedOutCents: number;
  /** Hands cut short — every player got their start-of-hand stack back. */
  handsVoided: number;
  /** Hands that only had cards left to deal (all-in runout / showdown) and were finished. */
  handsCompleted: number;
  /** Cash-outs that could not commit — left on the journal for boot recovery. */
  failures: number;
}

/**
 * Graceful shutdown (SIGTERM / SIGINT / fatal error): return every chip at
 * every live table to its owner's wallet through the normal cash-out path
 * (`CASH_OUT` ledger row + journal row removed, one transaction per seat),
 * then tell each room the table is closed.
 *
 * A hand in progress:
 *   • only cards left to come (all-in runout, or the final board waiting for
 *     the award) — no decision is pending, so it is **finished** right away
 *     and settled normally (rake, hand history);
 *   • anyone still to act — the hand is **voided**: every player gets back
 *     their start-of-hand stack (`stack + committedThisHand`), including a
 *     player who stood up mid-hand (their dead money). No rake, no history.
 *
 * Idempotent with boot recovery: a cash-out that can't commit leaves its
 * journal row, and the next boot refunds it (`recoverStrandedStakes`).
 * From the first line on, no new seat / rebuy / action / hand is accepted.
 */
export async function shutdownAllLiveTables(): Promise<ShutdownReport> {
  shuttingDown = true;
  const report: ShutdownReport = {
    tables: 0,
    seatsCashedOut: 0,
    cashedOutCents: 0,
    handsVoided: 0,
    handsCompleted: 0,
    failures: 0,
  };
  const io = ioInstance;
  for (const [tableId, live] of [...liveTables]) {
    try {
      await drainTableForShutdown(io, tableId, live, report);
    } catch (err) {
      report.failures += 1;
      console.error(`[shutdown] closing ${tableId} failed`, err);
    }
  }
  // Cash-outs that failed earlier get one more try; hand history / rake writes finish.
  report.failures += await retryPendingCashOuts();
  await Promise.allSettled([...backgroundWrites]);
  console.log(
    `[shutdown] ${report.tables} table(s) closed: ${report.seatsCashedOut} seat(s) cashed out ` +
      `(${formatCents(report.cashedOutCents)}), ${report.handsCompleted} hand(s) finished, ` +
      `${report.handsVoided} voided, ${report.failures} failure(s)`,
  );
  return report;
}

async function drainTableForShutdown(
  io: IO | null,
  tableId: string,
  live: LiveTable,
  report: ShutdownReport,
): Promise<void> {
  const stopTimers = (): void => {
    const pending = nextHandTimers.get(tableId);
    if (pending) clearTimeout(pending);
    nextHandTimers.delete(tableId);
    const runout = runoutTimers.get(tableId);
    if (runout) clearTimeout(runout);
    runoutTimers.delete(tableId);
    clearMockMoveTimer(tableId);
    clearActionClock(tableId);
    for (const g of live.bustGrace.values()) clearTimeout(g.timer);
    live.bustGrace.clear();
    for (const d of live.disconnected.values()) if (d.timer) clearTimeout(d.timer);
    live.disconnected.clear();
    for (const timer of live.awayTimers.values()) clearTimeout(timer);
    live.awayTimers.clear();
  };
  stopTimers();
  // Buy-ins / rebuys / cash-outs already in flight finish first.
  await tableMoneySettled(live);
  if (liveTables.get(tableId) !== live) return; // closed meanwhile (deleted table)

  const t = live.table;
  let voided = false;
  if (t.handInProgress) {
    if (t.awaitingAdvance) {
      try {
        while (t.handInProgress && t.awaitingAdvance) t.continueRunout();
      } catch (err) {
        console.error(`[shutdown] could not finish the runout on ${tableId} — voiding the hand`, err);
      }
    }
    if (!t.handInProgress) {
      report.handsCompleted += 1;
      // Final state + `server:handResult`, rake, hand history, journal sync.
      if (io) broadcastTable(io, tableId, live, true);
      else persistHandEnd(live);
      stopTimers();
      await tableMoneySettled(live);
    } else {
      voided = true;
      report.handsVoided += 1;
      console.log(`[shutdown] voiding hand #${t.handNumber} on ${tableId} — start-of-hand stacks returned`);
    }
  }

  // Unregister: from here no handler can reach this table. Everything below
  // up to the first await is synchronous, so the amounts are one snapshot.
  liveTables.delete(tableId);
  report.tables += 1;
  tableChat.clearTable(tableId);

  const payouts = new Map<string, { seatIndex: number | null; cents: number }>();
  for (const seat of t.seats) {
    if (!seat.userId || isMockUserId(seat.userId)) continue;
    payouts.set(seat.userId, {
      seatIndex: seat.index,
      cents: seat.stack + (voided ? seat.committedThisHand : 0),
    });
  }
  if (voided) {
    for (const [userId, cents] of live.departedThisHand) {
      const seated = payouts.get(userId);
      if (seated) {
        seated.cents += cents;
      } else if (!pendingCashOuts.has(cashOutKey(tableId, userId))) {
        payouts.set(userId, { seatIndex: null, cents });
      }
      // else: their own cash-out is still pending — its journal row still
      // holds stack + dead money, and the retry / boot recovery pays it whole.
    }
  }

  for (const [userId, { seatIndex, cents }] of payouts) {
    try {
      await cashOutStack(live, userId, cents);
      report.seatsCashedOut += 1;
      report.cashedOutCents += cents;
      if (io && seatIndex !== null) emitSeatUpdate(io, tableId, seatIndex, userId, 'STOOD_UP');
    } catch {
      // Logged by `cashOutStack`; the journal row stays for boot recovery.
    }
  }

  if (io) {
    io.to(tableId).emit('server:tableClosed', { tableId, reason: 'SERVER_RESTART' });
    io.in(tableId).socketsLeave(tableId);
    syncLobbyEmpty(io, tableId, live);
  }
}

/** Lobby: a table closed by a restart shows as empty and idle. */
function syncLobbyEmpty(io: IO, tableId: string, live: LiveTable): void {
  try {
    io.to(clubLobbyRoom(live.clubId)).emit('server:clubTableUpdate', {
      clubId: live.clubId,
      tableId,
      seatedCount: 0,
      maxSeats: live.table.seats.length,
      handRunning: false,
    });
  } catch (err) {
    console.error(`[lobby] update for ${tableId} failed`, err);
  }
}

/* -------------------------------------------------------------------------- */
/*  Engine helpers                                                            */
/* -------------------------------------------------------------------------- */

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), hi);
}

/**
 * Coerce untrusted socket input to a safe integer, or `null` if it isn't one.
 * `seatIndex`/`buyIn` are typed as `number` on `ClientToServerEvents`, but
 * that type is not enforced at runtime — a socket payload is raw JSON, so a
 * numeric string (e.g. `"500"`) must still be accepted rather than silently
 * failing `Number.isInteger` and blocking a buy-in a player can actually afford.
 */
function toInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

/** Players the next hand would deal in (the engine applies the missed-blind rule). */
function seatedFundedCount(table: PokerTable): number {
  return table.dealableSeatCount();
}

/** Start a hand if one isn't running and there are enough funded players. */
function tryStartHand(table: PokerTable): boolean {
  if (table.handInProgress) return false;
  if (shuttingDown) return false;
  if (liveTables.get(table.tableId)?.closing) return false;
  // A buy-in is mid-flight (seat reserved, debit not yet committed): never
  // deal around it — the claim retries the start once it settles.
  if (pendingSeatClaims.get(table.tableId)?.size) return false;
  // Same for a rebuy whose debit hasn't committed yet.
  const live = liveTables.get(table.tableId);
  if (live && live.rebuysInFlight > 0) return false;
  // Still in the post-award hold — the pending timer deals the next hand.
  // (Previously a sit-down / sit-in / bot seat here cut the win moment short.)
  if (nextHandTimers.has(table.tableId)) return false;
  const funded = seatedFundedCount(table);
  if (funded < 2) {
    if (live) live.dealing = false;
    return false;
  }
  if (live && !live.dealing && funded < live.autoStartPlayers) return false;
  table.startHand();
  if (live) live.dealing = true;
  if (live) {
    // Dead money only ever belongs to the hand it was left in.
    live.departedThisHand.clear();
    live.handNicknames = new Map(
      (table.handLog?.players ?? []).map((p) => [
        p.userId,
        nicknameByUserId.get(p.userId) ?? p.userId,
      ]),
    );
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/*  Seat claims (buy-in)                                                      */
/* -------------------------------------------------------------------------- */

/**
 * tableId -> seatIndex -> userId: seats whose buy-in is in flight. A seat is
 * reserved synchronously (before any await) the moment a claim passes its
 * checks, so a second player, a bot (`mockSeatUser`) or a second tab can
 * never grab the same seat while the first claim's debit is committing —
 * they get `SEAT_TAKEN` / `ALREADY_SEATED` instead of a silent failure.
 */
const pendingSeatClaims = new Map<string, Map<number, string>>();

function isSeatFree(live: LiveTable, seatIndex: number): boolean {
  return (
    live.table.seats[seatIndex]?.status === SeatStatus.EMPTY &&
    !pendingSeatClaims.get(live.table.tableId)?.has(seatIndex)
  );
}

function hasPendingClaim(tableId: string, userId: string): boolean {
  const claims = pendingSeatClaims.get(tableId);
  if (!claims) return false;
  for (const u of claims.values()) if (u === userId) return true;
  return false;
}

/** First seat that is empty and not mid-claim, or -1. */
function firstFreeSeat(live: LiveTable): number {
  return live.table.seats.findIndex((s) => isSeatFree(live, s.index));
}

/* -------------------------------------------------------------------------- */
/*  Live lobby                                                                */
/* -------------------------------------------------------------------------- */

/** Socket.io room of a club's lobby watchers (table rooms are bare table ids). */
export function clubLobbyRoom(clubId: string): string {
  return `club:${clubId}`;
}

function lobbySnapshot(tableId: string, live: LiveTable): ClubTableUpdatePayload {
  return {
    clubId: live.clubId,
    tableId,
    seatedCount: live.table.seats.filter((s) => s.userId !== null).length,
    maxSeats: live.table.seats.length,
    handRunning: live.table.handInProgress,
  };
}

/**
 * Live occupancy of a table (players + bots, hand running), or null if it
 * isn't live in memory (= empty and idle). Feeds `GET /api/clubs/:clubId/tables`.
 */
export function liveTableLobbyInfo(
  tableId: string,
): { seatedCount: number; handRunning: boolean } | null {
  const live = liveTables.get(tableId);
  if (!live) return null;
  const { seatedCount, handRunning } = lobbySnapshot(tableId, live);
  return { seatedCount, handRunning };
}

/** Occupancy of every live table of a club — the `client:watchClub` ack snapshot. */
function clubLobbySnapshot(clubId: string): ClubTableUpdatePayload[] {
  const out: ClubTableUpdatePayload[] = [];
  for (const [tableId, live] of liveTables) {
    if (live.clubId === clubId) out.push(lobbySnapshot(tableId, live));
  }
  return out;
}

/**
 * Tell the club's lobby watchers a table's occupancy, if it changed since the
 * last emit (seat taken / freed, hand started / ended). Called from every
 * state broadcast and seat update, so it is cheap and idempotent. Never throws
 * — the lobby feed must not break play.
 */
function syncLobby(io: IO, tableId: string, live: LiveTable): void {
  try {
    const payload = lobbySnapshot(tableId, live);
    const sig = `${payload.seatedCount}/${payload.maxSeats}/${payload.handRunning}`;
    if (live.lobbySig === sig) return;
    live.lobbySig = sig;
    io.to(clubLobbyRoom(live.clubId)).emit('server:clubTableUpdate', payload);
  } catch (err) {
    console.error(`[lobby] update for ${tableId} failed`, err);
  }
}

/** Throws the exact reason `buyInCents` can't be used at this table. */
function assertBuyInInRange(live: LiveTable, buyInCents: number | null): asserts buyInCents is number {
  if (buyInCents === null || !Number.isSafeInteger(buyInCents) || buyInCents <= 0) {
    throw new TableActionError(
      'INVALID_BUY_IN',
      'buy-in must be a positive whole number of cents',
    );
  }
  if (buyInCents < live.buyInMin) {
    throw new TableActionError(
      'BELOW_MIN_BUYIN',
      `minimum buy-in at this table is ${formatCents(live.buyInMin)}`,
    );
  }
  if (buyInCents > live.buyInMax) {
    throw new TableActionError(
      'ABOVE_MAX_BUYIN',
      `maximum buy-in at this table is ${formatCents(live.buyInMax)}`,
    );
  }
}

/** Map anything thrown on a seat path to a `TableActionError` with a code. */
function toTableActionError(err: unknown, fallback: TableErrorCode = 'BAD_REQUEST'): TableActionError {
  if (err instanceof TableActionError) return err;
  const message = err instanceof Error ? err.message : 'request failed';
  // Engine guards (`PokerTable.sitDown`) — normally pre-empted by the checks
  // in `claimSeat`, mapped here as a safety net.
  if (/seat \d+ is taken/.test(message)) return new TableActionError('SEAT_TAKEN', 'that seat was just taken — pick another');
  if (/already seated/.test(message)) return new TableActionError('ALREADY_SEATED', 'you are already seated at this table');
  if (err instanceof NotFoundError) return new TableActionError('NOT_CLUB_MEMBER', 'you are not a member of this club');
  return new TableActionError(fallback, message);
}

export interface SeatClaimResult {
  tableId: string;
  seatIndex: number;
  /** Seated stack, cents (always exactly the buy-in). */
  stackCents: number;
  /** Caller's club balance after the debit, cents. */
  balanceCents: number;
}

/**
 * The single path every real player takes into a seat. Synchronous checks
 * (table open, seat valid + free, caller not already seated, buy-in within
 * bounds) → reserve the seat → `debitBuyInAndSeat`, which debits the exact
 * buy-in, writes the `BUY_IN` ledger row and claims the engine seat in **one**
 * DB transaction. Any failure leaves nothing behind: no debit, no ledger row,
 * no ghost seat, no reservation. Never seats for less (or more) than asked.
 *
 * @throws {TableActionError} with the exact reason.
 */
async function claimSeat(
  live: LiveTable,
  userId: string,
  seatIndex: number,
  buyInCents: number,
  clientIp: string | null = null,
): Promise<SeatClaimResult> {
  const tableId = live.table.tableId;
  if (live.closing || liveTables.get(tableId) !== live) {
    throw new TableActionError('TABLE_CLOSED', 'this table is closing — pick another table');
  }
  if (!Number.isInteger(seatIndex) || seatIndex < 0 || seatIndex >= live.table.maxSeats) {
    throw new TableActionError(
      'INVALID_SEAT',
      `seatIndex must be 0..${live.table.maxSeats - 1}`,
    );
  }
  if (live.table.getSeatOf(userId) || hasPendingClaim(tableId, userId)) {
    throw new TableActionError('ALREADY_SEATED', 'you are already seated at this table');
  }
  if (!isSeatFree(live, seatIndex)) {
    throw new TableActionError(
      firstFreeSeat(live) === -1 ? 'TABLE_FULL' : 'SEAT_TAKEN',
      firstFreeSeat(live) === -1
        ? 'the table is full'
        : `seat ${seatIndex + 1} is taken — pick another`,
    );
  }
  assertBuyInInRange(live, buyInCents);
  if (pendingCashOuts.has(cashOutKey(tableId, userId))) {
    throw new TableActionError(
      'BAD_REQUEST',
      'your last cash-out at this table is still being processed — try again in a moment',
    );
  }

  assertIpAllowed(live, userId, clientIp);

  // Reserve — no await between the checks above and this line.
  if (live.restrictIp && clientIp && !isMockUserId(userId)) live.seatIps.set(userId, clientIp);
  let claims = pendingSeatClaims.get(tableId);
  if (!claims) pendingSeatClaims.set(tableId, (claims = new Map()));
  claims.set(seatIndex, userId);
  const release = (): void => {
    claims!.delete(seatIndex);
    if (claims!.size === 0 && pendingSeatClaims.get(tableId) === claims) {
      pendingSeatClaims.delete(tableId);
    }
  };

  let debited = false;
  try {
    // One transaction: wallet debit + BUY_IN row + the crash-safety journal
    // row. The callback is the last pre-commit check; the engine seat itself
    // is claimed only once the money has really moved (the reservation above
    // keeps the seat ours meanwhile).
    const balanceCents = await withTableLock(live, () =>
      debitBuyInAndSeat(
        userId,
        live.clubId,
        buyInCents,
        () => {
          if (shuttingDown || live.closing || liveTables.get(tableId) !== live) {
            throw new TableActionError('TABLE_CLOSED', 'this table closed while you were sitting down');
          }
        },
        { tableId },
      ),
    );
    debited = true;
    if (shuttingDown || live.closing || liveTables.get(tableId) !== live) {
      throw new TableActionError('TABLE_CLOSED', 'this table closed while you were sitting down');
    }
    live.table.sitDown(userId, seatIndex, buyInCents);
    release();
    return { tableId, seatIndex, stackCents: buyInCents, balanceCents };
  } catch (err) {
    if (live.table.seats[seatIndex]?.userId === userId) {
      live.table.standUp(userId);
    }
    if (debited) {
      // The buy-in committed but the seat could not be taken (the table closed
      // in between): hand the exact buy-in straight back through the journal.
      try {
        await cashOutStack(live, userId, buyInCents, 0, `table_buy_in_reversal:${tableId}`);
      } catch (refundErr) {
        console.error(`[wallet] buy-in reversal for ${userId} on ${tableId} is pending retry`, refundErr);
      }
    }
    release();
    // A hand start may have been held back for this claim — retry it now.
    if (liveTables.get(tableId) === live && tryStartHand(live.table)) {
      broadcastTable(getIoOrThrow(), tableId, live, false);
    }
    throw toTableActionError(err);
  }
}

/** Club balance of `userId`, in cents, or null if not a member. */
async function balanceCents(live: LiveTable, userId: string): Promise<number | null> {
  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId: live.clubId, userId } },
    select: { chipsCents: true },
  });
  return member ? centsFromDb(member.chipsCents) : null;
}

/**
 * Legacy `joinTable` behaviour: take the first free seat.
 *  - No `requestedBuyIn` ⇒ best-effort legacy default (100bb), clamped into
 *    the table's range and the caller's balance — there's no explicit client
 *    intent to hold it to.
 *  - An explicit `requestedBuyIn` ⇒ held to it exactly like `client:sitDown`
 *    (range + balance), never silently clamped.
 */
async function autoSeat(
  live: LiveTable,
  userId: string,
  requestedBuyIn?: number,
  clientIp: string | null = null,
): Promise<SeatClaimResult> {
  if (live.table.getSeatOf(userId) || hasPendingClaim(live.table.tableId, userId)) {
    throw new TableActionError('ALREADY_SEATED', 'you are already seated at this table');
  }
  if (firstFreeSeat(live) === -1) {
    throw new TableActionError('TABLE_FULL', 'the table is full');
  }

  let target: number;
  if (requestedBuyIn === undefined) {
    const balance = await balanceCents(live, userId);
    if (balance === null) {
      throw new TableActionError('NOT_CLUB_MEMBER', 'you are not a member of this club');
    }
    if (balance < live.buyInMin) {
      throw new TableActionError(
        'INSUFFICIENT_BALANCE',
        `not enough chips: you have ${formatCents(balance)}, the minimum buy-in is ${formatCents(live.buyInMin)}`,
      );
    }
    const want = live.table.bigBlind * LEGACY_AUTO_BUY_IN_BB;
    target = Math.min(Math.max(want, live.buyInMin), live.buyInMax, balance);
  } else {
    assertBuyInInRange(live, requestedBuyIn);
    target = requestedBuyIn;
  }

  // Re-pick after the await — the earlier free seat may have gone.
  const openIndex = firstFreeSeat(live);
  if (openIndex === -1) {
    throw new TableActionError('TABLE_FULL', 'the table is full');
  }
  return claimSeat(live, userId, openIndex, target, clientIp);
}

/**
 * Game Restriction "IP" (ClubGG): refuse a seat when another real player who
 * is seated (or mid-claim) at this table came from the same IP address. An
 * unknown address can't be compared and is let through. Bots are exempt.
 */
function assertIpAllowed(live: LiveTable, userId: string, clientIp: string | null): void {
  if (!live.restrictIp || !clientIp || isMockUserId(userId)) return;
  const tableId = live.table.tableId;
  for (const [otherId, otherIp] of live.seatIps) {
    if (otherId === userId || otherIp !== clientIp) continue;
    if (live.table.getSeatOf(otherId) || hasPendingClaim(tableId, otherId)) {
      throw new TableActionError(
        'SAME_IP',
        'another player at this table is on the same IP address (IP restriction)',
      );
    }
  }
}

/** Cash-out attempts before handing the job to the background retry sweep. */
const CASH_OUT_ATTEMPTS = 3;
/** How often the background sweep retries cash-outs that could not commit. */
const CASH_OUT_SWEEP_MS = 5_000;

interface CashOutJob {
  tableId: string;
  clubId: string;
  userId: string;
  amountCents: number;
  /** Dead money still in a running pot (stood up mid-hand); 0 once that hand ended. */
  inPotCents: number;
  memo: string;
  /** The table's money queue — retries stay in order with its other writes. */
  live: LiveTable;
  /** Every inline attempt failed — the background sweep owns the job now. */
  failed: boolean;
}

/**
 * Cash-outs whose credit could not commit (DB blip). The seat is already
 * vacated, but nothing is lost: the journal row (`TableSeatStake`) is only
 * deleted by the transaction that credits the wallet, so it is still there.
 * These jobs are retried every `CASH_OUT_SWEEP_MS` until they commit; if the
 * process dies first, boot recovery refunds the row instead.
 */
const pendingCashOuts = new Map<string, CashOutJob>();
let cashOutSweepTimer: NodeJS.Timeout | null = null;

function cashOutKey(tableId: string, userId: string): string {
  return `${tableId}:${userId}`;
}

/** One try: credit + CASH_OUT row + journal row removal, in one transaction. */
async function settleCashOut(job: CashOutJob): Promise<void> {
  const outcome = await settleStake({
    tableId: job.tableId,
    clubId: job.clubId,
    userId: job.userId,
    amountCents: job.amountCents,
    memo: job.memo,
    leaveInPotCents: job.inPotCents,
  });
  if (outcome === 'NO_STAKE') {
    // The journal row is gone: another process (a newer deployment's boot
    // recovery) already returned this seat's chips. Paying again would mint.
    console.error(
      `[wallet] cash-out of ${formatCents(job.amountCents)} for ${job.userId} on ${job.tableId} skipped: ` +
        `no journal row (already refunded by recovery). If the amounts differ this needs a manual ADJUSTMENT.`,
    );
  } else if (outcome === 'NO_MEMBER') {
    console.error(
      `[wallet] cash-out of ${formatCents(job.amountCents)} for ${job.userId} on ${job.tableId}: ` +
        `no membership in club ${job.clubId} — kept on the journal, needs a manual ADJUSTMENT`,
    );
  }
}

function schedulePendingCashOutSweep(): void {
  if (cashOutSweepTimer || pendingCashOuts.size === 0) return;
  cashOutSweepTimer = setTimeout(() => {
    cashOutSweepTimer = null;
    void retryPendingCashOuts().finally(schedulePendingCashOutSweep);
  }, CASH_OUT_SWEEP_MS);
  cashOutSweepTimer.unref?.();
}

let cashOutSweep: Promise<number> | null = null;

/**
 * Retry every failed cash-out once (one sweep at a time). Returns how many
 * are still pending. Never throws.
 */
export function retryPendingCashOuts(): Promise<number> {
  if (!cashOutSweep) {
    cashOutSweep = sweepPendingCashOuts().finally(() => {
      cashOutSweep = null;
    });
  }
  return cashOutSweep;
}

async function sweepPendingCashOuts(): Promise<number> {
  for (const [key, job] of [...pendingCashOuts]) {
    if (!job.failed) continue; // still being tried inline by `cashOutStack`
    try {
      await withTableLock(job.live, () => settleCashOut(job));
      if (pendingCashOuts.get(key) === job) pendingCashOuts.delete(key);
      console.log(
        `[wallet] delayed cash-out of ${formatCents(job.amountCents)} for ${job.userId} on ${job.tableId} committed`,
      );
    } catch (err) {
      console.error(
        `[wallet] cash-out still pending: user=${job.userId} club=${job.clubId} ` +
          `table=${job.tableId} amountCents=${job.amountCents}`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return pendingCashOutCount();
}

/** Cash-outs that failed and are waiting for the retry sweep (tests / health). */
export function pendingCashOutCount(): number {
  let n = 0;
  for (const job of pendingCashOuts.values()) if (job.failed) n += 1;
  return n;
}

/**
 * Credit `stackCents` (exact, to the cent) to the club balance, retrying a
 * transient DB failure. The seat is already vacated by the caller. Durable: if
 * every attempt fails the job joins `pendingCashOuts` (retried in the
 * background) and the journal row stays as the claim on those chips — a short
 * DB outage can delay a cash-out but never lose it. Still throws then, so the
 * caller can tell the player it is delayed.
 */
async function cashOutStack(
  live: LiveTable,
  userId: string,
  stackCents: number,
  inPotCents = 0,
  memo = `table_cash_out:${live.table.tableId}`,
): Promise<void> {
  const tableId = live.table.tableId;
  const job: CashOutJob = {
    tableId,
    clubId: live.clubId,
    userId,
    amountCents: stackCents,
    inPotCents,
    memo,
    live,
    failed: false,
  };
  // Registered up front so the end-of-hand journal sync knows this player is
  // still owed their stack while the credit is in flight.
  const key = cashOutKey(tableId, userId);
  pendingCashOuts.set(key, job);
  try {
    await withTableLock(live, async () => {
      let lastErr: unknown;
      for (let attempt = 1; attempt <= CASH_OUT_ATTEMPTS; attempt++) {
        try {
          await settleCashOut(job);
          return;
        } catch (err) {
          lastErr = err;
          if (attempt < CASH_OUT_ATTEMPTS) {
            await new Promise((r) => setTimeout(r, 150 * attempt));
          }
        }
      }
      throw lastErr;
    });
    if (pendingCashOuts.get(key) === job) pendingCashOuts.delete(key);
  } catch (err) {
    console.error(
      `[wallet] CASH-OUT DELAYED after ${CASH_OUT_ATTEMPTS} attempts — will keep retrying; ` +
        `the journal row holds the claim: user=${userId} club=${live.clubId} table=${tableId} ` +
        `amountCents=${stackCents}`,
      err,
    );
    job.failed = true;
    schedulePendingCashOutSweep();
    throw err;
  }
}

/**
 * Stand a player up and return their remaining stack — exactly, to the cent —
 * to their club balance. The stack is read and the seat vacated synchronously
 * (so nothing can change the stack in between), then credited.
 */
/**
 * Whether some *other* live socket of `userId` is in the `tableId` room.
 * Synchronous (local adapter) so of two sockets closing back to back, the
 * last one always sees itself alone and frees the seat.
 */
function userHasOtherSocketInRoom(
  io: IO,
  tableId: string,
  userId: string,
  exceptSocketId: string,
): boolean {
  const room = io.sockets.adapter.rooms.get(tableId);
  if (!room) return false;
  for (const id of room) {
    if (id === exceptSocketId) continue;
    const other = io.sockets.sockets.get(id);
    if (other?.connected && other.data.userId === userId) return true;
  }
  return false;
}

/**
 * Leaving the room (`client:leaveTable`, or a dropped socket whose reconnect
 * grace ran out) keeps the seat and stack: the player is marked sitting out
 * so they aren't dealt into further hands, and a hand already in progress is
 * left to the action clock (auto-fold). Explicit `client:standUp` is the only
 * way to cash out.
 */
function keepSeatAway(
  io: IO,
  tableId: string,
  live: LiveTable,
  userId: string,
  reason: 'DISCONNECTED' | 'SIT_OUT',
): void {
  const seat = live.table.getSeatOf(userId);
  if (!seat) return;
  const wasInProgress = live.table.handInProgress;
  live.away.add(userId);
  live.table.setSittingOut(userId, true);
  armAwayStandUp(io, tableId, live, userId, awayStandUpMs());
  emitSeatUpdate(io, tableId, seat.index, userId, reason);
  broadcastTable(io, tableId, live, wasInProgress);
}

function clearAwayTimer(live: LiveTable, userId: string): void {
  const timer = live.awayTimers.get(userId);
  if (timer) clearTimeout(timer);
  live.awayTimers.delete(userId);
}

/** (Re)start the away auto stand-up countdown for a kept seat. `ms <= 0` ⇒ none. */
function armAwayStandUp(
  io: IO,
  tableId: string,
  live: LiveTable,
  userId: string,
  ms: number,
): void {
  if (live.awayTimers.has(userId) || ms <= 0) return;
  const timer = setTimeout(() => {
    live.awayTimers.delete(userId);
    expireAway(io, tableId, live, userId).catch((err) => {
      console.error(`[table] away stand-up of ${userId} on ${tableId} failed`, err);
    });
  }, ms);
  timer.unref?.();
  live.awayTimers.set(userId, timer);
}

/** Away for too long: stand the player up and return their stack to the wallet. */
async function expireAway(
  io: IO,
  tableId: string,
  live: LiveTable,
  userId: string,
): Promise<void> {
  if (shuttingDown || liveTables.get(tableId) !== live || !live.away.has(userId)) return;
  await live.rebuyChains.get(userId);
  if (shuttingDown || liveTables.get(tableId) !== live || !live.away.has(userId)) return;
  const seat = live.table.getSeatOf(userId);
  if (!seat) return;
  // Still in a hand they were dealt into before leaving — never fold them out
  // of it here; look again shortly.
  if (isDealtIntoRunningHand(live, userId)) {
    armAwayStandUp(io, tableId, live, userId, 5_000);
    return;
  }
  const seatIndex = seat.index;
  const wasInProgress = live.table.handInProgress;
  console.log(`[table] ${userId} away too long on ${tableId} — standing up seat ${seatIndex}`);
  let stoodUp = true;
  try {
    stoodUp = await standUpAndCashOut(live, userId);
  } finally {
    if (stoodUp) emitSeatUpdate(io, tableId, seatIndex, userId, 'STOOD_UP');
    broadcastTable(io, tableId, live, wasInProgress);
  }
}

function clearDisconnected(live: LiveTable, userId: string): boolean {
  const d = live.disconnected.get(userId);
  if (!d) return false;
  if (d.timer) clearTimeout(d.timer);
  live.disconnected.delete(userId);
  return true;
}

/**
 * The last socket of a seated player dropped. The seat, stack and cards stay
 * and the player is flagged `disconnected` for `disconnectGraceMs()`: they
 * are still dealt in, and their turns run on the normal action clock
 * (auto-check / auto-fold). Coming back within the grace (`client:joinTable`
 * from any device) restores them as if nothing happened; only when the grace
 * expires are they sat out — never cashed out.
 */
function startDisconnectGrace(
  io: IO,
  tableId: string,
  live: LiveTable,
  userId: string,
): void {
  const seat = live.table.getSeatOf(userId);
  if (!seat) return;
  // Already gone: they left the room earlier (sitting out) or already dropped.
  if (live.away.has(userId) || live.disconnected.has(userId)) return;
  const graceMs = disconnectGraceMs();
  if (graceMs <= 0) {
    live.disconnected.set(userId, { until: null, timer: null });
    keepSeatAway(io, tableId, live, userId, 'DISCONNECTED');
    return;
  }
  const timer = setTimeout(() => {
    try {
      expireDisconnectGrace(io, tableId, live, userId);
    } catch (err) {
      console.error(`[table] reconnect-grace expiry of ${userId} on ${tableId} failed`, err);
    }
  }, graceMs);
  timer.unref?.();
  live.disconnected.set(userId, { until: Date.now() + graceMs, timer });
  emitSeatUpdate(io, tableId, seat.index, userId, 'DISCONNECTED');
  broadcastTable(io, tableId, live, live.table.handInProgress);
  console.log(`[table] ${userId} dropped from ${tableId} — holding seat ${seat.index} for ${graceMs}ms`);
}

/** Grace ran out without a reconnect: sit the player out, chips stay at the table. */
function expireDisconnectGrace(
  io: IO,
  tableId: string,
  live: LiveTable,
  userId: string,
): void {
  const d = live.disconnected.get(userId);
  if (!d || liveTables.get(tableId) !== live) return;
  // Still disconnected, but no longer in grace.
  live.disconnected.set(userId, { until: null, timer: null });
  if (!live.table.getSeatOf(userId)) {
    live.disconnected.delete(userId);
    return;
  }
  console.log(`[table] reconnect grace expired: sitting out ${userId} on ${tableId}`);
  keepSeatAway(io, tableId, live, userId, 'SIT_OUT');
}

/**
 * A socket of `userId` (re)entered the room while they hold a seat: clear the
 * disconnected flag and, if they had been sat out for being away, sit them
 * back in. Returns whether anything changed.
 */
function welcomeBack(
  io: IO,
  tableId: string,
  live: LiveTable,
  userId: string,
  seatIndex: number,
): boolean {
  const wasDisconnected = clearDisconnected(live, userId);
  if (live.away.delete(userId)) {
    clearAwayTimer(live, userId);
    live.table.setSittingOut(userId, false);
    emitSeatUpdate(io, tableId, seatIndex, userId, 'SIT_IN');
    tryStartHand(live.table);
    return true;
  }
  if (wasDisconnected) {
    emitSeatUpdate(io, tableId, seatIndex, userId, 'RECONNECTED');
  }
  return wasDisconnected;
}

async function standUpAndCashOut(
  live: LiveTable,
  userId: string,
): Promise<boolean> {
  const seat = live.table.getSeatOf(userId);
  if (!seat) return false;
  const midHand = live.table.handInProgress;
  if (midHand && seat.status === SeatStatus.ALL_IN) {
    // All-in with the board still to come: standing up now would wipe the seat
    // and forfeit their share of the pot. Whoever asked (the player, staff, a
    // timer), the leave waits for the hand to be settled
    // (`processPendingLeaves`). Graceful shutdown never comes through here.
    live.pendingLeave.add(userId);
    live.autoRebuy.delete(userId);
    live.queuedRebuys.delete(userId);
    live.table.setSittingOut(userId, true);
    return false;
  }
  const stackBefore = seat.stack;
  const committedBefore = midHand ? seat.committedThisHand : 0;
  // The engine returns the leaver's final stack. It can be more than the stack
  // read above: a leaving bettor gets back the part of their bet that no
  // remaining player could cover. (An engine that returns nothing ⇒ the
  // stack as read.)
  const returned = live.table.standUp(userId) as unknown;
  // This stand-up ended the hand: snapshot its history now, before any await.
  if (midHand && !live.table.handInProgress) live.endedHandRecord = buildRecord(live);
  const stack =
    typeof returned === 'number' && Number.isSafeInteger(returned) && returned >= 0
      ? returned
      : stackBefore;
  // Standing up mid-hand folds: what the player put in (minus anything the
  // engine just handed back) stays in the pot as dead money. Remember it — if
  // the hand is voided by a restart it goes back to them (the journal row
  // keeps it as `inPotCents`).
  const committed = Math.max(0, committedBefore - Math.max(0, stack - stackBefore));
  live.autoRebuy.delete(userId);
  live.pendingLeave.delete(userId);
  live.away.delete(userId);
  clearAwayTimer(live, userId);
  clearDisconnected(live, userId);
  live.queuedRebuys.delete(userId);
  clearBustGrace(live, userId);
  nicknameByUserId.delete(userId);
  avatarByUserId.delete(userId);
  mockStyleByUserId.delete(userId);
  // God Mode mocks never touched the club ledger — skip cash-out.
  if (!isMockUserId(userId)) {
    let inPot = 0;
    if (midHand) {
      if (committed > 0) {
        live.departedThisHand.set(userId, (live.departedThisHand.get(userId) ?? 0) + committed);
      }
      inPot = live.departedThisHand.get(userId) ?? 0;
    }
    // Always goes through the journal, even for a 0 stack (drops the row).
    await cashOutStack(live, userId, stack, inPot);
  }
  return true;
}

/**
 * The hand just ended: stand up everyone who asked to leave while all-in
 * (`live.pendingLeave`) — now with whatever they won — and cash them out. The
 * seats are vacated synchronously (so they can't be dealt in again); the
 * credits join the table's money queue, after this hand's journal sync.
 */
function processPendingLeaves(io: IO, tableId: string, live: LiveTable): void {
  if (live.pendingLeave.size === 0) return;
  const leaving = [...live.pendingLeave];
  live.pendingLeave.clear();
  const jobs = leaving.map(async (userId) => {
    const seat = live.table.getSeatOf(userId);
    if (!seat) return;
    const seatIndex = seat.index;
    try {
      await standUpAndCashOut(live, userId);
    } catch {
      // Logged + queued for retry by `cashOutStack`; the seat is free either way.
    }
    emitSeatUpdate(io, tableId, seatIndex, userId, 'STOOD_UP');
  });
  const work = Promise.all(jobs).then(() => {
    if (liveTables.get(tableId) === live && !shuttingDown) broadcastTable(io, tableId, live, false);
  });
  trackBackground(work.catch((err) => console.error(`[table] deferred stand-up on ${tableId} failed`, err)));
}

function clearBustGrace(live: LiveTable, userId: string): void {
  const g = live.bustGrace.get(userId);
  if (g) clearTimeout(g.timer);
  live.bustGrace.delete(userId);
}

/**
 * After a hand, a 0-stack seat is not removed at once: a human keeps it for
 * `bustGraceMs()` (sitting out, nobody else can take it) and may rebuy. Bots
 * can't rebuy, so they go immediately. When the grace expires with the stack
 * still 0 the seat is stood up as before. Idempotent — an already-running
 * grace is left alone (the next-hand timer calls this every hand).
 */
async function clearBustedSeats(io: IO, tableId: string, live: LiveTable): Promise<void> {
  const busted = live.table.seats
    .filter((s) => s.userId !== null && s.stack <= 0)
    .map((s) => ({ userId: s.userId!, seatIndex: s.index }));
  const graceMs = bustGraceMs();
  for (const { userId, seatIndex } of busted) {
    if (live.bustGrace.has(userId)) continue;
    if (graceMs > 0 && !isMockUserId(userId) && !live.closing) {
      live.table.setSittingOut(userId, true);
      const until = Date.now() + graceMs;
      const timer = setTimeout(() => {
        expireBustGrace(io, tableId, live, userId).catch((err) => {
          console.error(`[table] bust-grace expiry of ${userId} on ${tableId} failed`, err);
        });
      }, graceMs);
      timer.unref?.();
      live.bustGrace.set(userId, { until, timer });
      console.log(`[table] holding busted seat ${seatIndex} (${userId}) on ${tableId} for ${graceMs}ms`);
      continue;
    }
    const ok = await standUpAndCashOut(live, userId);
    if (ok) {
      emitSeatUpdate(io, tableId, seatIndex, null, 'STOOD_UP');
      console.log(`[table] cleared busted seat ${seatIndex} (${userId}) on ${tableId}`);
    }
  }
}

/** Grace ran out: stand the player up if they're still at 0 and not mid-hand. */
async function expireBustGrace(
  io: IO,
  tableId: string,
  live: LiveTable,
  userId: string,
): Promise<void> {
  live.bustGrace.delete(userId);
  if (liveTables.get(tableId) !== live || shuttingDown) return;
  // A rebuy debit still in flight may be about to fund the seat — let it land.
  if (live.rebuyChains.has(userId)) {
    await live.rebuyChains.get(userId);
  }
  const seat = live.table.getSeatOf(userId);
  if (!seat || seat.stack > 0 || isDealtIntoRunningHand(live, userId)) return;
  const seatIndex = seat.index;
  if (await standUpAndCashOut(live, userId)) {
    emitSeatUpdate(io, tableId, seatIndex, null, 'STOOD_UP');
    console.log(`[table] bust grace expired: cleared seat ${seatIndex} (${userId}) on ${tableId}`);
    broadcastTable(io, tableId, live, live.table.handInProgress);
  }
}

function isPokerActionName(value: unknown): value is PokerActionName {
  return value === 'FOLD' || value === 'CHECK' || value === 'CALL' || value === 'RAISE';
}

function toActionType(name: PokerActionName): PlayerActionType {
  switch (name) {
    case 'FOLD':
      return PlayerActionType.FOLD;
    case 'CHECK':
      return PlayerActionType.CHECK;
    case 'CALL':
      return PlayerActionType.CALL;
    case 'RAISE':
      return PlayerActionType.RAISE;
    default:
      throw new Error(`unknown action: ${String(name)}`);
  }
}

/** Full table state with public nicknames + avatars stamped on (internal — never emitted raw). */
function snapshot(live: LiveTable): PokerTableState {
  const state = live.table.getState();
  for (const seat of state.seats) {
    if (!seat.userId) continue;
    seat.nickname = nicknameByUserId.get(seat.userId);
    const avatar = avatarByUserId.get(seat.userId);
    seat.avatarUri = avatar?.avatarUri ?? null;
    seat.avatarDefaultId = avatar?.avatarDefaultId ?? null;
    // Private to the seat's own player — `redactStateFor` strips it for others.
    seat.autoRebuy = live.autoRebuy.has(seat.userId);
    seat.bustGraceUntil = live.bustGrace.get(seat.userId)?.until;
    const dropped = live.disconnected.get(seat.userId);
    seat.disconnected = dropped ? true : undefined;
    seat.disconnectGraceUntil = dropped?.until ?? undefined;
  }
  return state;
}

/* -------------------------------------------------------------------------- */
/*  Broadcast + turn loop                                                     */
/* -------------------------------------------------------------------------- */

/** Send `viewer` their own redacted view of the current state. */
function emitStateTo(
  socket: TableSocket,
  state: PokerTableState,
  reveal: boolean,
): void {
  socket.emit(
    'server:tableStateUpdate',
    redactStateFor(state, socket.data.userId ?? null, reveal),
  );
}

/**
 * Broadcast the current table state to every socket in the room — each gets a
 * per-viewer redacted copy. On a hand ending, also emits `server:handResult`,
 * persists rake, and schedules the next deal. Always re-syncs the action clock.
 */
function broadcastTable(
  io: IO,
  tableId: string,
  live: LiveTable,
  handWasInProgress: boolean,
): void {
  syncLobby(io, tableId, live);
  const state = snapshot(live);

  // Settled exactly once per hand. Several callers capture "a hand was in
  // progress" before an await (a buy-in / cash-out committing) and broadcast
  // afterwards; if the hand ended meanwhile it has already been settled by
  // whoever ended it — a second `server:handResult`, rake row or next-hand
  // timer for the same hand must never happen.
  const handJustEnded =
    handWasInProgress &&
    !live.table.handInProgress &&
    live.table.phase === HandPhase.SHOWDOWN &&
    live.settledHandNumber !== live.table.handNumber;
  if (handJustEnded) live.settledHandNumber = live.table.handNumber;
  // Live hands are face up while the hand is parked (all-in runout / final
  // board before the award) and at a contested showdown.
  const reveal =
    live.table.awaitingAdvance ||
    (handJustEnded && live.table.lastHandResult?.uncontested === false);
  const publicResult = handJustEnded
    ? buildPublicHandResult(tableId, live, state)
    : null;

  const room = io.sockets.adapter.rooms.get(tableId);
  if (room) {
    for (const socketId of room) {
      const s = io.sockets.sockets.get(socketId) as TableSocket | undefined;
      if (!s) continue;
      emitStateTo(s, state, reveal);
      if (handJustEnded) {
        s.emit('server:handResult', {
          ...publicResult!,
          state: redactStateFor(state, s.data.userId ?? null, reveal),
        });
      }
    }
  }

  if (handJustEnded) {
    logHandSettlement(live);
    // Journal the settled stacks + record the rake — queued before any rebuy
    // below, so the journal sees this hand's result first.
    persistHandEnd(live);
    // Snapshot the hand before anything else can touch the seats (queued
    // rebuys / auto-rebuys below, busted seats after the hold).
    recordHandHistory(live);
    processPendingLeaves(io, tableId, live);
    processEndOfHandRebuys(io, tableId, live);
    if (!shuttingDown) scheduleNextHand(io, tableId);
  }

  // Restarting: no clocks, no runout — every stack is being cashed out.
  if (shuttingDown) return;
  syncActionClock(io, tableId, live);
  scheduleRunoutStep(io, tableId, live);
}

/**
 * If the engine parked the hand (`awaitingAdvance`), continue it after the
 * right beat: `SHOWDOWN_REVEAL_MS` on the final board (→ award), else
 * `RUNOUT_STREET_MS` (→ next runout street). One pending step per table;
 * re-broadcasts during the pause (joins, resyncs) don't reset it.
 */
function scheduleRunoutStep(io: IO, tableId: string, live: LiveTable): void {
  const t = live.table;
  if (!t.handInProgress || !t.awaitingAdvance || runoutTimers.has(tableId)) return;
  const delay = paced(t.phase === HandPhase.RIVER ? SHOWDOWN_REVEAL_MS : RUNOUT_STREET_MS);
  const timer = setTimeout(() => {
    runoutTimers.delete(tableId);
    const current = liveTables.get(tableId);
    if (!current || !current.table.awaitingAdvance) return;
    if (shuttingDown) return;
    try {
      current.table.continueRunout();
      broadcastTable(io, tableId, current, true);
    } catch (err) {
      console.error('[table] runout step failed', err);
    }
  }, delay);
  timer.unref?.();
  runoutTimers.set(tableId, timer);
}

/**
 * The player-facing hand result: per (pot, winner) gross "+X", final stack and
 * the exact cards used. Rake never appears here — it is silent at the table
 * (see `logHandSettlement` / `persistRake` for where it is recorded).
 */
function buildPublicHandResult(
  tableId: string,
  live: LiveTable,
  state: PokerTableState,
): Omit<HandResultPayload, 'state'> {
  const t = live.table;
  const settlement = t.lastSettlement;

  const winners: ShowdownWinnerPayload[] = [];
  let showdown: PublicShowdown | null = null;
  if (settlement) {
    const payoutBySeat = new Map(settlement.payouts.map((p) => [p.seatIndex, p]));
    for (const award of settlement.awards) {
      for (const share of award.perWinner) {
        const seat = t.seats[share.seatIndex];
        const evaluation = award.showdown.find(
          (e) => e.seatIndex === share.seatIndex,
        )?.evaluation;
        const used =
          evaluation && seat ? splitUsedCards(evaluation, seat.holeCards) : null;
        winners.push({
          potIndex: award.potIndex,
          seatIndex: share.seatIndex,
          userId: seat?.userId ?? null,
          amount: share.gross,
          totalAmount: payoutBySeat.get(share.seatIndex)?.gross ?? share.gross,
          finalStack: payoutBySeat.get(share.seatIndex)?.finalStack ?? 0,
          hand:
            evaluation && used
              ? {
                  rankName: evaluation.rankName,
                  usedHoleCards: used.holeCards,
                  usedBoardCards: used.boardCards,
                }
              : null,
        });
      }
    }
    if (t.lastShowdown) {
      showdown = {
        awards: settlement.awards.map((a) => ({
          potIndex: a.potIndex,
          amount: a.amount,
          eligibleSeatIndexes: a.eligibleSeatIndexes,
          winnerSeatIndexes: a.winnerSeatIndexes,
          perWinner: a.perWinner.map((w) => ({
            seatIndex: w.seatIndex,
            amount: w.gross,
          })),
          showdown: a.showdown,
        })),
        uncalledReturned: settlement.uncalledReturned,
      };
    }
  }

  return {
    tableId,
    handNumber: t.handNumber,
    moneyUnit: 'CENTS',
    result: t.lastHandResult
      ? {
          ...t.lastHandResult,
          winnerSeatIndexes: [...t.lastHandResult.winnerSeatIndexes],
          // Gross, so the public total can't be used to back out the rake.
          potAwarded: settlement?.potTotal ?? t.lastHandResult.potAwarded,
        }
      : null,
    winners,
    showdown,
    pots: state.pots,
    totalPot: state.totalPot,
  };
}

/** Admin-facing hand record in the server log — full money, rake included. */
function logHandSettlement(live: LiveTable): void {
  const s: AwardResult | null = live.table.lastSettlement;
  if (!s) return;
  const pays = s.payouts
    .map(
      (p) =>
        `seat${p.seatIndex} +${formatCents(p.gross)} (rake ${formatCents(p.rake)}, ` +
        `net ${formatCents(p.net)}, stack ${formatCents(p.finalStack)})`,
    )
    .join('; ');
  console.log(
    `[hand] ${live.table.tableId} #${live.table.handNumber} pot ${formatCents(s.potTotal)} ` +
      `rake ${formatCents(s.rake)} paid ${formatCents(s.totalAwarded)}` +
      (s.uncalledReturned
        ? ` returned ${formatCents(s.uncalledReturned.amount)} to seat${s.uncalledReturned.seatIndex}`
        : '') +
      ` — ${pays}`,
  );
}

/** Tries of the combined end-of-hand write before falling back to the journal alone. */
const HAND_END_ATTEMPTS = 3;

/**
 * Everything the database must learn when a hand ends, snapshotted
 * synchronously (the seats are exactly as the hand left them) and written in
 * the background, in table order (`withTableLock`), in **one transaction**:
 *
 *   • the crash-safety journal: each dealt-in player's settled stack
 *     (`syncStakesAfterHand`) — from here on a crash refunds post-hand stacks;
 *   • the hand's rake on the Ledger (attributed to the pot winner, as before)
 *     and the agent commissions cascaded up that winner's referral tree.
 *
 * Retried with backoff. The rake row is stamped with the hand number and a
 * retry first checks whether it already landed, so an ambiguous commit can't
 * record the same hand's rake twice. If the combined write keeps failing the
 * journal is still synced on its own (players' chips come first) and the lost
 * rake is logged. Never throws / never an unhandled rejection.
 */
function persistHandEnd(live: LiveTable): void {
  const t = live.table;
  const tableId = t.tableId;
  const handNumber = t.handNumber;
  const log = t.handLog && t.handLog.handNumber === handNumber ? t.handLog : null;

  // --- journal snapshot ---
  const stakes: HandEndStakes = { stacks: [], departedUserIds: [] };
  /** Dealt in but no longer seated (stood up mid-hand). */
  const departed: string[] = [];
  const dealt = new Set<string>([
    ...(log?.players ?? []).map((p) => p.userId),
    ...live.departedThisHand.keys(),
  ]);
  for (const userId of dealt) {
    if (isMockUserId(userId)) continue;
    const seat = t.getSeatOf(userId);
    if (seat) stakes.stacks.push({ userId, stackCents: seat.stack });
    else departed.push(userId);
  }
  live.departedThisHand.clear();

  // --- rake snapshot (read the winner now — seats may change once we yield) ---
  const rakeCents = t.lastRake;
  const winners = t.lastHandResult?.winnerSeatIndexes ?? [];
  const rawWinnerId = winners.length > 0 ? t.seats[winners[0]!]?.userId ?? null : null;
  const handStartedAt = log?.startedAt ?? new Date(Date.now() - 60 * 60_000);

  const work = withTableLock(live, async () => {
    // Decided now, in queue order — a departed player's own cash-out was
    // queued before this and has either committed or failed by this point.
    for (const userId of departed) {
      const pending = pendingCashOuts.get(cashOutKey(tableId, userId));
      if (pending?.failed) {
        // Their cash-out hasn't committed: the pot (their dead money included)
        // is now awarded, so all they are still owed is the stack they left with.
        pending.inPotCents = 0;
        stakes.stacks.push({ userId, stackCents: pending.amountCents });
      } else {
        stakes.departedUserIds.push(userId);
      }
    }
    let lastErr: unknown;
    if (rakeCents > 0) {
      for (let attempt = 1; attempt <= HAND_END_ATTEMPTS; attempt++) {
        try {
          const outcome = await prisma.$transaction(async (tx) => {
            await syncStakesAfterHand(tx, tableId, stakes);
            return writeHandRake(tx, live.clubId, tableId, handNumber, handStartedAt, rakeCents, rawWinnerId);
          });
          console.log(`[table] ledger rake ${formatCents(rakeCents)} on ${tableId} hand #${handNumber}${outcome}`);
          return;
        } catch (err) {
          lastErr = err;
          if (attempt < HAND_END_ATTEMPTS) await new Promise((r) => setTimeout(r, 200 * attempt));
        }
      }
      console.error(
        `[table] failed to record rake ${formatCents(rakeCents)} / commissions on ${tableId} hand #${handNumber}`,
        lastErr,
      );
    }
    // No rake, or the rake write is failing: the journal alone.
    for (let attempt = 1; attempt <= HAND_END_ATTEMPTS; attempt++) {
      try {
        await prisma.$transaction((tx) => syncStakesAfterHand(tx, tableId, stakes));
        return;
      } catch (err) {
        lastErr = err;
        if (attempt < HAND_END_ATTEMPTS) await new Promise((r) => setTimeout(r, 200 * attempt));
      }
    }
    console.error(
      `[journal] could not sync stacks of ${tableId} after hand #${handNumber} — a crash before the ` +
        `next hand ends would refund pre-hand stacks`,
      lastErr,
    );
  }).catch((err) => {
    console.error(`[table] end-of-hand persistence for ${tableId} hand #${handNumber} failed`, err);
  });
  trackBackground(work);
}

/**
 * Inside the end-of-hand transaction: the Ledger rake row + agent commissions.
 * Returns a log suffix. Skips (idempotent) if this hand's rake row exists.
 */
async function writeHandRake(
  tx: Parameters<typeof distributeRakeCommissions>[0],
  clubId: string,
  tableId: string,
  handNumber: number,
  handStartedAt: Date,
  rakeCents: number,
  rawWinnerId: string | null,
): Promise<string> {
  const already = await tx.ledger.findFirst({
    where: { tableId, handNumber, timestamp: { gte: handStartedAt } },
    select: { id: true },
  });
  if (already) return ' (already recorded)';

  // God Mode mocks are not real User rows — Ledger FK would fail and the whole
  // hand's rake would vanish from Club Data. Attribute the house take to the
  // club OWNER instead (also if the winner's seat is somehow already gone);
  // skip the agent-commission waterfall (no real winner).
  let ledgerUserId = rawWinnerId;
  let runCommissions = rawWinnerId !== null;
  if (rawWinnerId === null || isMockUserId(rawWinnerId)) {
    const owner = await tx.clubMember.findFirst({
      where: { clubId, role: 'OWNER' },
      select: { userId: true },
    });
    if (!owner) {
      throw new Error(`no real winner and club ${clubId} has no OWNER to attribute rake to`);
    }
    ledgerUserId = owner.userId;
    runCommissions = false;
  }

  // Exact, to the cent: the Ledger row and the commissions are in cents.
  await recordPlayerSession(ledgerUserId!, clubId, 0n, BigInt(rakeCents), tableId, tx, handNumber);
  if (!runCommissions) return '';
  const commissions = await distributeRakeCommissions(tx, clubId, rawWinnerId!, rakeCents);
  return commissions.payouts.length > 0
    ? ` — commissions: ${commissions.payouts.map((p) => `${p.userId}=${formatCents(p.commission)}`).join(', ')}`
    : '';
}

/**
 * Build this hand's history record synchronously (the seats are exactly as
 * the hand left them) and persist it in the background. Fail-soft: a logging
 * failure is logged and never affects play.
 */
/** The finished hand's history record, or null if there is none / it fails. */
function buildRecord(live: LiveTable): HandRecord | null {
  const t = live.table;
  const log = t.handLog;
  if (!log || log.handNumber !== t.handNumber) return null;
  try {
    return buildHandRecord(log, t, {
      tableId: t.tableId,
      clubId: live.clubId,
      gameType: live.gameType,
      tableName: live.tableName,
      nicknameOf: (userId) => live.handNicknames.get(userId) ?? nicknameByUserId.get(userId),
      isMock: isMockUserId,
    });
  } catch (err) {
    console.error(`[hands] could not build hand #${log.handNumber} on ${t.tableId}`, err);
    return null;
  }
}

function recordHandHistory(live: LiveTable): void {
  const t = live.table;
  const early = live.endedHandRecord;
  live.endedHandRecord = null;
  const record = early && early.handNumber === t.handNumber ? early : buildRecord(live);
  if (!record) return;
  trackBackground(
    persistHand(record).catch((err) => {
      console.error(`[hands] could not persist hand #${record.handNumber} on ${t.tableId}`, err);
    }),
  );
}

/* -------------------------------------------------------------------------- */
/*  Rebuy / top-up (Sprint 24)                                                */
/* -------------------------------------------------------------------------- */

export interface RebuyResult {
  stackCents: number;
  balanceCents: number;
}

/** Dealt into the hand that's running (incl. folded) — a rebuy must wait for it to end. */
function isDealtIntoRunningHand(live: LiveTable, userId: string): boolean {
  const seat = live.table.getSeatOf(userId);
  return (
    live.table.handInProgress &&
    !!seat &&
    (seat.status === SeatStatus.ACTIVE ||
      seat.status === SeatStatus.ALL_IN ||
      seat.status === SeatStatus.FOLDED)
  );
}

/** Run `fn` after every earlier rebuy of `userId` at this table has settled. */
function serializeRebuy<T>(live: LiveTable, userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = live.rebuyChains.get(userId) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  live.rebuyChains.set(userId, tail);
  void tail.then(() => {
    if (live.rebuyChains.get(userId) === tail) live.rebuyChains.delete(userId);
  });
  return run;
}

/**
 * Debit `amountCents` from the club balance and add it to `userId`'s stack,
 * atomically (`debitRebuy`). The cap and the seat are re-checked inside the
 * transaction, right before the credit. Call through `serializeRebuy`.
 *
 * @throws {TableActionError} NOT_SEATED / ABOVE_TABLE_MAX / HAND_IN_PROGRESS /
 *                            INSUFFICIENT_FUNDS / NOT_CLUB_MEMBER / TABLE_CLOSED.
 */
async function applyRebuy(
  live: LiveTable,
  userId: string,
  amountCents: number,
  memo: string,
): Promise<RebuyResult> {
  const tableId = live.table.tableId;
  // Held for the whole rebuy: no hand is dealt between the check inside the
  // transaction and the in-memory credit after it commits.
  live.rebuysInFlight += 1;
  try {
    let seatIndex = -1;
    const balanceCents = await withTableLock(live, () =>
      debitRebuy(
        userId,
        live.clubId,
        amountCents,
        memo,
        () => {
          // Last pre-commit check. Nothing is mutated here — it returns the
          // stack the seat will have, for the crash-safety journal.
          if (shuttingDown || live.closing || liveTables.get(tableId) !== live) {
            throw new TableActionError('TABLE_CLOSED', 'this table is closing');
          }
          const seat = live.table.getSeatOf(userId);
          if (!seat) throw new TableActionError('NOT_SEATED', 'you are not seated at this table');
          if (isDealtIntoRunningHand(live, userId)) {
            throw new TableActionError('HAND_IN_PROGRESS', 'a hand is in progress');
          }
          if (!fitsUnderTableMax(seat.stack, amountCents, live.buyInMax)) {
            throw new TableActionError(
              'ABOVE_TABLE_MAX',
              `your stack can't exceed the table max buy-in of ${formatCents(live.buyInMax)}`,
            );
          }
          seatIndex = seat.index;
          return seat.stack + amountCents;
        },
        { tableId },
      ),
    );
    // Committed — only now do the chips appear on the stack.
    const seat = live.table.seats[seatIndex];
    if (!seat || seat.userId !== userId || liveTables.get(tableId) !== live) {
      // The seat went away while the debit was committing (table closed).
      // Its cash-out paid the old stack, so hand the rebuy itself back.
      await reverseRebuy(live, userId, amountCents);
      throw new TableActionError('NOT_SEATED', 'you are no longer seated at this table');
    }
    seat.stack += amountCents;
    if (seat.stack > 0 && live.bustGrace.has(userId)) {
      // Funded again within the grace: cancel the expiry and deal them back in.
      clearBustGrace(live, userId);
      live.table.setSittingOut(userId, false);
    }
    return { stackCents: seat.stack, balanceCents };
  } finally {
    live.rebuysInFlight -= 1;
    // A hand start may have been held back for this rebuy.
    if (live.rebuysInFlight === 0 && liveTables.get(tableId) === live && tryStartHand(live.table)) {
      broadcastTable(getIoOrThrow(), tableId, live, false);
    }
  }
}

/** Return a committed rebuy whose seat vanished before it could be credited. */
async function reverseRebuy(live: LiveTable, userId: string, amountCents: number): Promise<void> {
  const tableId = live.table.tableId;
  for (let attempt = 1; attempt <= CASH_OUT_ATTEMPTS; attempt++) {
    try {
      await creditCashOut(userId, live.clubId, amountCents, `table_rebuy_reversal:${tableId}`);
      return;
    } catch (err) {
      if (attempt === CASH_OUT_ATTEMPTS) {
        console.error(
          `[wallet] REBUY REVERSAL FAILED — needs a manual ADJUSTMENT: user=${userId} ` +
            `club=${live.clubId} table=${tableId} amountCents=${amountCents}`,
          err,
        );
      } else {
        await new Promise((r) => setTimeout(r, 150 * attempt));
      }
    }
  }
}

/**
 * A player's rebuy / top-up request (socket `table:rebuy` or REST). Between
 * hands (or sitting out a running one) it's applied at once; dealt into a
 * running hand it's queued and applied when that hand ends.
 */
async function requestRebuy(
  live: LiveTable,
  userId: string,
  rawAmount: unknown,
): Promise<RebuyResult | { queued: true }> {
  const amountCents = parseRebuyCents(rawAmount);
  if (shuttingDown) {
    throw new TableActionError('TABLE_CLOSED', 'the server is restarting — try again in a minute');
  }
  const seat = live.table.getSeatOf(userId);
  if (!seat) throw new TableActionError('NOT_SEATED', 'you are not seated at this table');
  if (isMockUserId(userId)) throw new TableActionError('BAD_REQUEST', 'bots cannot rebuy');
  if (!fitsUnderTableMax(seat.stack, amountCents, live.buyInMax)) {
    throw new TableActionError(
      'ABOVE_TABLE_MAX',
      `your stack can't exceed the table max buy-in of ${formatCents(live.buyInMax)}`,
    );
  }
  if (isDealtIntoRunningHand(live, userId)) {
    const balance = await balanceCents(live, userId);
    if (balance === null) throw new TableActionError('NOT_CLUB_MEMBER', 'you are not a member of this club');
    if (balance < amountCents) {
      throw new TableActionError(
        'INSUFFICIENT_FUNDS',
        `not enough chips: you have ${formatCents(balance)}, this rebuy needs ${formatCents(amountCents)}`,
      );
    }
    // Re-check after the await: the hand may have ended meanwhile.
    if (isDealtIntoRunningHand(live, userId)) {
      live.queuedRebuys.set(userId, amountCents); // latest request wins
      return { queued: true };
    }
  }
  const result = await serializeRebuy(live, userId, () =>
    applyRebuy(live, userId, amountCents, `table_rebuy:${live.table.tableId}`),
  );
  broadcastTable(getIoOrThrow(), live.table.tableId, live, live.table.handInProgress);
  return result;
}

function parseRebuyCents(raw: unknown): number {
  const n = parseCents(raw);
  if (n === null || n <= 0) {
    throw new TableActionError('BAD_AMOUNT', 'amountCents must be a positive whole number of cents');
  }
  return n;
}

function emitToUser(
  io: IO,
  tableId: string,
  userId: string,
  payload: RebuyFailedPayload,
): void {
  const room = io.sockets.adapter.rooms.get(tableId);
  if (!room) return;
  for (const id of room) {
    const s = io.sockets.sockets.get(id);
    if (s?.data.userId === userId) s.emit('table:rebuyFailed', payload);
  }
}

/**
 * Hand just ended: apply queued rebuys (clamped to the table max), then
 * auto-rebuys for seats below the min buy-in. Fail-soft — each failure only
 * emits `table:rebuyFailed` to that player. The next deal (and busted-seat
 * clearing) waits for this (`live.endOfHandWork`).
 */
function processEndOfHandRebuys(io: IO, tableId: string, live: LiveTable): void {
  const seated = live.table.seats
    .filter((s) => s.userId !== null && !isMockUserId(s.userId))
    .map((s) => s.userId!);
  const jobs: Promise<void>[] = [];
  let applied = false;
  for (const userId of seated) {
    const queued = live.queuedRebuys.get(userId);
    live.queuedRebuys.delete(userId);
    const target = live.autoRebuy.get(userId);
    if (queued === undefined && target === undefined) continue;
    jobs.push(
      serializeRebuy(live, userId, async () => {
        const fail = (kind: 'QUEUED' | 'AUTO', err: unknown): void => {
          const e = toTableActionError(err);
          if (!(err instanceof TableActionError)) {
            console.error(`[table] ${kind} rebuy for ${userId} on ${tableId} failed`, err);
          }
          emitToUser(io, tableId, userId, { tableId, reason: e.code, message: e.message, kind });
        };
        if (queued !== undefined) {
          const seat = live.table.getSeatOf(userId);
          const amount = seat ? clampQueuedRebuy(seat.stack, queued, live.buyInMax) : 0;
          if (!seat) {
            // Stood up meanwhile — nothing to do.
          } else if (amount <= 0) {
            fail('QUEUED', new TableActionError('ABOVE_TABLE_MAX', 'your stack is already at the table max buy-in'));
          } else {
            try {
              await applyRebuy(live, userId, amount, `table_rebuy:${tableId}`);
              applied = true;
            } catch (err) {
              fail('QUEUED', err);
            }
          }
        }
        const seat = live.table.getSeatOf(userId);
        const autoTarget = live.autoRebuy.get(userId);
        if (seat && autoTarget !== undefined) {
          const amount = autoRebuyAmountCents(seat.stack, autoTarget, live.buyInMin, live.buyInMax);
          if (amount > 0) {
            try {
              await applyRebuy(live, userId, amount, `table_auto_rebuy:${tableId}`);
              applied = true;
            } catch (err) {
              fail('AUTO', err);
            }
          }
        }
      }),
    );
  }
  if (jobs.length === 0) return;
  const work = Promise.all(jobs).then(() => {
    if (applied && liveTables.get(tableId) === live) broadcastTable(io, tableId, live, false);
  });
  live.endOfHandWork = work;
  void work.finally(() => {
    if (live.endOfHandWork === work) live.endOfHandWork = null;
  });
}

/**
 * REST rebuy (`POST /api/tables/:tableId/rebuy`) — same rules as `table:rebuy`.
 *
 * @throws {TableActionError} with the exact reason.
 */
export async function rebuyViaRest(
  tableId: string,
  userId: string,
  amountCents: unknown,
): Promise<RebuyResult | { queued: true }> {
  const live = liveTables.get(tableId);
  if (!live || !live.table.getSeatOf(userId)) {
    throw new TableActionError('NOT_SEATED', 'you are not seated at this table');
  }
  return requestRebuy(live, userId, amountCents);
}

function scheduleNextHand(io: IO, tableId: string): void {
  const pending = nextHandTimers.get(tableId);
  if (pending) clearTimeout(pending);

  const timer = setTimeout(() => {
    void (async () => {
      nextHandTimers.delete(tableId);
      const live = liveTables.get(tableId);
      if (!live || shuttingDown) return;
      // Let queued / auto rebuys land first, so a rebought 0-stack isn't cleared.
      if (live.endOfHandWork) await live.endOfHandWork.catch(() => undefined);
      // Bustouts first — otherwise a 0-stack SITTING_OUT seat leaves the
      // winner parked on a frozen "between hands" screen with no next deal.
      await clearBustedSeats(io, tableId, live);
      if (live.closing) {
        await shutdownLiveTable(io, tableId, live);
        return;
      }
      if (tryStartHand(live.table)) {
        broadcastTable(io, tableId, live, false);
      } else {
        broadcastTable(io, tableId, live, false);
        syncActionClock(io, tableId, live);
      }
    })().catch((err) => {
      console.error(`[table] next-hand step on ${tableId} failed`, err);
    });
  }, paced(POST_AWARD_HOLD_MS));
  timer.unref?.();

  nextHandTimers.set(tableId, timer);
}

/**
 * Ensure the action clock matches "whose turn is it". Arms a fresh timer +
 * emits `server:actionPrompt` when a new seat is to act; clears it when no one
 * is.
 */
function syncActionClock(io: IO, tableId: string, live: LiveTable): void {
  const t = live.table;
  if (!t.handInProgress || t.currentTurn < 0) {
    clearActionClock(tableId);
    clearMockMoveTimer(tableId);
    return;
  }
  const seat = t.seats[t.currentTurn];
  if (!seat?.userId) {
    clearActionClock(tableId);
    clearMockMoveTimer(tableId);
    return;
  }

  const existing = getActionClock(tableId);
  if (
    existing &&
    existing.seatIndex === t.currentTurn &&
    existing.userId === seat.userId &&
    // Same seat is not enough: a player who closes one street and opens the
    // next (heads-up BB) gets a fresh turn — new clock, new actionPrompt.
    existing.turnSeq === t.turnSeq
  ) {
    // Already ticking for this exact turn — but if it's a mock seat and its
    // think-timer isn't pending (e.g. a prior `performMockMove` failed and
    // fell through without rescheduling), it would otherwise sit hung on the
    // real human action clock. Re-arm the AI loop rather than let it wait.
    if (isMockUserId(seat.userId) && !mockMoveTimers.has(tableId)) {
      scheduleMockMove(io, tableId, t.currentTurn, seat.userId);
    }
    return;
  }

  const clock = armActionClock(
    tableId,
    t.currentTurn,
    seat.userId,
    t.turnSeq,
    live.actionTimeSec * 1000,
    () => handleActionTimeout(io, tableId),
  );

  io.to(tableId).emit('server:actionPrompt', {
    tableId,
    seatIndex: t.currentTurn,
    userId: seat.userId,
    deadline: clock.deadline,
    toCall: t.amountToCall(seat.userId),
    turnSeq: t.turnSeq,
    totalMs: live.actionTimeSec * 1000,
  });

  // A brand-new turn just started — if it belongs to a God Mode mock player,
  // plug it into the autonomous AI loop instead of waiting on a human.
  clearMockMoveTimer(tableId);
  if (isMockUserId(seat.userId)) {
    scheduleMockMove(io, tableId, t.currentTurn, seat.userId);
  }
}

/**
 * Tell one socket whose turn it is and when the running clock expires.
 * `server:actionPrompt` is otherwise only sent when a turn starts, so a
 * client that (re)joins or resyncs mid-turn would not know the deadline.
 * Same deadline as everyone else — the clock itself is never touched.
 */
function emitCurrentPromptTo(socket: TableSocket, tableId: string, live: LiveTable): void {
  const clock = getActionClock(tableId);
  const t = live.table;
  if (!clock || !t.handInProgress || t.currentTurn !== clock.seatIndex) return;
  socket.emit('server:actionPrompt', {
    tableId,
    seatIndex: clock.seatIndex,
    userId: clock.userId,
    deadline: clock.deadline,
    toCall: t.amountToCall(clock.userId),
    turnSeq: t.turnSeq,
    totalMs: live.actionTimeSec * 1000,
  });
}

/** Cancel any pending "mock player is thinking" timer for `tableId`. */
function clearMockMoveTimer(tableId: string): void {
  const pending = mockMoveTimers.get(tableId);
  if (pending) {
    clearTimeout(pending);
    mockMoveTimers.delete(tableId);
  }
}

/**
 * Queue a mock player's move after a randomized "thinking" delay
 * (`MOCK_THINK_MIN_MS`–`MOCK_THINK_MAX_MS`), well inside the real action
 * clock. Fully autonomous: no client ever sends this action.
 */
function scheduleMockMove(
  io: IO,
  tableId: string,
  seatIndex: number,
  userId: string,
): void {
  const delay = MOCK_THINK_MIN_MS + Math.random() * (MOCK_THINK_MAX_MS - MOCK_THINK_MIN_MS);
  const timer = setTimeout(() => {
    mockMoveTimers.delete(tableId);
    try {
      performMockMove(io, tableId, seatIndex, userId);
    } catch (err) {
      console.error(`[table] mock move on ${tableId} failed`, err);
    }
  }, delay);
  timer.unref?.();
  mockMoveTimers.set(tableId, timer);
}

/** Compute and apply a mock player's decision, then broadcast the result. */
function performMockMove(
  io: IO,
  tableId: string,
  seatIndex: number,
  userId: string,
): void {
  const live = liveTables.get(tableId);
  if (!live || shuttingDown) return;
  const t = live.table;
  // Defensive: the turn may have already moved on (e.g. a real timeout beat
  // us to it) — never act out of turn.
  if (!t.handInProgress || t.currentTurn !== seatIndex) return;
  const seat = t.seats[seatIndex];
  if (!seat?.userId || seat.userId !== userId) return;

  let style = mockStyleByUserId.get(userId);
  if (!style) {
    style = randomMockPlayerStyle();
    mockStyleByUserId.set(userId, style);
  }

  // Both the decision (`decideMockAction`) and applying it (`playerAction`)
  // run inside this `setTimeout` callback with nothing above it to catch a
  // throw — an uncaught exception here would escape as a process-level crash
  // and take down every socket on the server, not just this table. On
  // failure, don't leave the seat hanging on the real human action clock
  // (that would make the bot look stalled for the full `actionTimeSec`) —
  // apply the same safe fallback the real timeout would (CHECK if legal,
  // else FOLD) immediately, so the mock still acts within the think-delay.
  const wasInProgress = t.handInProgress;
  try {
    const decision = decideMockAction(t, userId, style);
    t.playerAction(userId, decision.action, decision.amount ?? 0);
  } catch (err) {
    console.error('[table] mock player action failed; applied fallback', err);
    // Prefer CALL over FOLD on failure — a thrown RAISE sizing bug used to
    // cascade into an all-mock fold orbit that looked "broken".
    const fallback =
      t.amountToCall(userId) === 0
        ? PlayerActionType.CHECK
        : PlayerActionType.CALL;
    try {
      t.playerAction(userId, fallback);
    } catch (fallbackErr) {
      console.error('[table] mock player fallback action also failed', fallbackErr);
      return;
    }
  }
  broadcastTable(io, tableId, live, wasInProgress);
}

/** The action clock ran out — auto-CHECK if legal, else auto-FOLD, then move on. */
function handleActionTimeout(io: IO, tableId: string): void {
  try {
    runActionTimeout(io, tableId);
  } catch (err) {
    console.error(`[table] action timeout on ${tableId} failed`, err);
  }
}

function runActionTimeout(io: IO, tableId: string): void {
  const live = liveTables.get(tableId);
  if (!live || shuttingDown) return;
  const t = live.table;
  if (!t.handInProgress || t.currentTurn < 0) return;

  const seat = t.seats[t.currentTurn];
  if (!seat?.userId) return;

  const seatIndex = t.currentTurn;
  const userId = seat.userId;
  const auto =
    t.amountToCall(userId) === 0
      ? PlayerActionType.CHECK
      : PlayerActionType.FOLD;

  try {
    t.playerAction(userId, auto);
  } catch (err) {
    console.error('[table] auto-action failed', err);
    clearActionClock(tableId);
    return;
  }

  io.to(tableId).emit('server:actionTimeout', {
    tableId,
    seatIndex,
    userId,
    autoAction: auto === PlayerActionType.CHECK ? 'CHECK' : 'FOLD',
  });

  broadcastTable(io, tableId, live, true);
}

function emitSeatUpdate(
  io: IO,
  tableId: string,
  seatIndex: number,
  userId: string | null,
  reason: SeatUpdateReason,
): void {
  io.to(tableId).emit('server:seatUpdate', {
    tableId,
    seatIndex,
    userId,
    reason,
  });
  const live = liveTables.get(tableId);
  if (live) syncLobby(io, tableId, live);
}

/* -------------------------------------------------------------------------- */
/*  Hardening                                                                 */
/* -------------------------------------------------------------------------- */

/** Reject + disconnect if the socket's JWT has expired since the handshake. */
function assertTokenFresh(socket: TableSocket): boolean {
  const exp = socket.data.tokenExpMs;
  if (exp && Date.now() >= exp) {
    socket.emit('server:tableError', {
      message: 'session expired — reconnect with a fresh token',
    });
    socket.disconnect(true);
    return false;
  }
  return true;
}

async function assertNotBanned(
  clubId: string,
  userId: string,
): Promise<void> {
  const profile = await prisma.securityProfile.findUnique({
    where: { userId_clubId: { userId, clubId } },
    select: { isBanned: true },
  });
  if (profile?.isBanned) {
    throw new TableActionError('BANNED', 'you are banned from this club');
  }
}

/**
 * Load the live table and verify `userId` may be at it: an un-banned member
 * of its club. Refreshes the nickname + avatar stamped on their seat. Shared
 * by the socket handlers and the REST sit-down route.
 *
 * @throws {TableActionError} TABLE_NOT_FOUND / TABLE_CLOSED / NOT_CLUB_MEMBER / BANNED.
 */
async function admitToTable(
  tableId: string,
  userId: string,
  nickname: string,
): Promise<LiveTable> {
  const live = await getOrCreateLiveTable(tableId);
  const member = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId: live.clubId, userId } },
    select: {
      role: true,
      user: { select: { avatarUri: true, avatarDefaultId: true } },
    },
  });
  if (!member) {
    throw new TableActionError('NOT_CLUB_MEMBER', 'you are not a member of this club');
  }
  await assertNotBanned(live.clubId, userId);
  // Refresh every time — the DB row may have changed (a new upload / preset)
  // since this user last entered a table, and stand-up clears both caches.
  nicknameByUserId.set(userId, nickname);
  avatarByUserId.set(userId, {
    avatarUri: member.user.avatarUri,
    avatarDefaultId: member.user.avatarDefaultId,
  });
  return live;
}

/** After a successful claim: tell the room, maybe deal, re-broadcast. */
function announceSeat(
  io: IO,
  live: LiveTable,
  userId: string,
  result: SeatClaimResult,
  wasInProgress: boolean,
): void {
  emitSeatUpdate(io, result.tableId, result.seatIndex, userId, 'SAT_DOWN');
  tryStartHand(live.table);
  broadcastTable(io, result.tableId, live, wasInProgress);
}

/**
 * REST sit-down (`POST /api/clubs/:clubId/tables/:tableId/sit`): same checks
 * and the same atomic claim as `client:sitDown`, for clients that want an
 * HTTP status. `seatIndex` null ⇒ first free seat. The caller's socket should
 * already be in the room (`client:joinTable { buyIn: 0 }`) to get the feed.
 *
 * @throws {TableActionError} with the exact reason (see `TABLE_ERROR_HTTP_STATUS`).
 */
export async function sitDownViaRest(
  clubId: string,
  tableId: string,
  userId: string,
  nickname: string,
  seatIndex: number | null,
  buyInCents: number | null,
  clientIp: string | null = null,
): Promise<SeatClaimResult> {
  const live = await admitToTable(tableId, userId, nickname);
  if (live.clubId !== clubId) {
    throw new TableActionError('TABLE_NOT_FOUND', 'this table is not in this club');
  }
  const wasInProgress = live.table.handInProgress;
  let result: SeatClaimResult;
  if (seatIndex === null) {
    assertBuyInInRange(live, buyInCents);
    result = await autoSeat(live, userId, buyInCents, clientIp);
  } else {
    assertBuyInInRange(live, buyInCents);
    result = await claimSeat(live, userId, seatIndex, buyInCents, clientIp);
  }
  announceSeat(getIoOrThrow(), live, userId, result, wasInProgress);
  return result;
}

/* -------------------------------------------------------------------------- */
/*  Socket wiring                                                             */
/* -------------------------------------------------------------------------- */

export function registerTableHandlers(io: IO, socket: TableSocket): void {
  const { userId, nickname } = socket.data;
  /** The client's address (same trust-proxy rule as Express `req.ip`), for the IP restriction. */
  const clientIp = clientIpFrom(socket.handshake.address, socket.handshake.headers['x-forwarded-for']);
  nicknameByUserId.set(userId, nickname);

  const fail = (message: string, tableId?: string, code?: TableErrorCode): void => {
    socket.emit('server:tableError', { tableId, message, ...(code ? { code } : {}) });
  };

  /** Emit the refusal as `server:tableError` and, if given, through the ack. */
  const refuse = (
    err: unknown,
    tableId: string | undefined,
    ack: ((res: SeatAck) => void) | undefined,
    fallback: TableErrorCode = 'BAD_REQUEST',
  ): void => {
    const e = toTableActionError(err, fallback);
    if (!(err instanceof TableActionError)) {
      console.error(`[table] ${userId} seat request on ${tableId ?? '?'} failed`, err);
    }
    fail(e.message, tableId, e.code);
    if (ack) ack({ ok: false, tableId, error: { code: e.code, message: e.message } });
  };

  const asAck = (cb: unknown): ((res: SeatAck) => void) | undefined =>
    typeof cb === 'function' ? (cb as (res: SeatAck) => void) : undefined;

  /**
   * Every listener below is registered through this guard, never bare
   * `socket.on`: the payload always arrives as a plain object (`{}` when the
   * client sent nothing / null / a string…) and anything a handler throws or
   * rejects with is answered here as a refusal — a bad message can never
   * become an uncaught exception (which would shut the whole server down).
   */
  const on = makeSafeOn(socket, (event, err, ack) => {
    console.error(`[table] ${userId} sent a bad ${event}`, err);
    const error = { code: 'BAD_REQUEST' as const, message: 'request rejected' };
    fail(error.message, undefined, error.code);
    ack?.({ ok: false, error });
  });

  /** A usable table id from an untrusted payload, or `undefined`. */
  const tableIdOf = (payload: unknown): string | undefined => {
    const id = (payload as { tableId?: unknown } | null | undefined)?.tableId;
    return typeof id === 'string' && id !== '' && id.length <= 128 ? id : undefined;
  };
  const noTableId = (): void => fail('tableId is required', undefined, 'BAD_REQUEST');

  // Live lobby: subscribe this socket to every club the user belongs to, so
  // table lists stay current without an explicit subscribe. Fail-soft — the
  // client can still `client:watchClub`.
  void prisma.clubMember
    .findMany({
      where: { userId, club: { deletedAt: null } },
      select: { clubId: true },
    })
    .then((rows) => {
      if (!socket.connected) return;
      for (const r of rows) socket.join(clubLobbyRoom(r.clubId));
    })
    .catch((err) => {
      console.error(`[lobby] could not subscribe ${userId} to their clubs`, err);
    });

  on('client:watchClub', async (payload, rawAck) => {
    const ack =
      typeof rawAck === 'function' ? (rawAck as (res: WatchClubAck) => void) : undefined;
    const clubId = payload?.clubId;
    if (!assertTokenFresh(socket)) return;
    try {
      if (typeof clubId !== 'string' || !clubId) {
        throw new TableActionError('BAD_REQUEST', 'clubId is required');
      }
      const member = await prisma.clubMember.findFirst({
        where: { clubId, userId, club: { deletedAt: null } },
        select: { id: true },
      });
      if (!member) {
        throw new TableActionError('NOT_CLUB_MEMBER', 'you are not a member of this club');
      }
      socket.join(clubLobbyRoom(clubId));
      ack?.({ ok: true, clubId, tables: clubLobbySnapshot(clubId) });
    } catch (err) {
      const e = toTableActionError(err, 'BAD_REQUEST');
      if (!(err instanceof TableActionError)) {
        console.error(`[lobby] ${userId} watch of club ${String(clubId)} failed`, err);
      }
      ack?.({ ok: false, error: { code: e.code, message: e.message } });
    }
  });

  on('client:unwatchClub', (payload) => {
    const clubId = payload?.clubId;
    if (typeof clubId === 'string' && clubId) socket.leave(clubLobbyRoom(clubId));
  });

  on('client:joinTable', async (payload, rawAck) => {
    const ack = asAck(rawAck);
    const tableId = tableIdOf(payload);
    if (!assertTokenFresh(socket)) return;
    try {
      if (!tableId) throw new TableActionError('BAD_REQUEST', 'tableId is required');

      const live = await admitToTable(tableId, userId, nickname);
      socket.join(tableId);

      const wasInProgress = live.table.handInProgress;

      // Returning to a seat kept after leaving the room: sit back in.
      const kept = live.table.getSeatOf(userId);
      if (kept) {
        // Back within the reconnect grace: seat, stack and cards are intact.
        // Back after it (or after `client:leaveTable`): sit in again.
        welcomeBack(io, tableId, live, userId, kept.index);
        broadcastTable(io, tableId, live, wasInProgress);
        emitCurrentPromptTo(socket, tableId, live);
        ack?.({
          ok: true,
          tableId,
          seatIndex: kept.index,
          stack: kept.stack,
          balanceCents: null,
          chatHistory: tableChat.historyFor(tableId),
        });
        return;
      }

      // Omitted ⇒ legacy default buy-in. `buyIn: 0` (or "0") ⇒ spectate only.
      // Anything else non-numeric is a client error, not a silent spectate.
      let requestedBuyIn: number | undefined;
      if (payload.buyIn !== undefined) {
        const parsed = toInt(payload.buyIn);
        if (parsed === null) {
          throw new TableActionError('INVALID_BUY_IN', 'buyIn must be a whole number of cents');
        }
        requestedBuyIn = parsed;
      }
      if (requestedBuyIn === 0) {
        tryStartHand(live.table);
        broadcastTable(io, tableId, live, wasInProgress);
        emitCurrentPromptTo(socket, tableId, live);
        ack?.({
          ok: true,
          tableId,
          seatIndex: null,
          stack: null,
          balanceCents: null,
          chatHistory: tableChat.historyFor(tableId),
        });
        return;
      }
      let result: SeatClaimResult;
      try {
        result = await autoSeat(live, userId, requestedBuyIn, clientIp);
      } catch (err) {
        // Still in the room as a spectator — show them the table.
        broadcastTable(io, tableId, live, wasInProgress);
        return refuse(err, tableId, ack);
      }
      announceSeat(io, live, userId, result, wasInProgress);
      ack?.({
        ok: true,
        tableId,
        seatIndex: result.seatIndex,
        stack: result.stackCents,
        balanceCents: result.balanceCents,
        chatHistory: tableChat.historyFor(tableId),
      });
    } catch (err) {
      refuse(err, tableId, ack);
    }
  });

  on('client:sitDown', async (payload, rawAck) => {
    const ack = asAck(rawAck);
    const tableId = tableIdOf(payload);
    if (!assertTokenFresh(socket)) return;
    try {
      if (!tableId) throw new TableActionError('BAD_REQUEST', 'tableId is required');
      const live = await admitToTable(tableId, userId, nickname);

      const seatIdx = toInt(payload.seatIndex);
      if (seatIdx === null) {
        throw new TableActionError('INVALID_SEAT', `seatIndex must be 0..${live.table.maxSeats - 1}`);
      }
      const buyInAmount = toInt(payload.buyIn);
      assertBuyInInRange(live, buyInAmount);

      socket.join(tableId);
      const wasInProgress = live.table.handInProgress;

      // A reconnecting client that re-sends its sit-down is back at its seat
      // (the claim below still answers ALREADY_SEATED).
      const held = live.table.getSeatOf(userId);
      if (held && welcomeBack(io, tableId, live, userId, held.index)) {
        broadcastTable(io, tableId, live, wasInProgress);
      }

      const result = await claimSeat(live, userId, seatIdx, buyInAmount, clientIp);
      announceSeat(io, live, userId, result, wasInProgress);
      ack?.({
        ok: true,
        tableId,
        seatIndex: result.seatIndex,
        stack: result.stackCents,
        balanceCents: result.balanceCents,
        chatHistory: tableChat.historyFor(tableId),
      });
    } catch (err) {
      refuse(err, tableId, ack);
    }
  });

  on('client:standUp', async (payload) => {
    if (!assertTokenFresh(socket)) return;
    const tableId = tableIdOf(payload);
    if (!tableId) return noTableId();
    try {
      const live = liveTables.get(tableId);
      if (!live) return fail('table is not live', tableId, 'TABLE_NOT_FOUND');
      // Restarting: every seat is already being cashed out by the shutdown.
      if (shuttingDown) return fail('the server is restarting — your chips are being returned', tableId, 'TABLE_CLOSED');
      // Let a rebuy that is mid-commit land on the stack first.
      await live.rebuyChains.get(userId);
      if (liveTables.get(tableId) !== live) return;
      const seat = live.table.getSeatOf(userId);
      if (!seat) return fail('you are not seated at this table', tableId, 'NOT_SEATED');
      const seatIndex = seat.index;
      const wasInProgress = live.table.handInProgress;
      try {
        // false ⇒ all-in in a running hand: the leave is deferred to its end.
        if (!(await standUpAndCashOut(live, userId))) {
          broadcastTable(io, tableId, live, wasInProgress);
          return;
        }
      } catch {
        fail(
          'returning your stack to your balance is delayed — it will be credited automatically, nothing is lost',
          tableId,
        );
      }
      // The seat is vacated either way (synchronously, before the credit).
      emitSeatUpdate(io, tableId, seatIndex, userId, 'STOOD_UP');
      broadcastTable(io, tableId, live, wasInProgress);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'could not stand up', tableId);
    }
  });

  on('client:sitOut', (payload) => {
    if (!assertTokenFresh(socket)) return;
    const tableId = tableIdOf(payload);
    if (!tableId) return noTableId();
    try {
      const live = liveTables.get(tableId);
      if (!live) return fail('table is not live', tableId, 'TABLE_NOT_FOUND');
      const seat = live.table.getSeatOf(userId);
      if (!seat) return fail('you are not seated at this table', tableId, 'NOT_SEATED');
      const wasInProgress = live.table.handInProgress;
      live.table.setSittingOut(userId, true);
      emitSeatUpdate(io, tableId, seat.index, userId, 'SIT_OUT');
      broadcastTable(io, tableId, live, wasInProgress);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'could not sit out', tableId);
    }
  });

  on('client:sitIn', (payload) => {
    if (!assertTokenFresh(socket)) return;
    const tableId = tableIdOf(payload);
    if (!tableId) return noTableId();
    try {
      const live = liveTables.get(tableId);
      if (!live) return fail('table is not live', tableId, 'TABLE_NOT_FOUND');
      const seat = live.table.getSeatOf(userId);
      if (!seat) return fail('you are not seated at this table', tableId, 'NOT_SEATED');
      // Missed blinds (audit E1): 'POST' pays them at the next hand, 'WAIT'
      // waits for the big blind. Anything else leaves the choice as it was
      // (never chosen ⇒ wait — a player is not charged without asking).
      const choice = (payload as { missedBlinds?: unknown }).missedBlinds;
      if (choice !== undefined && choice !== 'POST' && choice !== 'WAIT') {
        return fail("missedBlinds must be 'POST' or 'WAIT'", tableId, 'BAD_REQUEST');
      }
      const wasInProgress = live.table.handInProgress;
      live.table.setSittingOut(userId, false);
      if (choice !== undefined) live.table.setMissedBlindChoice(userId, choice);
      emitSeatUpdate(io, tableId, seat.index, userId, 'SIT_IN');
      tryStartHand(live.table);
      broadcastTable(io, tableId, live, wasInProgress);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'could not sit in', tableId);
    }
  });

  on('client:resync', (payload) => {
    if (!assertTokenFresh(socket)) return;
    const tableId = tableIdOf(payload);
    if (!tableId) return noTableId();
    const live = liveTables.get(tableId);
    if (!live) return fail('table is not live', tableId);
    if (!socket.rooms.has(tableId)) {
      return fail('join the table before resyncing', tableId);
    }
    const t = live.table;
    const reveal =
      t.awaitingAdvance ||
      (!t.handInProgress &&
        t.phase === HandPhase.SHOWDOWN &&
        t.lastHandResult?.uncontested === false);
    socket.emit('server:tableStateUpdate', {
      ...redactStateFor(snapshot(live), userId, reveal),
      chatHistory: tableChat.historyFor(tableId),
    });
    emitCurrentPromptTo(socket, tableId, live);
  });

  /** Chat/emote refusals go only to the sender, through the ack. */
  const chatAck = (cb: unknown): ((res: TableChatAck) => void) =>
    typeof cb === 'function' ? (cb as (res: TableChatAck) => void) : () => {};
  const chatRefuse = (ack: (res: TableChatAck) => void, err: unknown): void => {
    if (err instanceof TableChatError) {
      ack({ ok: false, error: { code: err.code, message: err.message } });
      return;
    }
    console.error(`[table] ${userId} chat failed`, err);
    ack({ ok: false, error: { code: 'BAD_REQUEST', message: 'message rejected' } });
  };
  /** In the room = seated or spectating (joined via `client:joinTable`/`sitDown`). */
  const assertAtTable = (tableId: unknown): string => {
    if (typeof tableId !== 'string' || tableId === '') {
      throw new TableChatError('BAD_REQUEST', 'tableId is required');
    }
    if (!liveTables.has(tableId) || !socket.rooms.has(tableId)) {
      throw new TableChatError('NOT_AT_TABLE', 'join the table before chatting');
    }
    return tableId;
  };

  on('table:chat', (payload, rawAck) => {
    const ack = chatAck(rawAck);
    if (!assertTokenFresh(socket)) return;
    try {
      const tableId = assertAtTable(payload?.tableId);
      if (liveTables.get(tableId)?.restrictChat) {
        throw new TableChatError('CHAT_DISABLED', 'chat is turned off at this table');
      }
      const message = tableChat.post(tableId, userId, nickname, payload?.text);
      io.to(tableId).emit('table:chat', message);
      ack({ ok: true });
    } catch (err) {
      chatRefuse(ack, err);
    }
  });

  on('table:emote', (payload, rawAck) => {
    const ack = chatAck(rawAck);
    if (!assertTokenFresh(socket)) return;
    try {
      const tableId = assertAtTable(payload?.tableId);
      const { emote, ts } = tableChat.emote(userId, payload?.emote);
      const seat = liveTables.get(tableId)!.table.getSeatOf(userId);
      io.to(tableId).emit('table:emote', {
        tableId,
        userId,
        seatIndex: seat ? seat.index : null,
        emote,
        ts,
      });
      ack({ ok: true });
    } catch (err) {
      chatRefuse(ack, err);
    }
  });

  const rebuyRefuse = (
    err: unknown,
    tableId: unknown,
    ack: ((res: RebuyAck) => void) | ((res: AutoRebuyAck) => void) | undefined,
  ): void => {
    const e = toTableActionError(err);
    if (!(err instanceof TableActionError)) {
      console.error(`[table] ${userId} rebuy request failed`, err);
    }
    const tid = typeof tableId === 'string' ? tableId : undefined;
    if (ack) ack({ ok: false, error: { code: e.code, message: e.message } });
    else fail(e.message, tid, e.code);
  };

  on('table:rebuy', async (payload, rawAck) => {
    const ack = typeof rawAck === 'function' ? rawAck : undefined;
    if (!assertTokenFresh(socket)) return;
    try {
      const tableId = payload?.tableId;
      const live = typeof tableId === 'string' ? liveTables.get(tableId) : undefined;
      if (!live) throw new TableActionError('TABLE_NOT_FOUND', 'table is not live');
      const result = await requestRebuy(live, userId, payload?.amountCents);
      ack?.('queued' in result ? { ok: true, queued: true } : { ok: true, ...result });
    } catch (err) {
      rebuyRefuse(err, payload?.tableId, ack);
    }
  });

  on('table:autoRebuy', (payload, rawAck) => {
    const ack = typeof rawAck === 'function' ? rawAck : undefined;
    if (!assertTokenFresh(socket)) return;
    try {
      const tableId = payload?.tableId;
      const live = typeof tableId === 'string' ? liveTables.get(tableId) : undefined;
      if (!live) throw new TableActionError('TABLE_NOT_FOUND', 'table is not live');
      if (!live.table.getSeatOf(userId)) {
        throw new TableActionError('NOT_SEATED', 'you are not seated at this table');
      }
      if (typeof payload.enabled !== 'boolean') {
        throw new TableActionError('BAD_REQUEST', 'enabled must be a boolean');
      }
      if (payload.enabled) {
        let target = live.buyInMax;
        if (payload.targetCents !== undefined && payload.targetCents !== null) {
          target = parseRebuyCents(payload.targetCents);
          if (target > live.buyInMax) {
            throw new TableActionError(
              'ABOVE_TABLE_MAX',
              `target can't exceed the table max buy-in of ${formatCents(live.buyInMax)}`,
            );
          }
        }
        live.autoRebuy.set(userId, target);
      } else {
        live.autoRebuy.delete(userId);
      }
      ack?.({ ok: true });
      broadcastTable(io, tableId!, live, live.table.handInProgress);
    } catch (err) {
      rebuyRefuse(err, payload?.tableId, ack);
    }
  });

  on('client:playerAction', (payload) => {
    if (!assertTokenFresh(socket)) return;
    const tableId = tableIdOf(payload);
    if (!tableId) return noTableId();
    // Untrusted input: a known action name and, when given, a whole
    // non-negative number of cents (the engine checks the raise size itself).
    const { action, amount: rawAmount, turnSeq } = payload as {
      action?: unknown;
      amount?: unknown;
      turnSeq?: unknown;
    };
    if (!isPokerActionName(action)) {
      return fail('action must be FOLD, CHECK, CALL or RAISE', tableId, 'BAD_REQUEST');
    }
    if (
      rawAmount !== undefined &&
      rawAmount !== null &&
      !(typeof rawAmount === 'number' && Number.isSafeInteger(rawAmount) && rawAmount >= 0)
    ) {
      return fail('amount must be a whole number of cents', tableId, 'BAD_REQUEST');
    }
    const amount: number = rawAmount ?? 0;
    // Audit E2: every action must name the decision it answers. Without the
    // number we cannot tell a fresh CALL from a stale one, so it is refused.
    if (!(typeof turnSeq === 'number' && Number.isSafeInteger(turnSeq) && turnSeq >= 0)) {
      return fail('turnSeq is required — update the app', tableId, 'BAD_REQUEST');
    }

    const now = Date.now();
    if (
      socket.data.lastActionAt &&
      now - socket.data.lastActionAt < paced(MIN_ACTION_GAP_MS)
    ) {
      return fail('slow down', tableId);
    }
    socket.data.lastActionAt = now;

    try {
      const live = liveTables.get(tableId);
      if (!live) return fail('table is not live — join it first', tableId);
      if (shuttingDown) return fail('the server is restarting', tableId, 'TABLE_CLOSED');
      if (!socket.rooms.has(tableId)) {
        return fail('join the table before acting', tableId);
      }

      const wasInProgress = live.table.handInProgress;
      live.table.playerAction(userId, toActionType(action), amount, turnSeq);
      broadcastTable(io, tableId, live, wasInProgress);
    } catch (err) {
      fail(
        err instanceof Error ? err.message : 'action rejected',
        tableId,
        err instanceof PokerActionError ? err.code : undefined,
      );
    }
  });

  on('client:leaveTable', (payload) => {
    const tableId = tableIdOf(payload);
    if (!tableId) return;
    const live = liveTables.get(tableId);
    if (!live) return;
    socket.leave(tableId);
    // Keep the seat unless another socket of this user is still in the room.
    if (userHasOtherSocketInRoom(io, tableId, userId, socket.id)) return;
    keepSeatAway(io, tableId, live, userId, 'SIT_OUT');
  });

  on('disconnect', () => {
    for (const [tableId, live] of liveTables) {
      if (!live.table.getSeatOf(userId)) continue;
      // Another tab / a reconnect that beat this socket's close is still in
      // the room — the user hasn't left.
      if (userHasOtherSocketInRoom(io, tableId, userId, socket.id)) continue;
      startDisconnectGrace(io, tableId, live, userId);
    }
  });
}

/* -------------------------------------------------------------------------- */
/*  Dev-only test tooling                                                     */
/* -------------------------------------------------------------------------- */

/** ClubGG-style display names for God Mode bots — unique per table. */
const MOCK_NICKNAMES = [
  'Bob',
  'Yossi',
  'Kaka',
  'Dana',
  'Ron',
  'Maya',
  'Tiger',
  'Noya',
  'Ace',
  'Lior',
  'Sasha',
  'Miki',
  'Zoe',
  'Omar',
  'Nina',
  'Gili',
  'Dex',
  'Rina',
  'Tom',
  'Vita',
] as const;

/** Must match frontend `DefaultAvatarId` face presets (`face01`…`face12`). */
const MOCK_AVATAR_IDS = [
  'face01',
  'face02',
  'face03',
  'face04',
  'face05',
  'face06',
  'face07',
  'face08',
  'face09',
  'face10',
  'face11',
  'face12',
] as const;

function pickMockNickname(tableId: string): string {
  const live = liveTables.get(tableId);
  const taken = new Set<string>();
  if (live) {
    for (const seat of live.table.seats) {
      if (!seat.userId) continue;
      const nick = nicknameByUserId.get(seat.userId);
      if (nick) taken.add(nick.toLowerCase());
    }
  }
  const free = MOCK_NICKNAMES.filter((n) => !taken.has(n.toLowerCase()));
  const pool = free.length > 0 ? free : [...MOCK_NICKNAMES];
  return pool[Math.floor(Math.random() * pool.length)]!;
}

function pickMockAvatarId(): string {
  return MOCK_AVATAR_IDS[Math.floor(Math.random() * MOCK_AVATAR_IDS.length)]!;
}

/** Default mock buy-in, in big blinds — mirrors `LEGACY_AUTO_BUY_IN_BB`. */
const MOCK_BUY_IN_BB = 100;

export interface MockSeatResult {
  tableId: string;
  userId: string;
  nickname: string;
  seatIndex: number;
  /** Seated stack, in cents. */
  stack: number;
}

/**
 * Seat a synthetic test player — no `ClubMember` row, no real chips debited —
 * at the first open seat, then broadcast exactly like a real join. Lets an
 * admin exercise multi-seat table behaviour without provisioning real
 * accounts. Callers (see `routes/devTools.ts`) are responsible for
 * restricting who may call this and in which environment; this function only
 * knows how to do the seating + broadcast.
 */
export async function mockSeatUser(tableId: string): Promise<MockSeatResult> {
  // Defense in depth (the route checks too): never on a production deployment.
  if (!devToolsAllowed()) {
    throw new ForbiddenError('mock-user injection is disabled in production');
  }
  const io = getIoOrThrow();
  const live = await getOrCreateLiveTable(tableId);

  // Same guard as real players: never a seat that is taken *or* mid-claim by
  // someone's in-flight buy-in.
  const openIndex = firstFreeSeat(live);
  if (openIndex === -1) throw new TableActionError('TABLE_FULL', 'the table is full');

  const mockUserId = `${MOCK_USER_ID_PREFIX}${randomUUID()}`;
  const nickname = pickMockNickname(tableId);
  const avatarDefaultId = pickMockAvatarId();
  const stack = clamp(
    live.table.bigBlind * MOCK_BUY_IN_BB,
    live.buyInMin,
    live.buyInMax,
  );

  nicknameByUserId.set(mockUserId, nickname);
  avatarByUserId.set(mockUserId, { avatarUri: null, avatarDefaultId });
  // Give this mock player a fixed play style so the AI loop (`syncActionClock`
  // / `performMockMove`) plays it consistently for as long as it's seated.
  mockStyleByUserId.set(mockUserId, randomMockPlayerStyle());

  const wasInProgress = live.table.handInProgress;
  try {
    live.table.sitDown(mockUserId, openIndex, stack);
  } catch (err) {
    nicknameByUserId.delete(mockUserId);
    avatarByUserId.delete(mockUserId);
    mockStyleByUserId.delete(mockUserId);
    throw toTableActionError(err);
  }

  emitSeatUpdate(io, tableId, openIndex, mockUserId, 'SAT_DOWN');
  tryStartHand(live.table);
  broadcastTable(io, tableId, live, wasInProgress);

  return { tableId, userId: mockUserId, nickname, seatIndex: openIndex, stack };
}

/** Exposed for tests / graceful shutdown. */
export function _resetLiveTables(): void {
  for (const timer of nextHandTimers.values()) clearTimeout(timer);
  nextHandTimers.clear();
  for (const timer of runoutTimers.values()) clearTimeout(timer);
  runoutTimers.clear();
  for (const timer of mockMoveTimers.values()) clearTimeout(timer);
  mockMoveTimers.clear();
  _resetActionClocks();
  pendingSeatClaims.clear();
  for (const live of liveTables.values()) {
    for (const d of live.disconnected.values()) if (d.timer) clearTimeout(d.timer);
    live.disconnected.clear();
    for (const g of live.bustGrace.values()) clearTimeout(g.timer);
    live.bustGrace.clear();
    for (const timer of live.awayTimers.values()) clearTimeout(timer);
    live.awayTimers.clear();
  }
  shuttingDown = false;
  if (cashOutSweepTimer) clearTimeout(cashOutSweepTimer);
  cashOutSweepTimer = null;
  pendingCashOuts.clear();
  liveTables.clear();
  deletedTableIds.clear();
  nicknameByUserId.clear();
  avatarByUserId.clear();
  mockStyleByUserId.clear();
  tableChat.clearAll();
}

/** Blind cents for display names: 200 → "2", 2 → "0.02". Display only. */
function formatBlind(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : formatCents(cents);
}
