/**
 * Typed contract for every Socket.io message that crosses the wire.
 *
 * Hand-kept copy of `server/src/socket/events.ts`. The server file imports the
 * poker engine's types directly; here they are re-declared structurally so the
 * client doesn't depend on the engine.
 *
 * MONEY: every amount on this socket — both directions — is an **integer
 * number of cents** (1,844.54 chips = 184454): stacks, pot, bets, blinds,
 * `toCall`, `buyIn`, raise `amount`, and every hand-result figure. Render
 * only through `lib/money.ts`'s `formatChips`. Rake is never sent to players.
 */

/* -------------------------------------------------------------------------- */
/*  Poker state (wire mirror of server/src/poker/types.ts)                     */
/* -------------------------------------------------------------------------- */

export type Suit = 'c' | 'd' | 'h' | 's';
export type Rank =
  | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9'
  | 'T' | 'J' | 'Q' | 'K' | 'A';

export interface Card {
  rank: Rank;
  suit: Suit;
}

export type HandPhase = 'PRE_FLOP' | 'FLOP' | 'TURN' | 'RIVER' | 'SHOWDOWN';
export type SeatStatus =
  | 'EMPTY'
  | 'SITTING_OUT'
  | 'ACTIVE'
  | 'FOLDED'
  | 'ALL_IN';

/** How a seat that owes missed blinds comes back — see `client:sitIn`. */
export type MissedBlindChoice = 'POST' | 'WAIT';

export interface Seat {
  index: number;
  userId: string | null;
  /** public handle, stamped on by the server before broadcast */
  nickname?: string;
  stack: number;
  status: SeatStatus;
  /**
   * The server redacts this **per viewer**: only the recipient's own seat is
   * populated. Every opponent's `holeCards` is `[]` until a real showdown
   * reveals still-live seats. Trust it as-is — no client-side filtering needed.
   */
  holeCards: Card[];
  committedThisStreet: number;
  committedThisHand: number;
  hasActedThisStreet: boolean;
  /** Player asked to sit out; takes effect after the current hand. */
  sittingOutNextHand?: boolean;
  /**
   * Missed blinds (audit E1): a blind passed this seat while it was not dealt
   * in. A seat that owes blinds is not dealt in again until it posts them or
   * the big blind reaches it. Absent on older servers → owes nothing.
   */
  missedSmallBlind?: boolean;
  missedBigBlind?: boolean;
  /** The player's answer (`client:sitIn`); unset = not chosen yet (waits). */
  missedBlindChoice?: MissedBlindChoice;
  /** Part of `committedThisHand` posted dead (a missed small blind) — not a bet. */
  deadThisHand?: number;
  /** Last socket dropped and not back yet (public). Still dealt in while the grace runs. */
  disconnected?: boolean;
  /** Epoch ms at which a `disconnected` seat is sat out; unset once it has been. */
  disconnectGraceUntil?: number;
  /**
   * Sprint 24 — auto-rebuy on for this seat (sent for the viewer's own seat).
   * Absent on older servers → treat as off.
   */
  autoRebuy?: boolean;
  /**
   * Bust grace: epoch ms (server clock) until which this 0-stack seat is held
   * for a rebuy — public, the table shows a countdown. Unset otherwise.
   */
  bustGraceUntil?: number;
  /**
   * The seated player's avatar, stamped on by the server before broadcast
   * (uploaded image URL, or a preset id — mutually exclusive). The hero's own
   * seat falls back to the local `AuthContext` copy when both are null.
   */
  avatarUri?: string | null;
  avatarDefaultId?: string | null;
}

export interface HandResult {
  uncontested: boolean;
  potAwarded: number;
  winnerSeatIndexes: number[];
}

/** One winner's share of one pot. `amount` is gross (pre-rake), cents. */
export interface TablePotWinner {
  seatIndex: number;
  userId: string | null;
  amount: number;
}

/**
 * Main pot (`potIndex` 0) or a side pot (1+). Amounts are gross (pre-rake)
 * cents: `Σ winners[].amount === amount`, split evenly with odd cents going
 * clockwise from the seat left of the button. Stacks are net of rake — read
 * them from `seats[].stack` / `finalStack`, don't add `amount` to a stack.
 */
