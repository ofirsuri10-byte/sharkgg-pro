import {
  ClubRole,
  GameType,
  Prisma,
  type Table,
  TableStatus,
} from '@prisma/client';

import { prisma } from '../lib/prisma';
import { maxPlayersForDeck } from '../poker/PokerTable';
import { type ClubActor, assertClubOwnerOrAdmin } from './clubAuth';
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from './errors';

/**
 * TableService — club-owner administration of poker tables.
 *
 * `createTable` is the Sprint 8 "Table Creation Flow": only the club OWNER may
 * open a table, and every stake/seat/clock parameter is validated before a row
 * is written. The DB carries matching CHECK constraints (see the
 * `sprint8_table_creation` migration) as a second line of defense.
 * `deleteTable` (Sprint 19) soft-deletes one.
 */

/* -------------------------------------------------------------------------- */
/*  Rules                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Fewest seats a new table may have. Heads-up (2-max) tables can no longer be
 * created (Sprint 19); legacy 2-max rows still load and play.
 */
export const MIN_MAX_PLAYERS = 3;

/** Standard seat counts we support (6-max, 9-max). */
export const ALLOWED_MAX_PLAYERS = [6, 9] as const;

/**
 * Hole cards dealt per player, by `Table.gameType`. Hold'em deals 2; the
 * Omaha family (PLO4/5/6) deals 4/5/6, which also switches showdown
 * evaluation to Omaha's "exactly 2 hole + exactly 3 board" rule — see
 * `AwardableTable.holeCardsPerPlayer`.
 */
export const HOLE_CARDS_BY_GAME_TYPE: Record<GameType, number> = {
  [GameType.NLH]: 2,
  [GameType.PLO4]: 4,
  [GameType.PLO5]: 5,
  [GameType.PLO6]: 6,
};

/**
 * Product seat caps per game type, tighter than what one deck could deal.
 * PLO6 is strictly 5-max (Sprint 19). Game types not listed are bounded only
 * by `ALLOWED_MAX_PLAYERS` and the deck (`maxPlayersForDeck`).
 */
export const MAX_PLAYERS_BY_GAME_TYPE: Partial<Record<GameType, number>> = {
  [GameType.PLO6]: 5,
};

/**
 * Most seats a `gameType` table may have: the product cap if there is one,
 * never more than one deck can deal to. Used both at creation and when a live
 * table is built (`TableController`), so legacy rows are clamped too.
 */
export function maxSeatsForGameType(gameType: GameType): number {
  const deckLimit = maxPlayersForDeck(HOLE_CARDS_BY_GAME_TYPE[gameType]);
  return Math.min(MAX_PLAYERS_BY_GAME_TYPE[gameType] ?? deckLimit, deckLimit);
}

/**
 * Seat counts a `gameType` table may be created with: the standard
 * `ALLOWED_MAX_PLAYERS` that fit, plus the game's own cap (e.g. PLO6 → 5).
 */
export function allowedMaxPlayersFor(gameType: GameType): number[] {
  const limit = maxSeatsForGameType(gameType);
  const allowed = ALLOWED_MAX_PLAYERS.filter((n) => n <= limit) as number[];
  if (MAX_PLAYERS_BY_GAME_TYPE[gameType] !== undefined && !allowed.includes(limit)) {
    allowed.push(limit);
  }
  return allowed;
}

const TABLE_VARIANTS = new Set(['', 'AOF', 'SHORT', 'SNG', 'MTT']);

export function parseTableVariant(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string' && TABLE_VARIANTS.has(value)) return value;
  throw new ValidationError('variant must be AOF, SHORT, SNG, MTT, or empty');
}

export function parseMinVpip(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new ValidationError('minVpip must be an integer from 1 to 100');
  }
  return n;
}

/** Action clock bounds, in seconds. */
export const MIN_ACTION_TIME = 5;
export const MAX_ACTION_TIME = 120;

/**
 * Postgres `INTEGER` upper bound. Every numeric field is stored as INT4, so we
 * reject anything at or above this before it reaches the driver.
 */
const INT4_MAX = 2_147_483_647;

/** A single club may not hoard table rows. */
const MAX_TABLES_PER_CLUB = 100;

/** `buyInMax` may not exceed this many big blinds (sanity cap on deep stacks). */
const MAX_BUY_IN_BB = 1000;

/** Rake `fee` is a whole-number percentage. */
const MAX_FEE_PERCENT = 100;

/** Boolean advanced-config flags, all defaulting to `false`. */
const TABLE_FLAGS = [
  'timeBank',
  'isBadBeat',
  'straddle',
  'bombPot',
  'runItMultiTime',
  'insurance',
] as const;
type TableFlag = (typeof TABLE_FLAGS)[number];

