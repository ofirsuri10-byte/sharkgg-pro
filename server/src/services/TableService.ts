import {
  ClubRole,
  GameType,
  Prisma,
  type Table,
  TableStatus,
} from '@prisma/client';

import { prisma } from '../lib/prisma';
import { centsFromDb, centsToChipAmount, parseCents } from '../poker/money';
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

/** Legacy rake `fee` input is a whole-number percentage. */
const MAX_FEE_PERCENT = 100;
/** Rake in basis points: 10000 = 100%. */
const MAX_FEE_BPS = 10_000;
/** Ante may not exceed this many big blinds. */
const MAX_ANTE_BB = 10;
/** Largest cents value we accept for any table money setting (fits a JS safe integer and BIGINT). */
const MAX_TABLE_CENTS = Number.MAX_SAFE_INTEGER;

/** Game modes the engine really plays. Others are rejected until they exist. */
export const SUPPORTED_GAME_MODES = ['REGULAR'] as const;
/** Boards per hand the engine really deals. */
export const SUPPORTED_BOARDS = [1] as const;
/** Longest table title (ClubGG). */
export const MAX_TITLE_LENGTH = 30;

/**
 * ClubGG Game Restriction tiles (Sprint 04), in display order. The live table
 * enforces IP (one player per IP address at a table) and CHATTING (no table
 * chat); GPS and DEVICE have no data source yet and are rejected.
 */
export const TABLE_RESTRICTIONS = ['IP', 'GPS', 'DEVICE', 'CHATTING'] as const;
export type TableRestriction = (typeof TABLE_RESTRICTIONS)[number];
export const SUPPORTED_RESTRICTIONS: readonly TableRestriction[] = ['IP', 'CHATTING'];
/** CallTime choices, in minutes (ClubGG). */
export const CALL_TIME_MINUTES = [30, 60, 90, 120] as const;
/** No Rathole window choices, in hours (ClubGG). */
export const NO_RATHOLE_HOURS = [1, 2, 4, 8] as const;

/**
 * Sprint 04 options the engine does not play yet. The columns exist and are
 * returned, but switching one on is refused (never a fake success).
 * TODO(engine): Hi-Lo split pots, EV cashout, No Turn No Show, the buy-in
 * approval flow, CallTime, No Rathole and Recurring Management (Sprint 06).
 */
const UNSUPPORTED_POLICY_FLAGS = {
  hiLo: 'Hi-Lo',
  evCashout: 'EV Cashout',
  recurring: 'Recurring Table',
  noTurnNoShow: 'No Turn No Show',
  buyInAuth: 'Buy-in Authorization',
} as const;
type PolicyFlag = keyof typeof UNSUPPORTED_POLICY_FLAGS;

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
  /** LEGACY: rake percentage, whole number 0–100. Use `feeBps`. */
  fee?: number;
  /** LEGACY: max rake per hand in whole chips; 0 = uncapped. Use `feeCapCents`. */
  feeCap?: number;
  /** Rake in basis points (500 = 5%, 50 = 0.5%), 0–10000. Default 0. */
  feeBps?: unknown;
  /** Max rake per hand in cents; 0 = uncapped. Default 0. */
  feeCapCents?: unknown;
  timeBank?: boolean;
  isBadBeat?: boolean;
  straddle?: boolean;
  bombPot?: boolean;
  runItMultiTime?: boolean;
  insurance?: boolean;
}

/**
 * Money can be given two ways — never mixed in one request:
 *   - cents (preferred): `smallBlindCents`, `bigBlindCents`, `buyInMinCents`,
 *     `buyInMaxCents`, `feeBps`, `feeCapCents`, `anteCents`;
 *   - LEGACY whole chips: `smallBlind`, `bigBlind`, `buyInMin`, `buyInMax`,
 *     `fee` (whole %), `feeCap` — converted exactly (×100).
 */
