/** Shapes returned by the Shark Poker REST API (mirrors server DTOs). */

/** Per-club role, ordered high → low authority (Sprint 10 agent hierarchy). */
export type ClubRoleLevel =
  | 'OWNER'
  | 'MASTER'
  | 'SUPER_AGENT'
  | 'AGENT'
  | 'PLAYER';

/** Roles assignable via `PUT /api/clubs/:clubId/members/:userId/role`. */
export type AssignableRole = Exclude<ClubRoleLevel, 'OWNER'>;

/** Authority rank, mirroring the server's `clubAuth.CLUB_ROLE_RANK`. */
const CLUB_ROLE_RANK: Record<ClubRoleLevel, number> = {
  OWNER: 4,
  MASTER: 3,
  SUPER_AGENT: 2,
  AGENT: 1,
  PLAYER: 0,
};

/** Mirrors the server's `clubAuth.clubRoleAtLeast` rank-threshold check. */
export function clubRoleAtLeast(
  role: ClubRoleLevel | null | undefined,
  min: ClubRoleLevel,
): boolean {
  return !!role && CLUB_ROLE_RANK[role] >= CLUB_ROLE_RANK[min];
}

/** `GET /api/clubs/mine` item. */
/** `POST /api/clubs/:clubId/leave` — `left: false` means already not a member (idempotent). */
export interface LeaveClubResult {
  clubId: string;
  userId: string;
  left: boolean;
}

export interface MemberClub {
  clubId: string;
  displayId: string;
  name: string;
  role: ClubRoleLevel;
  memberCount: number;
  /** Live tables in the club (Sprint 22); the lobby derives it from `/tables` on older servers. */
  tableCount?: number;
  joinedAt: string; // ISO-8601
  /** Owner-uploaded club logo URL; `null` when the club has none. */
  logoUri?: string | null;
}

/** `GET /api/clubs/search/:displayId`. */
export interface ClubSearchResult {
  clubId: string;
  displayId: string;
  name: string;
  memberCount: number;
  tableCount?: number;
  isMember: boolean;
}

/** `GET /api/clubs/:clubId/me`. */
export interface MyMembership {
  isMember: boolean;
  role: ClubRoleLevel | null;
  /** Club balance in chips (`714.11`) — `apiFetch` re-derives it from `chipsCents`. */
  chips: number;
  /** Club balance, integer cents — authoritative. */
  chipsCents?: number;
  /** Club-wide Bad Beat Jackpot pool, in chips (returned even for non-members). */
  badBeatJackpot: number;
  badBeatJackpotCents?: number;
  /** Subscription level 1–7 + its member cap. */
  level?: number;
  maxMembers?: number;
  /**
   * Club logo URL, if the backend includes it here (it currently doesn't —
   * `/mine` is the source). When present, it takes precedence over `/mine`.
   */
  logoUri?: string | null;
  /** Club header fields (Sprint 22); `/mine` / the table list are the fallbacks for older servers. */
  displayId?: string;
  memberCount?: number;
  tableCount?: number;
}

/** `POST /api/clubs` — the club you just created (you are its OWNER). */
export interface CreateClubResult {
  clubId: string;
  displayId: string;
  name: string;
  role: ClubRoleLevel;
}

export type GameKind = 'NLH' | 'PLO4' | 'PLO5' | 'PLO6';

/**
 * `WAITING` — created & joinable, no hand dealt (default for new tables).
 * `RUNNING` — a hand is in progress (reserved).
 * `ACTIVE`  — legacy / seed rows; joinable, identical to `WAITING`.
 * `PAUSED`  — taken offline by the owner; not joinable.
 */
export type TableStatusValue = 'WAITING' | 'RUNNING' | 'ACTIVE' | 'PAUSED';

/**
 * Sprint 10 advanced table configuration. Every field is optional on
 * `POST /api/clubs/:clubId/tables` (omitted → the default shown); always
 * present on `ClubTableSummary` / `TableView` reads.
 */