/* -------------------------------------------------------------------------- */
/*  Types                                                                     */
/* -------------------------------------------------------------------------- */

/** Advanced ("commercial standard") table options — all optional on input. */
export interface AdvancedTableConfig {
  /** Rake percentage, whole number 0–100. Default 0. */
  fee?: number;
  /** Max rake per hand in chips; 0 = uncapped. Default 0. */
  feeCap?: number;
  timeBank?: boolean;
  isBadBeat?: boolean;
  straddle?: boolean;
  bombPot?: boolean;
  runItMultiTime?: boolean;
  insurance?: boolean;
}

export interface CreateTableInput extends AdvancedTableConfig {
  gameType: GameType | string;
  smallBlind: number;
  bigBlind: number;
  maxPlayers: number;
  buyInMin: number;
  buyInMax: number;
  actionTime: number;
  /** "" | AOF | SHORT | SNG | MTT. Omitted = regular cash table. */
  variant?: unknown;
  pinned?: unknown;
  minVpip?: unknown;
}

export interface TableView {
  id: string;
  clubId: string;
  gameType: GameType;
  smallBlind: number;
  bigBlind: number;
  maxPlayers: number;
  buyInMin: number;
  buyInMax: number;
  actionTime: number;
  // Advanced configuration.
  fee: number;
  feeCap: number;
  timeBank: boolean;
  isBadBeat: boolean;
  straddle: boolean;
  bombPot: boolean;
  runItMultiTime: boolean;
  insurance: boolean;
  status: Table['status'];
  /** ISO-8601 */
  createdAt: string;
}

/* -------------------------------------------------------------------------- */
/*  Create                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Open a new poker table inside `clubId`.
 *
 * @param userId  the authenticated caller (from the verified JWT).
 * @param clubId  the club the table belongs to.
 * @param input   raw, untrusted table configuration.
 *
 * @throws {ValidationError} missing / malformed / business-rule-violating input.
 * @throws {NotFoundError}   the club does not exist.
 * @throws {ForbiddenError}  the caller is not the OWNER of this club.
 */