export interface CreateTableInput extends AdvancedTableConfig {
  gameType: GameType | string;
  smallBlind?: number;
  bigBlind?: number;
  maxPlayers: number;
  buyInMin?: number;
  buyInMax?: number;
  actionTime: number;
  smallBlindCents?: unknown;
  bigBlindCents?: unknown;
  buyInMinCents?: unknown;
  buyInMaxCents?: unknown;
  /** Ante per player in cents (cents mode only). Default 0. */
  anteCents?: unknown;
  /** "REGULAR" (default). Other modes are rejected until the engine plays them. */
  gameMode?: unknown;
  /** 1 (default). Double board is rejected until the engine deals it. */
  boards?: unknown;
  /** Players needed before dealing: 2..maxPlayers. Default 2. */
  autoStartPlayers?: unknown;
  /** Table name, up to 30 characters. Default "". */
  title?: unknown;
  /** "" | AOF | SHORT | SNG | MTT. Omitted = regular cash table. */
  variant?: unknown;
  pinned?: unknown;
  minVpip?: unknown;
  // ---- Sprint 04 (ClubGG Advanced Options / Table Policies) ----
  isPrivate?: unknown;
  hiLo?: unknown;
  evCashout?: unknown;
  recurring?: unknown;
  noTurnNoShow?: unknown;
  buyInAuth?: unknown;
  /** 30 / 60 / 90 / 120, or null = off. */
  callTimeMinutes?: unknown;
  /** 1 / 2 / 4 / 8, or null = off. */
  noRatholeHours?: unknown;
  /** Subset of IP, GPS, DEVICE, CHATTING. */
  restrictions?: unknown;
}

/**
 * A table as the API returns it. Money is exact integer cents (`*Cents`) and
 * basis points (`feeBps`); the chip / percent fields next to them are
 * display-only copies for older clients (`centsToChipAmount`) — never compute with them.
 */
export interface TableView extends TableMoneyView, TableFormView {
  id: string;
  clubId: string;
  gameType: GameType;
  maxPlayers: number;
  actionTime: number;
  // Advanced configuration.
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
        smallBlindCents: BigInt(config.smallBlindCents),
        bigBlindCents: BigInt(config.bigBlindCents),
        buyInMinCents: BigInt(config.buyInMinCents),
        buyInMaxCents: BigInt(config.buyInMaxCents),
        feeBps: config.feeBps,
        feeCapCents: BigInt(config.feeCapCents),
        anteCents: BigInt(config.anteCents),
        // Legacy whole-chip copies: only when exact, else NULL (never rounded).
        smallBlind: legacyChips(config.smallBlindCents),
        bigBlind: legacyChips(config.bigBlindCents),
        buyInMin: legacyChips(config.buyInMinCents),
        buyInMax: legacyChips(config.buyInMaxCents),
        fee: config.feeBps % 100 === 0 ? config.feeBps / 100 : null,
        feeCap: legacyChips(config.feeCapCents),
        maxPlayers: config.maxPlayers,
        actionTime: config.actionTime,
        gameMode: config.gameMode,
        boards: config.boards,
        autoStartPlayers: config.autoStartPlayers,
        title: config.title,
        isPrivate: config.isPrivate,
        hiLo: config.hiLo,
        evCashout: config.evCashout,
        recurring: config.recurring,
        noTurnNoShow: config.noTurnNoShow,
        buyInAuth: config.buyInAuth,
        callTimeMinutes: config.callTimeMinutes,
        noRatholeHours: config.noRatholeHours,
        restrictions: config.restrictions,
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
  smallBlindCents: number;
  bigBlindCents: number;
  maxPlayers: number;
  buyInMinCents: number;
  buyInMaxCents: number;
  actionTime: number;
  feeBps: number;
  feeCapCents: number;
  anteCents: number;
  gameMode: string;
  boards: number;
  autoStartPlayers: number;
  title: string;
  timeBank: boolean;
  isBadBeat: boolean;
  straddle: boolean;
  bombPot: boolean;
  runItMultiTime: boolean;
  insurance: boolean;
  isPrivate: boolean;
  hiLo: boolean;
  evCashout: boolean;
  recurring: boolean;
  noTurnNoShow: boolean;
  buyInAuth: boolean;
  callTimeMinutes: number | null;
  noRatholeHours: number | null;
  restrictions: TableRestriction[];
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
  const money = parseTableMoney(input);
  const { smallBlindCents, bigBlindCents, buyInMinCents, buyInMaxCents, feeBps, feeCapCents, anteCents } = money;
  const maxPlayers = parsePositiveInt(input.maxPlayers, 'maxPlayers');
  const actionTime = parsePositiveInt(input.actionTime, 'actionTime');

