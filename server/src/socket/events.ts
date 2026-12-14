/**
 * Typed contract for every Socket.io message that crosses the wire.
 *
 * Naming convention: `origin:name` — `server:*` is emitted by the server,
 * `client:*` is emitted by the client. Exception: `table:chat` /
 * `table:emote` use the same name in both directions. Keep this file in sync with
 * `client/src/socket/events.ts` (that copy re-declares the poker types
 * structurally instead of importing the engine).
 *
 * MONEY: every amount on this socket — both directions — is an **integer
 * number of cents** (1,844.54 chips = 184454): stacks, pot, bets, blinds,
 * `toCall`, `buyIn`, raise `amount`, and every hand-result figure. Clients
 * divide by 100 only to render. Rake is never sent to players.
 */

import type { Card } from '../poker/cards';
import type { TableErrorCode } from '../services/errors';
import type { HandEvaluation } from '../poker/HandEvaluator';
import type {
  HandResult,
  MissedBlindChoice,
  MoneyUnit,
  PokerTableState,
  TablePot,
} from '../poker/types';

export interface ServerWelcomePayload {
  message: string;
  socketId: string;
  /** the authenticated user this socket belongs to */
  userId: string;
  nickname: string;
  /** epoch ms */
  at: number;
}

export interface PingPayload {
  /** epoch ms the client sent the ping */
  at: number;
}

export interface PongPayload {
  /** epoch ms the server replied */
  at: number;
}

/* -------------------------------------------------------------------------- */
/*  Live table play                                                           */
/* -------------------------------------------------------------------------- */

export type PokerActionName = 'FOLD' | 'CHECK' | 'CALL' | 'RAISE';

export interface JoinTablePayload {
  tableId: string;
  /**
   * Legacy convenience: if present, the server also tries to seat the player at
   * the first open seat with this buy-in, in **cents** (must fall within the
   * table's buy-in range and the player's balance). Prefer `client:sitDown`.
   * Any whole number of cents (the wallet is in cents since Sprint 22).
   * `0` ⇒ spectate only.
   */
  buyIn?: number;
}

export interface LeaveTablePayload {
  tableId: string;
}

export interface SitDownPayload {
  tableId: string;
  /** 0-based seat to take. */
  seatIndex: number;
  /**
   * Buy-in in **cents** — must be within the table's `buyInMin`..`buyInMax`
   * (REST whole chips × 100) and the caller's club balance. Any whole number
   * of cents; never clamped — out of range is refused with a code.
   */
  buyIn: number;
}

export interface StandUpPayload {
  tableId: string;
}

export interface SitOutPayload {
  tableId: string;
}

export interface SitInPayload {
  tableId: string;
  /**
   * Only matters when the seat owes missed blinds (`seat.missedSmallBlind` /
   * `seat.missedBigBlind`, audit E1): `'POST'` = pay them at the next hand
   * (big blind live, small blind dead), `'WAIT'` = stay out until the big
   * blind arrives. Omitted ⇒ keeps the earlier choice (none yet ⇒ wait). May
   * be sent again to change the choice while still waiting.
   */
  missedBlinds?: MissedBlindChoice;
}

export interface ResyncPayload {
  tableId: string;
}

export interface PlayerActionPayload {
  tableId: string;
  action: PokerActionName;
  /** only meaningful for RAISE — the total "raise to" amount, integer cents */
  amount?: number;
  /**
   * Required: the `turnSeq` of the state / action prompt this action answers.
   * Missing or malformed ⇒ `BAD_REQUEST`; not the current decision ⇒
   * `STALE_ACTION`. Either way nothing is applied.
   */
  turnSeq: number;
}

/* -------------------------------------------------------------------------- */
/*  Server → client: turn loop                                                */
/* -------------------------------------------------------------------------- */

export interface ActionPromptPayload {
  tableId: string;
  /** Seat index that must act now. */
  seatIndex: number;
  /** User at that seat. */
  userId: string;
  /** Epoch ms the action clock expires — render a countdown to this. */
  deadline: number;
  /** Cents this player owes to call (0 ⇒ they can check). */
  toCall: number;
  /** Id of this decision (`PokerTableState.turnSeq`) — echo it in `client:playerAction`. */
  turnSeq: number;
  /**
   * The full action time of this turn, in ms (`deadline - totalMs` is when the
   * turn started). Lets a client that receives the prompt mid-turn (rejoin /
   * resync — the prompt is re-sent with the **same** deadline) draw the clock
   * at the right fraction.
   */
  totalMs?: number;
}