export interface TablePot {
  potIndex: number;
  amount: number;
  eligibleSeatIndexes: number[];
  /** Same order as `eligibleSeatIndexes`. */
  eligiblePlayerIds: string[];
  /** `null` while the hand is being played; set once it is settled. */
  winners: TablePotWinner[] | null;
}

/** The wire's money unit — always cents. */
export type MoneyUnit = 'CENTS';

export interface PokerTableState {
  tableId: string;
  /** Always `'CENTS'`. */
  moneyUnit: MoneyUnit;
  phase: HandPhase;
  handNumber: number;
  handInProgress: boolean;
  /**
   * The hand is parked between streets of an all-in runout, or on the final
   * board before the pot is awarded. Nobody can act; live hands are face up.
   * The server continues it on its own timer (backend `TableController`
   * pacing). Optional only so an older server that never parks still types.
   */
  awaitingAdvance?: boolean;
  /** Every chip committed this hand (0 once settled). Prefer `pots` / `totalPot`. */
  pot: number;
  /**
   * Main + side pots (Sprint 25). Live during a hand (`winners: null`, a new
   * pot per all-in level); the awarded pots with `winners` from settlement
   * until the next deal. Optional for older servers.
   */
  pots?: TablePot[];
  /** Always `Σ pots[].amount`; `pot` minus `uncalledBet.amount` if there is one. */
  totalPot?: number;
  /** Unmatched part of a bet during an all-in runout / after settlement (goes back unraked). */
  uncalledBet?: { seatIndex: number; amount: number } | null;
  currentBet: number;
  minRaiseStep: number;
  /** Pot-limit betting (PLO). Optional for older servers. */
  potLimit?: boolean;
  /** Max legal "raise to" for the player to act (pot-limit only); null otherwise. */
  maxRaiseTo?: number | null;
  /**
   * Should the player to act be offered a bet / raise? `false` ⇒ call / fold
   * only (a short all-in didn't reopen the betting — the engine rejects a
   * raise; or calling takes the whole stack; or every opponent is all-in).
   * Hide the raise control when `false`. Absent on older servers ⇒ allowed.
   */
  canRaise?: boolean;
  /**
   * Smallest legal "raise to" for the player to act: `currentBet +
   * minRaiseStep`, or their all-in total when the stack is smaller. `null`
   * when `canRaise` is `false`. Never above the all-in or `maxRaiseTo`.
   * Optional for older servers (the client then derives it).
   */
  minRaiseTo?: number | null;
  smallBlind: number;
  bigBlind: number;
  /** 2 for hold'em; 4/5/6 for the Omaha family — already on the wire (server
   *  `PokerTableState.holeCardsPerPlayer`), just not previously mirrored here. */
  holeCardsPerPlayer: number;
  dealerButtonPosition: number;
  currentTurn: number;
  /**
   * Id of the current decision point — goes up every time a turn is handed
   * out. Echo it in `client:playerAction`; any other number is refused as
   * `STALE_ACTION` (audit E2). Optional only for servers from before the fix.
   */
  turnSeq?: number;
  lastAggressorIndex: number | null;
  communityCards: Card[];
  seats: Seat[];
  lastHandResult: HandResult | null;
  /** Recent table chat, oldest first — sent on join / resync by servers that support chat. */
  chatHistory?: TableChatMessage[];
}

export interface HandEvaluationWire {
  rank: number;
  rankName: string;
  cards: Card[];
  score: number;
  tiebreakers: number[];
}

/* -------------------------------------------------------------------------- */
/*  Connection / heartbeat                                                     */
/* -------------------------------------------------------------------------- */

export interface ServerWelcomePayload {
  message: string;
  socketId: string;
  userId: string;
  nickname: string;
  /** epoch ms */
  at: number;
}

export interface PingPayload {
  at: number;
}

export interface PongPayload {
  at: number;
}

/* -------------------------------------------------------------------------- */
/*  Live table play                                                           */
/* -------------------------------------------------------------------------- */