export interface TableAdvancedConfig {
  /** Rake as a whole-number percentage, `0`–`100`. Default `0`. */
  fee: number;
  /** Max rake per hand in chips; `>= 0`; `0` = uncapped. Default `0`. */
  feeCap: number;
  /** Replenishing time bank on top of `actionTime`. */
  timeBank: boolean;
  /** Table participates in the club Bad Beat Jackpot. */
  isBadBeat: boolean;
  /** Straddling allowed. */
  straddle: boolean;
  /** Periodic bomb pots. */
  bombPot: boolean;
  /** All-ins may be run multiple times. */
  runItMultiTime: boolean;
  /** All-in insurance offered. */
  insurance: boolean;
}

/** `GET /api/clubs/:clubId/tables` item (`ClubTableSummary`). */
export interface ClubTable extends TableAdvancedConfig {
  id: string;
  gameType: GameKind;
  smallBlind: number;
  bigBlind: number;
  maxPlayers: number;
  buyInMin: number;
  buyInMax: number;
  actionTime: number;
  status: TableStatusValue;
  /** Seats occupied right now (players + bots; 0 when not live). Absent on older servers. */
  seatedCount?: number;
  /** Seats that can actually be dealt in (≤ `maxPlayers`) — render `seatedCount / maxSeats`. Falls back to `maxPlayers`. */
  maxSeats?: number;
  /** A hand is being played right now (false when not live). Absent on older servers. */
  handRunning?: boolean;
}

/**
 * `POST /api/clubs/:clubId/tables` request body — club `OWNER` only.
 * The 7 core fields are required (positive whole numbers); the 8 advanced
 * fields (`TableAdvancedConfig`) are optional.
 */
export interface CreateTableInput extends Partial<TableAdvancedConfig> {
  gameType: GameKind;
  /** `>= 1`. */
  smallBlind: number;
  /** `>= 1` and `>= smallBlind`. */
  bigBlind: number;
  /** Exactly `2`, `6`, or `9`. */
  maxPlayers: number;
  /** `>= 1` and `>= bigBlind`. */
  buyInMin: number;
  /** `>= buyInMin` and `<= bigBlind * 1000`. */
  buyInMax: number;
  /** `5 … 120` seconds. */
  actionTime: number;
}

/** `POST /api/clubs/:clubId/tables` response — `201 Created` (`TableView`). */
export interface TableView extends ClubTable {
  clubId: string;
  createdAt: string; // ISO-8601
}

export type DepositStatusValue = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface DepositRequestDTO {
  id: string;
  memberId: string;
  amount: number;
  status: DepositStatusValue;
  createdAt: string;
  resolvedAt: string | null;
}

/** `GET /api/clubs/:clubId/bankroll`. */
export interface BankrollSnapshot {
  clubId: string;
  chips: number;
  pendingDeposits: DepositRequestDTO[];
}

/* -------------------------------------------------------------------------- */
/*  Sprint 9 — Operations & Economy                                           */
/* -------------------------------------------------------------------------- */

export type MembershipRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

/**
 * `GET /api/clubs/:clubId/members/requests` item and the body of
 * `POST /api/clubs/:clubId/members/requests`. The list variant embeds `user`.
 */
export interface MembershipRequestView {
  id: string;
  clubId: string;
  userId: string;
  status: MembershipRequestStatus;
  message: string | null;
  createdAt: string; // ISO-8601
  resolvedAt: string | null;
  resolvedByUserId: string | null;
  /** Referring agent's user id, captured from `referrerCode` at apply time. */
  referrerUserId: string | null;
  user?: { nickname: string; avatarUri?: string | null };
}

/** Body of `POST /api/clubs/:clubId/members/requests`. */
export interface JoinRequestInput {
  /** Trimmed; `≤ 280` chars. */
  message?: string;
  /** The referring agent's **user id**. Must be an `AGENT`+ member, not you. */
  referrerCode?: string;
}

/** `GET /api/clubs/:clubId/members` item — OWNER → AGENT → PLAYER, oldest first. */
export interface ClubMemberView {
  userId: string;
  /** `ClubMember.id` — the membership row id (distinct from `userId`). */
  membershipId: string;
  role: ClubRoleLevel;
  chips: number;
  /** The member's automatic agent cut, in percent (`0–100`). */
  revenueShare: number;
  /** `ClubMember.id` of the node directly above this member in the downline. */
  referrerId: string | null;
  joinedAt: string; // ISO-8601
  referredByAgentId: string | null;
  user: { id: string; nickname: string; avatarUri: string | null };
}