export interface ActionTimeoutPayload {
  tableId: string;
  seatIndex: number;
  userId: string;
  /** What the server auto-applied when the clock ran out. */
  autoAction: 'CHECK' | 'FOLD';
}

export type SeatUpdateReason =
  | 'SAT_DOWN'
  | 'STOOD_UP'
  | 'SIT_OUT'
  | 'SIT_IN'
  /** Last socket dropped — seat held, reconnect grace running (`seat.disconnected`). */
  | 'DISCONNECTED'
  /** Came back within the reconnect grace — seat, stack and cards intact. */
  | 'RECONNECTED'
  /** Removed by club staff between hands (see `server:kicked`). */
  | 'KICKED';

export interface SeatUpdatePayload {
  tableId: string;
  seatIndex: number;
  /** `null` when the server cleared the seat itself (e.g. a busted stack). */
  userId: string | null;
  reason: SeatUpdateReason;
}

/**
 * The exact cards that make a winner's hand — for highlighting used cards and
 * dimming the rest. Omaha: always 2 hole + 3 board. Hold'em: best 5 of 7
 * (0–2 hole cards; 0 means "the board plays").
 */
export interface WinningHandPayload {
  /** e.g. "FULL_HOUSE" — for logs / history; not meant as a table banner. */
  rankName: string;
  /** Which of the winner's own hole cards are used. */
  usedHoleCards: Card[];
  /** Which community cards are used. `usedHoleCards + usedBoardCards` = 5. */
  usedBoardCards: Card[];
}

/** One winner of one pot — everything the seat needs for its win animation. */
export interface ShowdownWinnerPayload {
  /** 0 = main pot, 1+ = side pots (in the order they were built). */
  potIndex: number;
  seatIndex: number;
  userId: string | null;
  /** This winner's share of this pot, before rake — render as "+X". Cents. */
  amount: number;
  /** Σ `amount` over every pot this seat won this hand. Cents. */
  totalAmount: number;
  /**
   * The seat's stack once the whole hand is settled (all pots, any returned
   * uncalled bet, rake already removed) — what the stack ticks to. Cents.
   */
  finalStack: number;
  /** `null` when the pot was won uncontested (no cards shown). */
  hand: WinningHandPayload | null;
}

/** Per-pot showdown breakdown sent to players. Amounts are gross (pre-rake), cents. */
export interface PublicPotAward {
  potIndex: number;
  /** Pot size (pre-rake). */
  amount: number;
  eligibleSeatIndexes: number[];
  /** Ordered clockwise from the seat left of the button (odd-cent order). */
  winnerSeatIndexes: number[];
  perWinner: { seatIndex: number; amount: number }[];
  /** Evaluated hands of every seat contesting this pot. */
  showdown: { seatIndex: number; evaluation: HandEvaluation }[];
}

export interface PublicShowdown {
  awards: PublicPotAward[];
  /** An uncalled final bet returned to its bettor before the split (cents). */
  uncalledReturned: { seatIndex: number; amount: number } | null;
}

/**
 * Rake is intentionally absent: it is silent at the table (ClubGG-style) and
 * lives only in server logs / the Ledger. The old top-level `rake` and
 * `showdown.rake` / `showdown.payouts` are no longer sent.
 */
export interface HandResultPayload {
  tableId: string;
  handNumber: number;
  /** Always `'CENTS'`. */
  moneyUnit: MoneyUnit;
  /**
   * Winners + total awarded (always present once a hand ends). `potAwarded`
   * here is the gross (pre-rake) total, i.e. Σ `winners[].amount`.
   */
  result: HandResult | null;
  /** One entry per (pot, winner) — contested and uncontested hands alike. */
  winners: ShowdownWinnerPayload[];
  /** Per-pot breakdown + evaluations for a real showdown; null on a fold win. */
  showdown: PublicShowdown | null;
  /**
   * Main pot + each side pot as awarded, with every winner's share — present
   * for showdowns and fold wins alike (same value as `state.pots`). Amounts
   * are gross (pre-rake): `Σ pots[i].winners[].amount === pots[i].amount`; see
   * `TablePot` for how rake and odd cents are handled.
   */
  pots: TablePot[];
  /** `Σ pots[].amount` — equals `result.potAwarded`. Excludes any returned uncalled bet. */
  totalPot: number;
  /** table state immediately after the pot was awarded */
  state: PokerTableState;
}