export async function createTable(
  userId: string,
  clubId: string,
  input: CreateTableInput,
): Promise<TableView> {
  if (!userId) {
    throw new ValidationError('userId is required');
  }
  if (typeof clubId !== 'string' || clubId.trim() === '') {
    throw new ValidationError('clubId is required');
  }

  const config = assertValidTableConfig(input);

  // The club must exist. Membership lookup alone can't tell "no such club"
  // apart from "not a member", and the two map to different status codes.
  const club = await prisma.club.findUnique({
    where: { id: clubId, deletedAt: null },
    select: { id: true },
  });
  if (!club) {
    throw new NotFoundError('club', clubId);
  }

  // Strict authorization (ClubGG): the caller must be the club OWNER or a
  // manager (MASTER) *of this club*. Agents and players cannot create tables.
  const membership = await prisma.clubMember.findUnique({
    where: { clubId_userId: { clubId, userId } },
    select: { role: true },
  });
  if (
    !membership ||
    (membership.role !== ClubRole.OWNER && membership.role !== ClubRole.MASTER)
  ) {
    throw new ForbiddenError('only the club owner or a manager can create tables');
  }

  const tableCount = await prisma.table.count({
    where: { clubId, deletedAt: null },
  });
  if (tableCount >= MAX_TABLES_PER_CLUB) {
    throw new ValidationError(
      `this club already has the maximum of ${MAX_TABLES_PER_CLUB} tables`,
    );
  }

  try {
    const table = await prisma.table.create({
      data: {
        clubId,
        gameType: config.gameType,
        smallBlind: config.smallBlind,
        bigBlind: config.bigBlind,
        maxPlayers: config.maxPlayers,
        buyInMin: config.buyInMin,
        buyInMax: config.buyInMax,
        actionTime: config.actionTime,
        fee: config.fee,
        feeCap: config.feeCap,
        timeBank: config.timeBank,
        isBadBeat: config.isBadBeat,
        straddle: config.straddle,
        bombPot: config.bombPot,
        runItMultiTime: config.runItMultiTime,
        insurance: config.insurance,
        variant: parseTableVariant(input.variant),
        pinned: input.pinned === true,
        minVpip: parseMinVpip(input.minVpip),
        // status defaults to WAITING (schema / DB default).
      },
    });
    return toTableView(table);
  } catch (err) {
    // FK violation → the club vanished between our check and the insert.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2003'
    ) {
      throw new NotFoundError('club', clubId);
    }
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/*  Delete                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Soft-delete a table: stamps `deletedAt` (and `PAUSED`, so nothing treats it
 * as joinable). The row stays so rake `Ledger` rows keep their `tableId` and
 * per-table analytics still resolve. Tearing down the live game (cashing out
 * seated players, closing the socket room) is the caller's job — see
 * `TableController.closeLiveTable`.
 *
 * @throws {NotFoundError}  the club, or a live table with this id in it, does not exist.
 * @throws {ForbiddenError} the caller is not the club OWNER or a platform ADMIN.
 */
export async function deleteTable(
  actor: ClubActor,
  clubId: string,
  tableId: string,
): Promise<{ id: string; deletedAt: string }> {
  if (typeof tableId !== 'string' || tableId.trim() === '') {
    throw new ValidationError('tableId is required');
  }
  await assertClubOwnerOrAdmin(actor, clubId);

  const deletedAt = new Date();
  // Scoped to the club and to live rows: a table from another club, or one
  // already deleted, is a 404 — never a silent success.
  const { count } = await prisma.table.updateMany({
    where: { id: tableId, clubId, deletedAt: null },
    data: { deletedAt, status: TableStatus.PAUSED },
  });
  if (count === 0) {
    throw new NotFoundError('table', tableId);
  }
  return { id: tableId, deletedAt: deletedAt.toISOString() };
}

/**
 * Authorize God Mode "Inject Mock User" on `tableId`: the caller must be the
 * OWNER of the club the table belongs to, or a platform ADMIN. The club is
 * resolved from the table row itself — never trusted from the request body —
 * so an owner of club A can't inject into club B's table. Environment gating
 * (never in production) is the route's job; this is authorization only.
 *
 * @throws {NotFoundError}  no live (non-deleted) table with this id.
 * @throws {ForbiddenError} the caller is not that club's OWNER or an ADMIN.
 */
export async function assertCanInjectMockUser(
  actor: ClubActor,
  tableId: string,
): Promise<void> {
  if (typeof tableId !== 'string' || tableId.trim() === '') {
    throw new ValidationError('tableId is required');
  }
  const table = await prisma.table.findFirst({
    where: { id: tableId, deletedAt: null },
    select: { clubId: true },
  });
  if (!table) throw new NotFoundError('table', tableId);
  await assertClubOwnerOrAdmin(actor, table.clubId);
}

/**
 * Authorize kicking a seated player (or God Mode bot) off `tableId`: same
 * staff rule as table delete — the club OWNER or a platform ADMIN only (no
 * MASTER / agents). The table must be a live (non-deleted) table of `clubId`.
 * The "between hands only" rule is enforced by the live engine
 * (`kickFromLiveTable`), not here.
 *
 * @throws {NotFoundError}  club, or a live table of that club, not found.
 * @throws {ForbiddenError} the caller is not that club's OWNER or an ADMIN.
 */
export async function assertCanKickFromTable(
  actor: ClubActor,
  clubId: string,
  tableId: string,
): Promise<void> {
  if (typeof tableId !== 'string' || tableId.trim() === '') {
    throw new ValidationError('tableId is required');
  }
  await assertClubOwnerOrAdmin(actor, clubId);
  const table = await prisma.table.findFirst({
    where: { id: tableId, clubId, deletedAt: null },
    select: { id: true },
  });
  if (!table) throw new NotFoundError('table', tableId);
}

/* -------------------------------------------------------------------------- */
/*  Validation                                                                */
/* -------------------------------------------------------------------------- */

interface ValidTableConfig {
  gameType: GameType;
  smallBlind: number;
  bigBlind: number;
  maxPlayers: number;
  buyInMin: number;
  buyInMax: number;
  actionTime: number;
  fee: number;
  feeCap: number;
  timeBank: boolean;
  isBadBeat: boolean;
  straddle: boolean;
  bombPot: boolean;
  runItMultiTime: boolean;
  insurance: boolean;
}

/**
 * Fully validate an untrusted table configuration. Returns a narrowed,
 * trusted copy or throws `ValidationError` on the first problem found.
 */
export function assertValidTableConfig(
  input: CreateTableInput,
): ValidTableConfig {
  if (input === null || typeof input !== 'object') {
    throw new ValidationError('a table configuration object is required');
  }

  const gameType = parseGameType(input.gameType);
  const smallBlind = parsePositiveInt(input.smallBlind, 'smallBlind');
  const bigBlind = parsePositiveInt(input.bigBlind, 'bigBlind');
  const maxPlayers = parsePositiveInt(input.maxPlayers, 'maxPlayers');
  const buyInMin = parsePositiveInt(input.buyInMin, 'buyInMin');
  const buyInMax = parsePositiveInt(input.buyInMax, 'buyInMax');
  const actionTime = parsePositiveInt(input.actionTime, 'actionTime');

  if (bigBlind < smallBlind) {
    throw new ValidationError('smallBlind cannot be greater than bigBlind');
  }
  if (maxPlayers < MIN_MAX_PLAYERS) {
    throw new ValidationError(
      `heads-up tables are not supported; maxPlayers must be at least ${MIN_MAX_PLAYERS}`,
    );
  }
  // Per-game seat cap first (PLO6 is 5-max; one deck can't deal PLO5 to a
  // full 9-max table), so the error names the real reason.
  const seatLimit = maxSeatsForGameType(gameType);
  if (maxPlayers > seatLimit) {
    throw new ValidationError(
      `${gameType} supports at most ${seatLimit} players; choose a smaller table`,
    );
  }
  const allowedSeats = allowedMaxPlayersFor(gameType);
  if (!allowedSeats.includes(maxPlayers)) {
    throw new ValidationError(
      `maxPlayers for ${gameType} must be one of ${allowedSeats.join(', ')}`,
    );
  }
  if (buyInMax < buyInMin) {
    throw new ValidationError('buyInMin cannot be greater than buyInMax');
  }
  if (buyInMin < bigBlind) {
    throw new ValidationError('buyInMin must be at least one big blind');
  }
  if (buyInMax > bigBlind * MAX_BUY_IN_BB) {
    throw new ValidationError(
      `buyInMax cannot exceed ${MAX_BUY_IN_BB} big blinds`,
    );
  }
  if (actionTime < MIN_ACTION_TIME || actionTime > MAX_ACTION_TIME) {
    throw new ValidationError(
      `actionTime must be between ${MIN_ACTION_TIME} and ${MAX_ACTION_TIME} seconds`,
    );
  }

  // ---- Advanced configuration ----
  const fee = parseOptionalIntInRange(input.fee, 'fee', 0, MAX_FEE_PERCENT);
  const feeCap = parseOptionalIntInRange(input.feeCap, 'feeCap', 0, INT4_MAX);
  const flags = {} as Record<TableFlag, boolean>;
  for (const flag of TABLE_FLAGS) {
    flags[flag] = parseOptionalBoolean(input[flag], flag);
  }

  return {
    gameType,
    smallBlind,
    bigBlind,
    maxPlayers,
    buyInMin,
    buyInMax,
    actionTime,
    fee,
    feeCap,
    ...flags,
  };
}

function parseGameType(value: unknown): GameType {
  if (
    typeof value === 'string' &&
    (Object.values(GameType) as string[]).includes(value)
  ) {
    return value as GameType;
  }
  throw new ValidationError(
    `gameType must be one of ${Object.values(GameType).join(', ')}`,
  );
}

/** Accept a JS number or an all-digits string; reject everything else. */
function parsePositiveInt(value: unknown, field: string): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;

  if (!Number.isInteger(n) || n <= 0) {
    throw new ValidationError(`${field} must be a positive whole number`);
  }
  if (n > INT4_MAX) {
    throw new ValidationError(`${field} is too large`);
  }
  return n;
}