  if (bigBlindCents < smallBlindCents) {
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
  if (buyInMaxCents < buyInMinCents) {
    throw new ValidationError('buyInMin cannot be greater than buyInMax');
  }
  if (buyInMinCents < bigBlindCents) {
    throw new ValidationError('buyInMin must be at least one big blind');
  }
  if (buyInMaxCents > bigBlindCents * MAX_BUY_IN_BB) {
    throw new ValidationError(
      `buyInMax cannot exceed ${MAX_BUY_IN_BB} big blinds`,
    );
  }
  if (anteCents > bigBlindCents * MAX_ANTE_BB) {
    throw new ValidationError(`ante cannot exceed ${MAX_ANTE_BB} big blinds`);
  }
  if (actionTime < MIN_ACTION_TIME || actionTime > MAX_ACTION_TIME) {
    throw new ValidationError(
      `actionTime must be between ${MIN_ACTION_TIME} and ${MAX_ACTION_TIME} seconds`,
    );
  }

  // ---- ClubGG form fields ----
  const gameMode = input.gameMode == null || input.gameMode === '' ? 'REGULAR' : input.gameMode;
  if (typeof gameMode !== 'string' || !(SUPPORTED_GAME_MODES as readonly string[]).includes(gameMode)) {
    throw new ValidationError(`gameMode ${String(gameMode)} is not supported yet; use REGULAR`);
  }
  const boards = parseOptionalIntInRange(input.boards, 'boards', 1, 2);
  if (!(SUPPORTED_BOARDS as readonly number[]).includes(boards)) {
    throw new ValidationError('double board is not supported yet; boards must be 1');
  }
  const autoStartPlayers =
    input.autoStartPlayers == null || input.autoStartPlayers === ''
      ? 2
      : parseOptionalIntInRange(input.autoStartPlayers, 'autoStartPlayers', 2, maxPlayers);
  const title = parseTitle(input.title);

  const flags = {} as Record<TableFlag, boolean>;
  for (const flag of TABLE_FLAGS) {
    flags[flag] = parseOptionalBoolean(input[flag], flag);
  }

  return {
    gameType,
    smallBlindCents,
    bigBlindCents,
    maxPlayers,
    buyInMinCents,
    buyInMaxCents,
    actionTime,
    feeBps,
    feeCapCents,
    anteCents,
    gameMode,
    boards,
    autoStartPlayers,
    title,
    ...flags,
    ...parseTablePolicies(input),
  };
}

/** Sprint 04 Advanced Options / Table Policies, validated. */
export function parseTablePolicies(input: CreateTableInput): {
  isPrivate: boolean;
  callTimeMinutes: number | null;
  noRatholeHours: number | null;
  restrictions: TableRestriction[];
} & Record<PolicyFlag, boolean> {
  const flags = {} as Record<PolicyFlag, boolean>;
  for (const [flag, label] of Object.entries(UNSUPPORTED_POLICY_FLAGS) as [PolicyFlag, string][]) {
    flags[flag] = parseOptionalBoolean(input[flag], flag);
    if (flags[flag]) throw new ValidationError(`${label} is not supported yet`);
  }
  const callTimeMinutes = parseOptionalChoice(input.callTimeMinutes, 'callTimeMinutes', CALL_TIME_MINUTES);
  if (callTimeMinutes !== null) throw new ValidationError('CallTime is not supported yet');
  const noRatholeHours = parseOptionalChoice(input.noRatholeHours, 'noRatholeHours', NO_RATHOLE_HOURS);
  if (noRatholeHours !== null) throw new ValidationError('No Rathole is not supported yet');
  return {
    ...flags,
    isPrivate: parseOptionalBoolean(input.isPrivate, 'isPrivate'),
    callTimeMinutes,
    noRatholeHours,
    restrictions: parseRestrictions(input.restrictions),
  };
}

/** Optional value from a fixed list; `undefined` / `null` / `''` = off (null). */
function parseOptionalChoice(value: unknown, field: string, choices: readonly number[]): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!choices.includes(n)) throw new ValidationError(`${field} must be one of ${choices.join(', ')}`);
  return n;
}

/** Game Restriction tiles: a list of IP / GPS / DEVICE / CHATTING, stored once each in display order. */
export function parseRestrictions(value: unknown): TableRestriction[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > TABLE_RESTRICTIONS.length * 2) {
    throw new ValidationError('restrictions must be a list of IP, GPS, DEVICE, CHATTING');
  }
  const picked = new Set<TableRestriction>();
  for (const v of value) {
    if (typeof v !== 'string' || !(TABLE_RESTRICTIONS as readonly string[]).includes(v)) {
      throw new ValidationError('restrictions must be a list of IP, GPS, DEVICE, CHATTING');
    }
    picked.add(v as TableRestriction);
  }
  for (const r of picked) {
    if (!SUPPORTED_RESTRICTIONS.includes(r)) {
      throw new ValidationError(`the ${r === 'GPS' ? 'GPS' : 'Device'} restriction is not supported yet`);
    }
  }
  return TABLE_RESTRICTIONS.filter((r) => picked.has(r));
}