/**
 * Why a seat / buy-in / table action was refused (Sprint 22). Same codes as
 * the REST `code` field — see `TABLE_ERROR_HTTP_STATUS` in
 * `services/errors.ts` for the full list and their HTTP statuses:
 * TABLE_NOT_FOUND, TABLE_CLOSED, NOT_CLUB_MEMBER, BANNED, INVALID_SEAT,
 * SEAT_TAKEN, TABLE_FULL, ALREADY_SEATED, NOT_SEATED, INVALID_BUY_IN, STALE_ACTION,
 * BELOW_MIN_BUYIN, ABOVE_MAX_BUYIN, INSUFFICIENT_BALANCE, BAD_REQUEST, and
 * (Sprint 24 rebuys) BAD_AMOUNT, ABOVE_TABLE_MAX, INSUFFICIENT_FUNDS, HAND_IN_PROGRESS.
 */
export type { TableErrorCode };

export interface TableErrorPayload {
  tableId?: string;
  /** Human-readable, safe to show as-is. */
  message: string;
  /** Machine-readable reason; absent only for non-table errors (e.g. throttling). */
  code?: TableErrorCode;
}

/** Ack for a successful `client:sitDown` / `client:joinTable`. */
export interface SeatAckOk {
  ok: true;
  tableId: string;
  /** Seat taken; `null` when `client:joinTable` only spectates (`buyIn: 0`). */
  seatIndex: number | null;
  /** Seated stack, cents (exactly the buy-in); `null` when spectating. */
  stack: number | null;
  /** Caller's club balance after the buy-in, cents; `null` when spectating. */
  balanceCents: number | null;
  /** The table's recent chat (last ≤ 50 messages, oldest first). */
  chatHistory: TableChatMessage[];
}

/**
 * Ack for a refused `client:sitDown` / `client:joinTable`. Nothing was
 * debited and no seat is held. (For `joinTable`, the socket may still be in
 * the room as a spectator if only the seating step failed.) The same error is
 * also emitted as `server:tableError` for clients that don't pass an ack.
 */
export interface SeatAckError {
  ok: false;
  tableId?: string;
  error: { code: TableErrorCode; message: string };
}

export type SeatAck = SeatAckOk | SeatAckError;

/**
 * The table was shut down for good (owner deleted it). Seated players have
 * already been stood up and cashed out to their club balance; every socket is
 * removed from the room right after this is sent.
 */
export interface TableClosedPayload {
  tableId: string;
  reason: 'DELETED' | 'SERVER_RESTART';
}

/**
 * Sent only to the kicked user's own sockets: club staff (OWNER / platform
 * ADMIN) removed them from their seat between hands. Their stack was cashed
 * out to their club balance like a normal stand-up, and the socket has been
 * dropped from the table room (leave the table UI / toast). Not a ban — they
 * may rejoin. The rest of the room gets `server:seatUpdate` reason `KICKED`.
 */
export interface KickedPayload {
  tableId: string;
  seatIndex: number;
  reason: 'KICKED_BY_STAFF';
  /** Stack held when kicked, cents — returned to the club balance. */
  stack: number;
}

/* -------------------------------------------------------------------------- */
/*  Table chat + emotes (Sprint 23) — in-memory only                          */
/* -------------------------------------------------------------------------- */

/** `table:chat` client → server. Caller must be in the table room (seated or spectating). */
export interface TableChatPayload {
  tableId: string;
  /** Trimmed server-side; 1–200 characters; control characters become spaces. */
  text: string;
}

/** `table:chat` server → the whole table room (and replayed as `chatHistory`). */
export interface TableChatMessage {
  /** Unique message id (UUID) — use as a list key. */
  id: string;
  tableId: string;
  userId: string;
  nickname: string;
  text: string;
  /** Epoch ms the server accepted it. */
  ts: number;
}

/**
 * The emote whitelist (= the client's emote tray) — anything else is refused
 * with `INVALID_EMOTE`. Broadcasts always use these canonical keys.
 */
export type TableEmoteKey =
  | 'thumbsup'
  | 'laugh'
  | 'angry'
  | 'cry'
  | 'fire'
  | 'shark'
  | 'clap'
  | 'gg';

/**
 * `table:emote` client → server. The server also accepts the legacy alias
 * `thumbs_up` (→ `thumbsup`).
 */