/**
 * Optional integer in `[min, max]`. `undefined` / `null` / `''` → `min`
 * (the field's default). Accepts a JS number or an all-digits string.
 */
function parseOptionalIntInRange(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === '') return min;
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ValidationError(
      `${field} must be a whole number between ${min} and ${max}`,
    );
  }
  return n;
}

/**
 * Optional boolean. `undefined` / `null` → `false`. Accepts real booleans and
 * the strings `"true"` / `"false"` (form-encoded clients).
 */
function parseOptionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new ValidationError(`${field} must be a boolean`);
}

/* -------------------------------------------------------------------------- */

function toTableView(table: Table): TableView {
  return {
    id: table.id,
    clubId: table.clubId,
    gameType: table.gameType,
    smallBlind: table.smallBlind,
    bigBlind: table.bigBlind,
    maxPlayers: table.maxPlayers,
    buyInMin: table.buyInMin,
    buyInMax: table.buyInMax,
    actionTime: table.actionTime,
    fee: table.fee,
    feeCap: table.feeCap,
    timeBank: table.timeBank,
    isBadBeat: table.isBadBeat,
    straddle: table.straddle,
    bombPot: table.bombPot,
    runItMultiTime: table.runItMultiTime,
    insurance: table.insurance,
    status: table.status,
    createdAt: table.createdAt.toISOString(),
  };
}