/** `DELETE /api/clubs/:clubId/members/requests/:userId` response. */
export interface RejectMembershipResult {
  clubId: string;
  userId: string;
  deleted: boolean;
}

/** `PUT /api/clubs/:clubId/members/:userId/role` — body `{ newRole }` — response. */
export interface ChangeMemberRoleResult {
  clubId: string;
  userId: string;
  previousRole: ClubRoleLevel;
  role: ClubRoleLevel;
  /** `false` when `newRole` already matched — idempotent no-op. */
  changed: boolean;
}

/** `POST /api/clubs/:clubId/members/:userId/approve` response. */
export interface ApproveMembershipResult {
  request: MembershipRequestView;
  membership: {
    id: string;
    clubId: string;
    userId: string;
    role: ClubRoleLevel;
    chips: number;
    /** `false` if the user was somehow already a member. */
    created: boolean;
  };
}

export type TransactionType =
  | 'AGENT_DEPOSIT'
  | 'AGENT_WITHDRAWAL'
  | 'BUY_IN'
  | 'CASH_OUT'
  | 'ADJUSTMENT'
  | 'COUNTER_MINT'
  | 'COUNTER_WITHDRAWAL'
  /** Real-time rake-commission credit from the agent-chain waterfall (Sprint 14). */
  | 'AGENT_COMMISSION'
  /** One leg of a zero-sum agent↔player cashier move (Sprint 16) — always written in a debit+credit pair sharing a `transferId` in `memo`. */
  | 'TRANSFER';

interface LedgerTxn {
  id: string;
  userId: string;
  clubId: string;
  amount: number;
  type: TransactionType;
  memo: string | null;
  actorId: string | null;
  createdAt: string; // ISO-8601
}

/* -------------------------------------------------------------------------- */
/*  Sprint 12 — Agent Economy, Referral Tree & Infinite Counter               */
/* -------------------------------------------------------------------------- */

/** Body of `POST /api/clubs/:clubId/counter/transfer` — OWNER / ADMIN only. */
export interface CounterTransferInput {
  /** Target member's user id. */
  userId: string;
  /** Signed, non-zero. `> 0` mints, `< 0` withdraws. `|amount| ≤ 1_000_000_000`. */
  amount: number;
  /** Optional, `≤ 280`. Defaults server-side to `"counter"`. */
  memo?: string;
}

/** `POST /api/clubs/:clubId/counter/transfer` response. */
export interface CounterTransferResult {
  clubId: string;
  userId: string;
  previousChips: number;
  /** The player's **new** Red Chips balance. */
  chips: number;
  amount: number;
  /** Amount created from nothing (deposits), else `0`. */
  minted: number;
  transaction: LedgerTxn;
}

/**
 * `GET /api/clubs/:clubId/agents/:userId/settlement` — recursive downline
 * rake × `revenueShare`. `POST` at the same path adds a persisted `settlement`.
 * `downlineRakeGenerated` and `netProfit` are BigInt decimal **strings**.
 */
export interface AgentSettlementView {
  clubId: string;
  agent: {
    userId: string;
    nickname: string;
    membershipId: string;
    role: ClubRoleLevel;
    revenueShare: number;
  };
  period: { start: string | null; end: string | null };
  downline: { memberCount: number; userIds: string[] };
  downlineRakeGenerated: string;
  revenueSharePercent: number;
  netProfit: string;
  settlement?: {
    id: string;
    status: 'PENDING' | 'PAID';
    createdByUserId: string | null;
    createdAt: string;
    paidAt: string | null;
  };
}

/** `PUT /api/clubs/:clubId/members/:userId/revenue-share` response. */
export interface RevenueShareResult {
  clubId: string;
  userId: string;
  previousRevenueShare: number;
  revenueShare: number;
}

/* -------------------------------------------------------------------------- */
/*  Sprint 15 — Agent Analytics (self-service, transparent Monday settlements) */
/* -------------------------------------------------------------------------- */