const CENTS_FIELDS = ['smallBlindCents', 'bigBlindCents', 'buyInMinCents', 'buyInMaxCents', 'feeBps', 'feeCapCents', 'anteCents'] as const;
const LEGACY_MONEY_FIELDS = ['smallBlind', 'bigBlind', 'buyInMin', 'buyInMax', 'fee', 'feeCap'] as const;

interface TableMoney {
  smallBlindCents: number;
  bigBlindCents: number;
  buyInMinCents: number;
  buyInMaxCents: number;
  feeBps: number;
  feeCapCents: number;
  anteCents: number;
}

/**
 * The table's money settings in exact integer cents / basis points. Either
 * all-cents input, or legacy whole-chip input converted exactly (×100) —
 * never both, never rounded.
 */
export function parseTableMoney(input: CreateTableInput): TableMoney {
  const has = (k: string) => (input as unknown as Record<string, unknown>)[k] !== undefined;
  const centsMode = CENTS_FIELDS.some(has);
  if (centsMode && LEGACY_MONEY_FIELDS.some(has)) {
    throw new ValidationError('send table money either in cents (…Cents, feeBps) or in legacy whole chips, not both');
  }
  if (centsMode) {
    return {
      smallBlindCents: parseCentsField(input.smallBlindCents, 'smallBlindCents', 1),
      bigBlindCents: parseCentsField(input.bigBlindCents, 'bigBlindCents', 1),
      buyInMinCents: parseCentsField(input.buyInMinCents, 'buyInMinCents', 1),
      buyInMaxCents: parseCentsField(input.buyInMaxCents, 'buyInMaxCents', 1),
      feeBps: parseOptionalIntInRange(input.feeBps, 'feeBps', 0, MAX_FEE_BPS),
      feeCapCents: input.feeCapCents == null || input.feeCapCents === '' ? 0 : parseCentsField(input.feeCapCents, 'feeCapCents', 0),
      anteCents: input.anteCents == null || input.anteCents === '' ? 0 : parseCentsField(input.anteCents, 'anteCents', 0),
    };
  }
  return {
    smallBlindCents: parsePositiveInt(input.smallBlind, 'smallBlind') * 100,
    bigBlindCents: parsePositiveInt(input.bigBlind, 'bigBlind') * 100,
    buyInMinCents: parsePositiveInt(input.buyInMin, 'buyInMin') * 100,
    buyInMaxCents: parsePositiveInt(input.buyInMax, 'buyInMax') * 100,
    feeBps: parseOptionalIntInRange(input.fee, 'fee', 0, MAX_FEE_PERCENT) * 100,
    feeCapCents: parseOptionalIntInRange(input.feeCap, 'feeCap', 0, INT4_MAX) * 100,
    anteCents: 0,
  };
}

/** Optional table title: trimmed, at most 30 characters, no control characters. */
function parseTitle(value: unknown): string {
  if (value == null) return '';
  if (typeof value !== 'string') throw new ValidationError('title must be text');
  const t = value.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) throw new ValidationError('title contains invalid characters');
  if ([...t].length > MAX_TITLE_LENGTH) throw new ValidationError(`title can be at most ${MAX_TITLE_LENGTH} characters`);
  return t;
}

/** Required whole number of cents ≥ `min` (JSON number or all-digits string). */
function parseCentsField(value: unknown, field: string, min: number): number {
  const n = parseCents(value);
  if (n === null || n < min || n > MAX_TABLE_CENTS) {
    throw new ValidationError(`${field} must be a whole number of cents${min > 0 ? ' above 0' : ''}`);
  }
  return n;
}

/** Column values from `tableMoneyFromWholeChips` (typed for a full create; partial input returns fewer keys). */
export interface WholeChipTableMoney {
  smallBlind: number; bigBlind: number; buyInMin: number; buyInMax: number; fee?: number; feeCap?: number;
  smallBlindCents: bigint; bigBlindCents: bigint; buyInMinCents: bigint; buyInMaxCents: bigint; feeBps: number; feeCapCents: bigint;
}

/**
 * Prisma column values for table money given in whole chips (seeds, scripts):
 * each legacy column plus its exact cents twin (×100, fee % → bps). Only the
 * keys passed in are returned, so it also fits partial updates (a create must
 * pass `fee` and `feeCap` too — 0 means no rake / uncapped).
 */