export type PokerActionName = 'FOLD' | 'CHECK' | 'CALL' | 'RAISE';

export interface JoinTablePayload {
  tableId: string;
  /**
   * Omitted → legacy best-effort auto-seat (`100 bb`, clamped).
   * `0` → spectate only. `> 0` → auto-seat with that amount (still clamped).
   */
  buyIn?: number;
}

/** `{ tableId }` — `client:standUp` / `client:sitOut` / `client:sitIn` / `client:resync`. */
export interface TableRoomPayload {
  tableId: string;
}

export interface LeaveTablePayload {
  tableId: string;
}

/** `client:sitDown` — take a specific seat for an exact buy-in. */
export interface SitDownPayload {
  tableId: string;
  /** `0 .. maxPlayers - 1`. */
  seatIndex: number;
  /**
   * Buy-in in **cents** — within the table's `buyInMin`..`buyInMax` (REST
   * whole chips × 100) and `≤` your balance. Until the wallet stores cents it
   * must be a whole chip (multiple of 100).
   */
  buyIn: number;
}

/**
 * Ack for `client:sitDown` / `client:joinTable` (mirrors the server's
 * `SeatAck`). Success: our seat, the seated stack (cents) and the club
 * balance left after the buy-in (cents) — all `null` when `joinTable` only
 * spectates. Failure: the refusal's `TableErrorCode` + message (the same
 * refusal is also broadcast as `server:tableError`).
 */
export interface SeatAckOk {
  ok: true;
  tableId: string;
  seatIndex: number | null;
  stack: number | null;
  balanceCents: number | null;
  /** Recent table chat, oldest first (servers with chat support). */
  chatHistory?: TableChatMessage[];
}

export interface SeatAckError {
  ok: false;
  tableId?: string;
  error: { code: string; message: string };
}

export type SeatAck = SeatAckOk | SeatAckError;

/**
 * What an ack callback may actually receive: the `SeatAck` above, or an
 * older server's ad-hoc `{ ok?, code?, message?, error? }` (`error` possibly
 * a plain string). Older servers usually never call the ack at all.
 */
export type SeatAckWire =
  | SeatAck
  | {
      ok?: boolean;
      code?: string;
      message?: string;
      error?: { code?: string; message?: string } | string;
    };

export interface PlayerActionPayload {
  tableId: string;
  action: PokerActionName;
  /** only meaningful for RAISE — the total "raise to" amount, integer cents */
  amount?: number;
  /**
   * `turnSeq` of the state the player was looking at when they acted. The
   * server requires it: missing ⇒ `BAD_REQUEST`, not current ⇒ `STALE_ACTION`.
   * Optional in the type only so the app still talks to an older server.
   */
  turnSeq?: number;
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
  /** This winner's share of this pot, before rake. Cents. */
  amount: number;
  /** Σ `amount` over every pot this seat won this hand — render as "+X". Cents. */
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
  showdown: { seatIndex: number; evaluation: HandEvaluationWire }[];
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
  /** Awarded main + side pots with each winner's gross share (same as `state.pots`). Optional for older servers. */
  pots?: TablePot[];
  /** `Σ pots[].amount` — equals `result.potAwarded`. */
  totalPot?: number;
  /** table state immediately after the pot was awarded */
  state: PokerTableState;
}

export interface TableErrorPayload {
  tableId?: string;
  message: string;
  /** Machine-readable `TableErrorCode` (e.g. `SEAT_TAKEN`); absent for non-table errors like throttling — see `lib/errorCodes`. */
  code?: string;
}

/* -------------------------------------------------------------------------- */
/*  Turn loop / action clock (Sprint 13)                                       */
/* -------------------------------------------------------------------------- */

/** The seat to act. `deadline` is epoch ms (`now + Table.actionTime` seconds). */
export interface ActionPromptPayload {
  tableId: string;
  seatIndex: number;
  userId: string;
  deadline: number;
  /** Cents the prompted player must add to call (`0` → CHECK is free). */
  toCall: number;
  /** Id of this decision (`PokerTableState.turnSeq`). Absent on older servers. */
  turnSeq?: number;
  /**
   * The turn's full length in ms (action time + any time bank), so the bar
   * starts at the right fill after a reconnect. Optional — NOT sent by the
   * server yet; until then the client uses the table's `actionTime`.
   */
  totalMs?: number;
}