export interface TableEmotePayload {
  tableId: string;
  emote: TableEmoteKey;
}

/** `table:emote` server → the whole table room. Not kept in history. */
export interface TableEmoteBroadcast {
  tableId: string;
  userId: string;
  /** Sender's seat, or `null` for a spectator. */
  seatIndex: number | null;
  emote: TableEmoteKey;
  /** Epoch ms. */
  ts: number;
}

/**
 * Why a chat message / emote was refused. Rate limit: 1 chat message and
 * 1 emote per second per user.
 */
export type TableChatErrorCode =
  | 'NOT_AT_TABLE'
  | 'EMPTY_MESSAGE'
  | 'MESSAGE_TOO_LONG'
  | 'RATE_LIMITED'
  | 'INVALID_EMOTE'
  /** Game Restriction "Chatting" (Sprint 04): chat is off at this table. */
  | 'CHAT_DISABLED'
  | 'BAD_REQUEST';

/** Optional ack for `table:chat` / `table:emote`. Refusals are only sent here. */
export type TableChatAck =
  | { ok: true }
  | { ok: false; error: { code: TableChatErrorCode; message: string } };

/* -------------------------------------------------------------------------- */
/*  Rebuy / top-up + auto-rebuy (Sprint 24)                                   */
/* -------------------------------------------------------------------------- */

/**
 * `table:rebuy` client → server (same as REST `POST /api/tables/:tableId/rebuy`).
 * Adds `amountCents` from the club balance to your seated stack; the stack may
 * never exceed the table's max buy-in. Dealt into a running hand ⇒ queued and
 * applied when the hand ends (clamped to the max then).
 */
export interface RebuyPayload {
  tableId: string;
  amountCents: number;
}

/**
 * Ack for `table:rebuy`. Errors: BAD_AMOUNT (400), ABOVE_TABLE_MAX (409),
 * INSUFFICIENT_FUNDS (402), NOT_SEATED (409), TABLE_NOT_FOUND / BAD_REQUEST.
 */
export type RebuyAck =
  | { ok: true; stackCents: number; balanceCents: number }
  | { ok: true; queued: true }
  | { ok: false; error: { code: TableErrorCode; message: string } };

/**
 * `table:autoRebuy` client → server. While enabled, after every hand in which
 * your stack ends below the table min buy-in (or at 0), the server tops it up
 * to `targetCents` (default: the table max buy-in) from your club balance.
 * In-memory per seat; cleared when you stand up.
 */
export interface AutoRebuyPayload {
  tableId: string;
  enabled: boolean;
  /** Top-up target stack in cents (≤ table max buy-in). */
  targetCents?: number;
}

export type AutoRebuyAck =
  | { ok: true }
  | { ok: false; error: { code: TableErrorCode; message: string } };

/**
 * `table:rebuyFailed` server → the player's own sockets: a queued rebuy or an
 * auto-rebuy couldn't be applied at hand end (nothing was debited).
 */
export interface RebuyFailedPayload {
  tableId: string;
  /** INSUFFICIENT_FUNDS | ABOVE_TABLE_MAX | NOT_CLUB_MEMBER | NOT_SEATED | BAD_REQUEST … */
  reason: TableErrorCode;
  message: string;
  /** Which rebuy failed. */
  kind: 'QUEUED' | 'AUTO';
}

/* ------------------------------ Live lobby -------------------------------- */

/**
 * `server:clubTableUpdate` server → every socket in the club's lobby room: a
 * table's live occupancy changed (someone sat down / stood up / was kicked, a
 * hand started or ended, the table closed). Same numbers as
 * `GET /api/clubs/:clubId/tables` (`seatedCount` / `maxSeats` / `handRunning`).
 * Sent only on an actual change, never per action.
 */
export interface ClubTableUpdatePayload {
  clubId: string;
  tableId: string;
  /** Occupied seats right now (players + bots). */
  seatedCount: number;
  /** Seats at the table. */
  maxSeats: number;
  /** A hand is being played right now. */
  handRunning: boolean;
}

/** `client:watchClub` / `client:unwatchClub` client → server. */
export interface WatchClubPayload {
  clubId: string;
}

/**
 * `client:watchClub` ack. `tables` is the current occupancy of every table of
 * the club that is live in memory — a table not listed is empty and idle.
 */
export type WatchClubAck =
  | { ok: true; clubId: string; tables: ClubTableUpdatePayload[] }
  | { ok: false; error: { code: TableErrorCode; message: string } };

