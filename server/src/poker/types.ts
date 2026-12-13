import type { Card } from './cards';

/**
 * Shared types for the NLH (No Limit Hold'em) hand state machine.
 */

/** Betting streets, in order. `SHOWDOWN` is terminal for the hand. */
export enum HandPhase {
  PRE_FLOP = 'PRE_FLOP',
  FLOP = 'FLOP',
  TURN = 'TURN',
  RIVER = 'RIVER',
  SHOWDOWN = 'SHOWDOWN',
}

/** The four actions a player can take on their turn. */
export enum PlayerActionType {
  FOLD = 'FOLD',
  CHECK = 'CHECK',
  CALL = 'CALL',
  RAISE = 'RAISE',
}

export enum SeatStatus {
  /** No player sitting here. */
  EMPTY = 'EMPTY',
  /** A player is seated but not dealt into the current hand. */
  SITTING_OUT = 'SITTING_OUT',
  /** In the current hand and still able to act. */
  ACTIVE = 'ACTIVE',
  /** Folded out of the current hand. */
  FOLDED = 'FOLDED',
  /** In the hand, but has no chips left to bet. */
  ALL_IN = 'ALL_IN',
}

/** See `Seat.missedBlindChoice`. */
export type MissedBlindChoice = 'POST' | 'WAIT';

export interface Seat {
  /** Fixed 0-based position at the table. */
  index: number;
  userId: string | null;
  /**
   * Public handle for display. The engine never sets this; the socket layer
   * stamps it on from the connected users before broadcasting.
   */
  nickname?: string;
  /**
   * The seated player's avatar (uploaded image URL, or null if they're on a
   * preset / haven't set one). The engine never sets this; the socket layer
   * stamps it on from `User.avatarUri` before broadcasting.
   */
  avatarUri?: string | null;
  /**
   * The seated player's preset avatar id, mutually exclusive with
   * `avatarUri`. The engine never sets this; the socket layer stamps it on
   * from `User.avatarDefaultId` before broadcasting.
   */
  avatarDefaultId?: string | null;
  /** Chips in front of the player (not yet in the pot). */
  stack: number;
  status: SeatStatus;
  /** 0 cards until dealt, then exactly 2 for the hand. */
  holeCards: Card[];
  /** Chips this player has put in on the *current* betting street. */
  committedThisStreet: number;
  /** Chips this player has put in across the *whole* hand (for future side pots). */
  committedThisHand: number;
  /**
   * Has this player acted since the last bet/raise (or since the street opened)?
   * The betting round closes once every ACTIVE seat has acted and matched the bet.
   */
  hasActedThisStreet: boolean;
  /**
   * The player kept their seat + stack but asked to be skipped from the next
   * hand (`client:sitOut`). Cleared by `client:sitIn` / standing up.
   */
  sittingOutNextHand?: boolean;
  /**
   * Missed blinds (audit E1). Set by the engine at a hand start when this
   * seat was not dealt in and a blind passed it: `missedBigBlind` when it sat
   * between the small and the big blind, `missedSmallBlind` when it sat
   * between the button and the small blind. A seat that owes blinds is not
   * dealt in again until it posts them or the big blind reaches it — see
   * `missedBlindChoice`. Kept across leaving and re-joining the table.
   */
  missedSmallBlind?: boolean;
  missedBigBlind?: boolean;
  /**
   * How a seat that owes missed blinds comes back (`client:sitIn`):
   * `'POST'` — dealt in at the next hand, big blind live + small blind dead
   * (never on the button / small blind: it waits for the button to pass);
   * `'WAIT'` or unset — stays out until it is the natural big blind. Unset
   * means the player has not been asked yet.
   */
  missedBlindChoice?: MissedBlindChoice;
  /**
   * Part of `committedThisHand` that was posted dead (a missed small blind):
   * it is in the pot but is not a bet — it is never matched, called or
   * returned as uncalled.
   */
  deadThisHand?: number;
  /**
   * Auto-rebuy is on for this seat (Sprint 24). The engine never sets this;
   * the socket layer stamps it on, and only the seat's own player receives it.
   */
  autoRebuy?: boolean;
  /**
   * Bust grace: epoch ms until which this 0-stack seat is held for a rebuy.
   * Stamped by the socket layer (public — the table shows a countdown).
   */
  bustGraceUntil?: number;
  /**
   * The player's last socket dropped and they haven't come back. Stamped by
   * the socket layer (public). During the reconnect grace they are still
   * dealt in and the action clock plays their turns; afterwards they sit out.
   */
  disconnected?: boolean;
  /** Reconnect grace: epoch ms at which a `disconnected` seat is sat out. Unset once it has. */
  disconnectGraceUntil?: number;
}