export type AutoAction = 'CHECK' | 'FOLD';

/** The server auto-acted for a seat that let its clock run out. */
export interface ActionTimeoutPayload {
  tableId: string;
  seatIndex: number;
  userId: string;
  autoAction: AutoAction;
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
 * The table was shut down: the owner deleted it (`DELETED`), or the server is
 * restarting (`SERVER_RESTART` — the table itself still exists and can be
 * reopened afterwards). Either way seated players have already been stood up
 * and cashed out to their club balance; every socket is removed from the room
 * right after this is sent.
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

/**
 * `server:clubTableUpdate` — live lobby: a table's occupancy changed. Same
 * numbers as `GET /api/clubs/:clubId/tables`. Sent only on an actual change.
 */
export interface ClubTableUpdatePayload {
  clubId: string;
  tableId: string;
  /** Occupied seats right now (players + bots). */
  seatedCount: number;
  maxSeats: number;
  /** A hand is being played right now. */
  handRunning: boolean;
}

/** `client:watchClub` / `client:unwatchClub`. */
export interface WatchClubPayload {
  clubId: string;
}

/** `client:watchClub` ack — a table not listed in `tables` is empty and idle. */
export type WatchClubAck =
  | { ok: true; clubId: string; tables: ClubTableUpdatePayload[] }
  | { ok: false; error: { code: string; message: string } };

/* -------------------------------------------------------------------------- */
/*  Table chat & emotes (Sprint 23)                                           */
/* -------------------------------------------------------------------------- */

/** Max characters in one `table:chat` message (server-enforced too). */
export const TABLE_CHAT_MAX_LEN = 200;

export const TABLE_EMOTES = [
  'thumbsup',
  'laugh',
  'angry',
  'cry',
  'fire',
  'shark',
  'clap',
  'gg',
] as const;
export type TableEmote = (typeof TABLE_EMOTES)[number];

/** `table:chat` client → server. */
export interface TableChatSendPayload {
  tableId: string;
  /** Trimmed, `1..TABLE_CHAT_MAX_LEN` chars. */
  text: string;
}

/** `table:chat` server → room; also the items of `chatHistory`. */
export interface TableChatMessage {
  id: string;
  /** Room the broadcast belongs to — listeners drop other tables' lines. */
  tableId?: string;
  userId: string;
  nickname: string;
  text: string;
  /** Epoch ms. */
  ts: number;
}

/** `table:emote` client → server. */
export interface TableEmoteSendPayload {
  tableId: string;
  emote: TableEmote;
}

/** `table:emote` server → room. */
export interface TableEmoteBroadcast {
  /** Room the broadcast belongs to — listeners drop other tables' emotes. */
  tableId?: string;
  userId: string;
  /** Sender's seat, or `null`/`-1` for a spectator (nothing to float over). */
  seatIndex: number | null;
  emote: TableEmote;
  /** Epoch ms. */
  ts: number;
}

/* -------------------------------------------------------------------------- */
/*  Rebuy / top-up (Sprint 24)                                                */
/* -------------------------------------------------------------------------- */

/** `table:rebuy` client → server. Seated players only. */
export interface TableRebuyPayload {
  tableId: string;
  /** Chips to add, cents — the stack may not exceed the table max buy-in. */
  amountCents: number;
}

/**
 * Ack for `table:rebuy` (same shape as `POST /api/tables/:tableId/rebuy`).
 * Applied now: `stackCents` / `balanceCents` after the top-up. Mid-hand: the
 * rebuy is `queued` and applied when the hand ends (no figures yet).
 * Failure codes: `BAD_AMOUNT`, `ABOVE_TABLE_MAX`, `INSUFFICIENT_FUNDS`, `HAND_IN_PROGRESS`.
 */
export type TableRebuyAck =
  | { ok: true; queued?: false; stackCents: number; balanceCents: number }
  | { ok: true; queued: true; stackCents?: number; balanceCents?: number }
  | { ok: false; error: { code: string; message: string } };

/** `table:autoRebuy` client → server. `targetCents` omitted → the table max buy-in. */
export interface TableAutoRebuyPayload {
  tableId: string;
  enabled: boolean;
  targetCents?: number;
}

export type TableAutoRebuyAck = { ok: true } | { ok: false; error: { code: string; message: string } };

/** What a rebuy / auto-rebuy ack callback may actually receive (lenient, like `SeatAckWire`). */
export type TableRebuyAckWire =
  | TableRebuyAck
  | {
      ok?: boolean;
      queued?: boolean;
      stackCents?: number;
      balanceCents?: number;
      code?: string;
      message?: string;
      error?: { code?: string; message?: string } | string;
    };

/** `table:rebuyFailed` server → the seat's own sockets: an auto-rebuy (or queued rebuy) couldn't be applied. */
export interface TableRebuyFailedPayload {
  tableId?: string;
  /** Human-readable reason (or a code such as `INSUFFICIENT_FUNDS`). */
  reason: string;
  code?: string;
}

/* -------------------------------------------------------------------------- */

/** Events the server sends to a client. */
export interface ServerToClientEvents {
  'server:welcome': (payload: ServerWelcomePayload) => void;
  'server:pong': (payload: PongPayload) => void;
  'server:tableStateUpdate': (state: PokerTableState) => void;
  'server:handResult': (payload: HandResultPayload) => void;
  'server:actionPrompt': (payload: ActionPromptPayload) => void;
  'server:actionTimeout': (payload: ActionTimeoutPayload) => void;
  'server:seatUpdate': (payload: SeatUpdatePayload) => void;
  'server:tableError': (payload: TableErrorPayload) => void;
  'server:tableClosed': (payload: TableClosedPayload) => void;
  'server:kicked': (payload: KickedPayload) => void;
  'server:clubTableUpdate': (payload: ClubTableUpdatePayload) => void;
  'table:chat': (payload: TableChatMessage) => void;
  'table:emote': (payload: TableEmoteBroadcast) => void;
  'table:rebuyFailed': (payload: TableRebuyFailedPayload) => void;
}

/** Events a client sends to the server. */
export interface ClientToServerEvents {
  'client:ping': (payload: PingPayload) => void;
  'client:joinTable': (payload: JoinTablePayload, ack?: (res: SeatAckWire) => void) => void;
  'client:leaveTable': (payload: LeaveTablePayload) => void;
  'client:playerAction': (payload: PlayerActionPayload) => void;
  'client:sitDown': (payload: SitDownPayload, ack?: (res: SeatAckWire) => void) => void;
  'client:standUp': (payload: TableRoomPayload) => void;
  'client:sitOut': (payload: TableRoomPayload) => void;
  /**
   * `missedBlinds` only matters when the seat owes missed blinds (audit E1):
   * `'POST'` = pay them at the next hand (big blind live, small blind dead),
   * `'WAIT'` = stay out until the big blind arrives. Omitted ⇒ keeps the
   * earlier choice (none yet ⇒ wait). May be re-sent to change the choice.
   */
  'client:sitIn': (payload: TableRoomPayload & { missedBlinds?: MissedBlindChoice }) => void;
  'client:resync': (payload: TableRoomPayload) => void;
  /** Subscribe to a club's live lobby (also auto-subscribed at connect). */
  'client:watchClub': (payload: WatchClubPayload, ack?: (res: WatchClubAck) => void) => void;
  'client:unwatchClub': (payload: WatchClubPayload) => void;
  'table:chat': (payload: TableChatSendPayload) => void;
  'table:emote': (payload: TableEmoteSendPayload) => void;
  'table:rebuy': (payload: TableRebuyPayload, ack?: (res: TableRebuyAckWire) => void) => void;
  'table:autoRebuy': (payload: TableAutoRebuyPayload, ack?: (res: TableRebuyAckWire) => void) => void;
}