/**
 * `GET /api/clubs/:clubId/analytics` — **self-service only**: no `:userId`,
 * always the caller's own numbers (use `AgentSettlementView` /
 * `GET .../agents/:userId/settlement` to look up someone else's).
 *
 * `grossRakeGenerated` / `netProfit` are BigInt-safe decimal **strings**.
 * `netProfit` is the real, audited Σ `AGENT_COMMISSION` ledger credit — it is
 * **not** `grossRakeGenerated × revenueShare`; the two diverge below the top
 * of a multi-level referral chain because the Sprint 14 commission cascade is
 * a waterfall (each ancestor's cut comes out of what the ones below them
 * didn't already claim).
 */
export interface AgentAnalyticsView {
  clubId: string;
  agent: {
    userId: string;
    nickname: string;
    membershipId: string;
    role: ClubRoleLevel;
  };
  period: { start: string | null; end: string | null };
  /** The caller's entire recursive downline subtree. */
  downline: { memberCount: number; userIds: string[] };
  /** 100% of downline rake generated in the period, before any split. */
  grossRakeGenerated: string;
  /** The caller's own configured cut, 0–100. */
  revenueShare: number;
  /** Real, audited take — ground truth from the ledger, not an estimate. */
  netProfit: string;
  /**
   * Per-table breakdown for the period (Sprint 16) — one entry per distinct
   * table, ordered by `fee` descending. Always present (possibly `[]`); rows
   * recorded before `Ledger.tableId` existed aren't attributable to a table
   * and are excluded here (still counted in `grossRakeGenerated`), so
   * `Σ sessions[].fee` may be `<= grossRakeGenerated`, never more.
   */
  sessions: AnalyticsTableSession[];
}

/**
 * One row of `AgentAnalyticsView.sessions` — mirrors the server's
 * `AgentAnalyticsSession` field-for-field.
 */
export interface AnalyticsTableSession {
  tableId: string;
  /** `"<smallBlind>/<bigBlind>"`, e.g. `"100/200"`. */
  blinds: string;
  buyIn: { min: number; max: number };
  durationMinutes: number;
  /** Rake generated at this table in the period. BigInt-safe decimal string. */
  fee: string;
}

/**
 * `GET /analytics` access, per Sprint 15.1: the standard hierarchical rule
 * (`clubAuth.assertClubStaffOrAdmin`) — any club role at or above `AGENT`
 * (`AGENT`/`SUPER_AGENT`/`MASTER`/`OWNER`), **or** a global `ADMIN` bypass.
 * (Sprint 15 originally shipped a strict `OWNER`/`SUPER_AGENT`/`AGENT`
 * exact allow-list excluding `MASTER` and any `ADMIN` bypass; the PM reverted
 * that to this rank threshold — matching every other staff-gated endpoint.)
 */
export function canViewClubAnalytics(
  role: ClubRoleLevel | null | undefined,
  isGlobalAdmin = false,
): boolean {
  return isGlobalAdmin || clubRoleAtLeast(role, 'AGENT');
}

/** Body of `POST /api/clubs/:clubId/members/:userId/chips`. */
export interface AdjustChipsInput {
  /** Signed, non-zero. Positive = load, negative = deduct. `|amount| ≤ 100_000_000`. */
  amount: number;
  /** Omitted → derived from sign. System types (`BUY_IN`, `CASH_OUT`) are rejected. */
  type?: 'AGENT_DEPOSIT' | 'AGENT_WITHDRAWAL' | 'ADJUSTMENT';
  /** Trimmed; `≤ 280` chars. */
  memo?: string;
}

/** `POST /api/clubs/:clubId/members/:userId/chips` response. */
export interface AdjustChipsResult {
  member: {
    userId: string;
    clubId: string;
    /** The **new** balance after the movement. */
    chips: number;
  };
  transaction: {
    id: string;
    userId: string;
    clubId: string;
    amount: number;
    type: TransactionType;
    memo: string | null;
    actorId: string | null;
    createdAt: string; // ISO-8601
  };
}