export interface HandResult {
  /** True when everyone else folded (no cards shown). */
  uncontested: boolean;
  /** Chips moved to the winner(s). 0 when a real showdown is left to the evaluator. */
  potAwarded: number;
  winnerSeatIndexes: number[];
}

/** One winner's share of one pot (see `TablePot.winners`). */
export interface TablePotWinner {
  seatIndex: number;
  /** The winner's user at the moment the hand was settled. */
  userId: string | null;
  /** This winner's share of this pot, in cents — **gross (pre-rake)**. */
  amount: number;
}

/**
 * One pot on the table — the main pot (`potIndex` 0) or a side pot (1+, in the
 * order they were built: lowest all-in level first). All cents.
 *
 * **Rake:** every amount here is gross (pre-rake) — rake is silent at the
 * table. `Σ winners[].amount === amount` exactly; a split is even, with odd
 * cents going one each to the winners clockwise from the seat left of the
 * button. What actually lands on a stack is the share minus that winner's part
 * of the rake, so read stacks from `seats[].stack` (or
 * `ShowdownWinnerPayload.finalStack`), never by adding `amount` to an old stack.
 */
export interface TablePot {
  potIndex: number;
  amount: number;
  /** Seats that can win this pot (ascending). */
  eligibleSeatIndexes: number[];
  /** User ids of those seats, same order as `eligibleSeatIndexes`. */
  eligiblePlayerIds: string[];
  /**
   * `null` while the hand is being played. Once it is settled: who won this
   * pot and each one's share, in odd-cent order (a fold win has one winner).
   */
  winners: TablePotWinner[] | null;
}

/** Every money field in the engine and on the socket is integer cents. */
export type MoneyUnit = 'CENTS';

export interface PokerTableConfig {
  tableId?: string;
  /** Blinds, in cents (like every engine amount — see `money.ts`). */
  smallBlind: number;
  bigBlind: number;
  /**
   * Ante per dealt-in player, in cents. Posted before the blinds, straight
   * into the pot (it is not part of the street bet). A stack smaller than the
   * ante goes all-in for what it has. Defaults to 0 (no ante).
   */
  ante?: number;
  /** Defaults to 6 (6-max NLH). */
  maxSeats?: number;
  /**
   * Hole cards dealt per player. Defaults to 2 (hold'em). The Omaha family
   * (PLO4/5/6) deals 4/5/6 — anything over 2 also switches showdown
   * evaluation to Omaha's "exactly 2 hole + exactly 3 board" rule.
   */
  holeCardsPerPlayer?: number;
  /**
   * Pot-limit betting: raise-to is capped at `currentBet + pot after calling`.
   * Defaults to `true` for the Omaha family (holeCardsPerPlayer > 2), `false`
   * for hold'em (no-limit).
   */
  potLimit?: boolean;
  /**
   * Rake in **basis points**, a whole number 0–10000 (the table's
   * `Table.feeBps`: 500 = 5%, 50 = 0.5%). Omitted ⇒ the engine's legacy
   * default (`DEFAULT_RAKE_BPS` = 5%).
   */
  rakeBps?: number;
  /**
   * Max rake per hand, in **cents** (the table's `Table.feeCapCents`). Omitted
   * ⇒ the legacy default cap (`RAKE_CAP_BIG_BLINDS` × bigBlind). `0` ⇒
   * explicitly uncapped — pass this through whenever the value comes from a
   * real `Table` row, never leave it `undefined` just because `feeCap` is 0.
   */
  rakeCap?: number;
  /**
   * `true` ⇒ the engine never auto-deals an all-in runout or auto-runs the
   * river showdown inside a player action: it parks the hand
   * (`awaitingAdvance`) and the caller times each step with
   * `continueRunout()`. Default `false` (instant, for scripts/tests).
   */
  pacedRunout?: boolean;
  /**
   * Deck order for each hand, replacing the default CSPRNG shuffle. **Tests
   * and replays only** — never set this from table config in production. Gets
   * a fresh ordered deck and must return all 52 cards; the engine deals from
   * the END of the returned array (`pop`).
   */
  shuffle?: (deck: Card[]) => Card[];
}