export function tableMoneyFromWholeChips(chips: {
  smallBlind?: number;
  bigBlind?: number;
  buyInMin?: number;
  buyInMax?: number;
  fee?: number;
  feeCap?: number;
}): WholeChipTableMoney {
  const out: Record<string, number | bigint> = {};
  const whole = (n: number, k: string) => {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${k} must be a whole number of chips, got ${n}`);
    return n;
  };
  for (const k of ['smallBlind', 'bigBlind', 'buyInMin', 'buyInMax', 'feeCap'] as const) {
    const v = chips[k];
    if (v === undefined) continue;
    out[k] = whole(v, k);
    out[`${k}Cents`] = BigInt(v) * 100n;
  }
  if (chips.fee !== undefined) {
    out.fee = whole(chips.fee, 'fee');
    out.feeBps = chips.fee * 100;
  }
  return out as unknown as WholeChipTableMoney;
}

/** Legacy whole-chip copy of a cents value, or null when it isn't a whole chip. */
function legacyChips(cents: number): number | null {
  return cents % 100 === 0 && cents / 100 <= INT4_MAX ? cents / 100 : null;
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
    ...tableMoneyView(table),
    ...tableFormView(table),
    maxPlayers: table.maxPlayers,
    actionTime: table.actionTime,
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

/** Money fields of a table row as the API returns them. */
export interface TableMoneyView {
  smallBlindCents: number;
  bigBlindCents: number;
  buyInMinCents: number;
  buyInMaxCents: number;
  feeBps: number;
  feeCapCents: number;
  anteCents: number;
  /** Display-only chip copies (e.g. 0.02) for older clients. */
  smallBlind: number;
  bigBlind: number;
  buyInMin: number;
  buyInMax: number;
  feeCap: number;
  /** Display-only percent (e.g. 2.5). */
  fee: number;
}

type TableMoneyRow = Pick<Table, 'smallBlindCents' | 'bigBlindCents' | 'buyInMinCents' | 'buyInMaxCents' | 'feeBps' | 'feeCapCents' | 'anteCents'>;

export function tableMoneyView(row: TableMoneyRow): TableMoneyView {
  const sb = centsFromDb(row.smallBlindCents);
  const bb = centsFromDb(row.bigBlindCents);
  const min = centsFromDb(row.buyInMinCents);
  const max = centsFromDb(row.buyInMaxCents);
  const cap = centsFromDb(row.feeCapCents);
  return {
    smallBlindCents: sb,
    bigBlindCents: bb,
    buyInMinCents: min,
    buyInMaxCents: max,
    feeBps: row.feeBps,
    feeCapCents: cap,
    anteCents: centsFromDb(row.anteCents),
    smallBlind: centsToChipAmount(sb),
    bigBlind: centsToChipAmount(bb),
    buyInMin: centsToChipAmount(min),
    buyInMax: centsToChipAmount(max),
    feeCap: centsToChipAmount(cap),
    fee: row.feeBps / 100,
  };
}

/** The ClubGG form fields of a table row. */
export interface TableFormView {
  gameMode: string;
  boards: number;
  autoStartPlayers: number;
  title: string;
  // Sprint 04
  isPrivate: boolean;
  hiLo: boolean;
  evCashout: boolean;
  recurring: boolean;
  noTurnNoShow: boolean;
  buyInAuth: boolean;
  callTimeMinutes: number | null;
  noRatholeHours: number | null;
  restrictions: string[];
}

type TableFormRow = Pick<Table, keyof TableFormView>;

export function tableFormView(row: TableFormRow): TableFormView {
  return {
    gameMode: row.gameMode,
    boards: row.boards,
    autoStartPlayers: row.autoStartPlayers,
    title: row.title,
    isPrivate: row.isPrivate,
    hiLo: row.hiLo,
    evCashout: row.evCashout,
    recurring: row.recurring,
    noTurnNoShow: row.noTurnNoShow,
    buyInAuth: row.buyInAuth,
    callTimeMinutes: row.callTimeMinutes,
    noRatholeHours: row.noRatholeHours,
    restrictions: row.restrictions,
  };
}

/** Prisma `select` for every `TableFormView` column. */
export const TABLE_FORM_SELECT = {
  gameMode: true,
  boards: true,
  autoStartPlayers: true,
  title: true,
  isPrivate: true,
  hiLo: true,
  evCashout: true,
  recurring: true,
  noTurnNoShow: true,
  buyInAuth: true,
  callTimeMinutes: true,
  noRatholeHours: true,
  restrictions: true,
} as const;