/** `POST /api/clubs/:clubId/logo` response (`multipart/form-data`, field `logo`). */
export interface ClubLogoUploadResult {
  clubId: string;
  logoUri: string;
  provider: 'local' | 's3' | 'cloudinary';
}

/** `POST /api/users/me/avatar` response (`multipart/form-data`, field `avatar`). */
export interface AvatarUploadResult {
  userId: string;
  avatarUri: string;
  provider: 'local' | 's3' | 'cloudinary';
}

/* -------------------------------------------------------------------------- */
/*  Sprint 16 — The Cashier (real, zero-sum agent ↔ player transfers)         */
/* -------------------------------------------------------------------------- */

export type CashierDirection = 'SEND' | 'CLAIM';

/**
 * Body of `POST /api/clubs/:clubId/cashier/transfer`. Unlike the Owner's
 * infinite counter (Sprint 12) this never mints — `SEND` moves chips out of
 * the caller's own balance into `targetUserId`'s; `CLAIM` moves them back.
 * `targetUserId` must be in the caller's full recursive downline and isn't
 * the caller themselves; `amount` is a positive whole number, `<= 100_000_000`.
 */
export interface CashierTransferInput {
  targetUserId: string;
  amount: number;
  direction: CashierDirection;
}

/** `POST /api/clubs/:clubId/cashier/transfer` response — `200 OK`. */
export interface CashierTransferResult {
  clubId: string;
  transferId: string;
  direction: CashierDirection;
  amount: number;
  /** The authenticated caller's **post-transfer** balance, always. */
  actor: { userId: string; chips: number };
  /** The downline player's **post-transfer** balance, always. */
  target: { userId: string; chips: number };
  /** The linked debit + credit `TRANSFER` ledger pair, one row per balance. */
  transactions: LedgerTxn[];
}

/* -------------------------------------------------------------------------- */
/*  Sprint 17 — Dynamic Club Levels & Subscriptions                          */
/* -------------------------------------------------------------------------- */

/** `GET /api/clubs/levels` item — the fixed subscription catalog, 1–7. */
export interface ClubLevelOption {
  level: number;
  /** Tier name from the server (e.g. "Starter"), when sent. */
  name?: string;
  /** Monthly price, integer cents — authoritative. */
  monthlyPriceCents?: number;
  /** Same price in dollars (`monthlyPriceCents / 100`) — display only. */
  price: number;
  /** Hard cap on `ClubMember` rows while the club sits at this level. */
  maxMembers: number;
}

/** A club's current tier + the member cap that comes with it. */
export interface CurrentClubLevel {
  level: number;
  maxMembers: number;
}

/**
 * `PUT /api/clubs/:clubId/level` — body `{ level }` — `OWNER` only. Rejects a
 * downgrade (`409`) when the target level's `maxMembers` is below the club's
 * current member count. The server doesn't echo `maxMembers`; `changeClubLevel`
 * fills it in from the catalog.
 */
export interface ChangeClubLevelResult {
  clubId: string;
  previousLevel: number;
  level: number;
  maxMembers: number;
}

/* -------------------------------------------------------------------------- */
/*  Sprint 17 — Payment Methods (billing for paid club-level subscriptions)   */
/* -------------------------------------------------------------------------- */

export type CardBrand = 'VISA' | 'MASTERCARD' | 'AMEX' | 'DISCOVER' | 'CARD';

/** `GET /api/users/:userId/payment-methods` item. Account-level, not per-club. */
export interface PaymentMethodDTO {
  id: string;
  brand: CardBrand;
  /** Last 4 digits only — the full PAN is never persisted or returned. */
  last4: string;
  expMonth: number;
  expYear: number;
  cardholderName: string;
  isDefault: boolean;
  createdAt: string; // ISO-8601
}

/**
 * Body of `POST /api/users/:userId/payment-methods`. Raw card fields exist
 * only in-memory on this device long enough to derive `brand`/`last4` —
 * never logged, stored, or sent anywhere but this mocked call.
 */
export interface AddPaymentMethodInput {
  cardNumber: string;
  expMonth: number;
  expYear: number;
  cvv: string;
  cardholderName: string;
}