/**
 * A serialisable snapshot of the whole table — safe to emit over Socket.io.
 * Every money field (`pot`, `currentBet`, `minRaiseStep`, blinds, seat
 * `stack` / `committed*`, `lastHandResult.potAwarded`) is integer cents.
 */
export interface PokerTableState {
  tableId: string;
  /** Always `'CENTS'` — lets clients assert the unit they're rendering. */
  moneyUnit: MoneyUnit;
  phase: HandPhase;
  handNumber: number;
  handInProgress: boolean;
  /**
   * The hand is paused between streets of an all-in runout, or on the final
   * board before the pot is awarded. Nobody can act; live hands are face up.
   * The server continues it on a timer — see `TableController` pacing.
   */
  awaitingAdvance: boolean;
  /**
   * Every chip committed this hand, current-street bets included (0 once the
   * hand is settled). For display prefer `pots` / `totalPot`.
   */
  pot: number;
  /**
   * Main pot + side pots.
   *
   * - **Hand in progress:** built from every chip committed so far (current
   *   street included), `winners: null`. A new pot starts at each all-in
   *   level; a player still able to act is eligible for every pot, an all-in
   *   player only for the pots their stack reached, a folded player for none
   *   (their chips stay in). No all-in ⇒ exactly one pot.
   * - **Hand settled** (until the next deal): the pots as they were awarded,
   *   with `winners`. These are a record of the last hand, not chips still on
   *   the table (`pot` is 0).
   * - `[]` before the first hand.
   *
   * Amounts are gross — see `TablePot` for the rake rule.
   */
  pots: TablePot[];
  /**
   * Always exactly `Σ pots[].amount`. While betting is open this equals `pot`;
   * it is smaller by `uncalledBet.amount` when there is one.
   */
  totalPot: number;
  /**
   * The part of a bet nobody matched. Set while the hand is parked
   * (`awaitingAdvance`) — it is then excluded from `pots` and goes back to the
   * bettor, unraked, when the hand is settled — and after settlement (already
   * returned to the stack). `null` otherwise.
   */
  uncalledBet: { seatIndex: number; amount: number } | null;
  /** Highest amount committed by any player on the current street. */
  currentBet: number;
  /** Minimum full-raise increment right now (usually starts at bigBlind). */
  minRaiseStep: number;
  /** Pot-limit betting (PLO). */
  potLimit: boolean;
  /** Max legal "raise to" for the player to act (pot-limit only); `null` for no-limit or no actor. */
  maxRaiseTo: number | null;
  /**
   * Should the player to act be offered a bet / raise? `false` when nobody is
   * to act; when they may only call or fold — they already acted this street
   * and have since faced less than a full raise (a short all-in does not
   * reopen the betting; the engine REJECTS a raise here); when calling takes
   * their whole stack; or when every opponent is all-in (nothing to raise —
   * a RAISE sent anyway is only tolerated as an all-in call / over-shove).
   * Clients should hide the raise control when `false`. Optional only for
   * older snapshots — `PokerTable.getState()` always sets it.
   */
  canRaise?: boolean;
  /**
   * Smallest legal "raise to" for the player to act: the full minimum raise
   * (`currentBet + minRaiseStep`), or their all-in total when their stack is
   * smaller than that. `null` when `canRaise` is `false`. Never above the
   * player's all-in or (pot-limit) `maxRaiseTo`.
   */
  minRaiseTo?: number | null;
  smallBlind: number;
  bigBlind: number;
  /** 2 for hold'em; 4/5/6 for the Omaha family — tells clients how many hole
   *  cards to expect/render per seat. */
  holeCardsPerPlayer: number;
  dealerButtonPosition: number;
  /** Seat index whose turn it is, or -1 when no one is to act. */
  currentTurn: number;
  /**
   * Id of the current decision point: goes up every time a turn is handed
   * out (also when the same seat acts again). A client must send this number
   * back with `client:playerAction`; an action carrying any other number is
   * refused as `STALE_ACTION` (audit E2).
   */
  turnSeq: number;
  lastAggressorIndex: number | null;
  communityCards: Card[];
  seats: Seat[];
  lastHandResult: HandResult | null;
}