/**
 * `server:tableStateUpdate` payload. The direct reply to `client:resync`
 * also carries `chatHistory` (last ≤ 50 messages, oldest first); room
 * broadcasts don't.
 */
export type TableStateUpdatePayload = PokerTableState & {
  chatHistory?: TableChatMessage[];
};

/* -------------------------------------------------------------------------- */

/** Events the server sends to a client. */
export interface ServerToClientEvents {
  'server:welcome': (payload: ServerWelcomePayload) => void;
  'server:pong': (payload: PongPayload) => void;
  /**
   * Per-viewer redacted table state (only the recipient's own hole cards).
   * Carries `chatHistory` only as the direct reply to `client:resync`.
   */
  'server:tableStateUpdate': (state: TableStateUpdatePayload) => void;
  'server:handResult': (payload: HandResultPayload) => void;
  'server:actionPrompt': (payload: ActionPromptPayload) => void;
  'server:actionTimeout': (payload: ActionTimeoutPayload) => void;
  'server:seatUpdate': (payload: SeatUpdatePayload) => void;
  'server:tableError': (payload: TableErrorPayload) => void;
  'server:tableClosed': (payload: TableClosedPayload) => void;
  'server:kicked': (payload: KickedPayload) => void;
  /** A chat message at a table the socket is in (seated or spectating). */
  'table:chat': (message: TableChatMessage) => void;
  /** An emote at a table the socket is in. */
  'table:emote': (payload: TableEmoteBroadcast) => void;
  /** Your queued rebuy / auto-rebuy failed at hand end (Sprint 24). */
  'table:rebuyFailed': (payload: RebuyFailedPayload) => void;
  /** Live lobby: a table's seated count / hand-running flag changed (Sprint 25). */
  'server:clubTableUpdate': (payload: ClubTableUpdatePayload) => void;
}

/** Events a client sends to the server. */
export interface ClientToServerEvents {
  'client:ping': (payload: PingPayload) => void;
  /** Optional ack: `SeatAck` (see `server:tableError` for ack-less clients). */
  'client:joinTable': (payload: JoinTablePayload, ack?: (res: SeatAck) => void) => void;
  'client:leaveTable': (payload: LeaveTablePayload) => void;
  /** Optional ack: `SeatAck` — instant success or the exact refusal reason. */
  'client:sitDown': (payload: SitDownPayload, ack?: (res: SeatAck) => void) => void;
  'client:standUp': (payload: StandUpPayload) => void;
  'client:sitOut': (payload: SitOutPayload) => void;
  'client:sitIn': (payload: SitInPayload) => void;
  'client:resync': (payload: ResyncPayload) => void;
  'client:playerAction': (payload: PlayerActionPayload) => void;
  /** Send a chat line to a table you've joined. Optional ack with the refusal reason. */
  'table:chat': (payload: TableChatPayload, ack?: (res: TableChatAck) => void) => void;
  /** Send a whitelisted emote to a table you've joined. Optional ack. */
  'table:emote': (payload: TableEmotePayload, ack?: (res: TableChatAck) => void) => void;
  /** Rebuy / top-up your seated stack (queued if you're in a hand). */
  'table:rebuy': (payload: RebuyPayload, ack?: (res: RebuyAck) => void) => void;
  /** Toggle auto-rebuy for your seat. */
  'table:autoRebuy': (payload: AutoRebuyPayload, ack?: (res: AutoRebuyAck) => void) => void;
  /**
   * Subscribe to a club's live lobby (`server:clubTableUpdate`). Members only.
   * Sockets are also subscribed to all their clubs at connect — this covers a
   * club joined afterwards and returns the current snapshot in the ack.
   */
  'client:watchClub': (payload: WatchClubPayload, ack?: (res: WatchClubAck) => void) => void;
  'client:unwatchClub': (payload: WatchClubPayload) => void;
}

/** Events exchanged between server nodes (unused for now, needed for the generic). */
export interface InterServerEvents {
  ping: () => void;
}

/**
 * Per-connection state on `socket.data`. Populated by the auth middleware, so
 * `userId` / `nickname` are always set for a connected socket.
 */
export interface SocketData {
  userId: string;
  nickname: string;
  /** Epoch ms the presented JWT expires (from its `exp` claim), if known. */
  tokenExpMs?: number;
  /** Epoch ms of this socket's last `client:playerAction` — used for throttling. */
  lastActionAt?: number;
}
