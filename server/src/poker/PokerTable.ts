import { type Card, createDeck, secureShuffle } from './cards';
import {
  type AwardResult,
  awardPots,
  awardUncontested,
  calculateLivePots,
  findUncalledBet,
  type LivePotContributor,
  assertRakeBps,
  DEFAULT_RAKE_BPS,
} from './HandEvaluator';
import { type HandActionKind, type HandLog, streetOf } from './handLog';
import { assertCents } from './money';

/** A refused table action carrying a stable machine-readable `code`. */
export class PokerActionError extends Error {
  constructor(
    readonly code: 'RAISE_ABOVE_POT_LIMIT' | 'STALE_ACTION',
    message: string,
  ) {
    super(message);
    this.name = 'PokerActionError';
  }
}
import {
  HandPhase,
  type HandResult,
  type MissedBlindChoice,
  PlayerActionType,
  type PokerTableConfig,
  type PokerTableState,
  type Seat,
  SeatStatus,
  type TablePot,
} from './types';

/** Cards a full hand needs besides hole cards: 3 burns + 5 board. */
const BOARD_AND_BURNS = 8;

/**
 * Most players one 52-card deck can deal a complete hand to:
 * NLH 22, PLO4 11, PLO5 8, PLO6 7. More than this and the deck runs out
 * before the river (8-handed PLO6 = 48 hole + 3 burns + 5 board = 56).
 */
export function maxPlayersForDeck(holeCardsPerPlayer: number): number {
  return Math.floor((52 - BOARD_AND_BURNS) / holeCardsPerPlayer);
}

/** What `planDeal` decides for the next hand. */
interface DealPlan {
  /** Seats dealt in. */
  dealt: Set<number>;
  /** Ready seats that owe nothing but wait this hand for the button to pass. */
  held: Set<number>;
  /** Missed blinds are dropped this hand (too few players to dodge anyone). */
  forgiven: boolean;
  /** May be an empty seat, or a seat that is not dealt in (dead button). */
  button: number;
  /** Posts only when it is dealt in — otherwise the small blind is dead. */
  smallBlind: number;
  bigBlind: number;
}

/**
 * PokerTable — the state machine for a single hand: No Limit Hold'em or the
 * Omaha family (PLO4/5/6), selected via `PokerTableConfig.holeCardsPerPlayer`.
 *
 * Responsibilities (this iteration):
 *   • deck: build + cryptographically shuffle a 52-card deck, deal hole/board cards
 *   • state: pot, currentTurn, dealerButtonPosition, blinds, seats
 *   • phases: PRE_FLOP -> FLOP -> TURN -> RIVER -> SHOWDOWN
 *   • actions: FOLD / CHECK / CALL / RAISE, moving the action around the table
 *
 * Money: every amount (blinds, bets, pot, stacks, rake) is an integer number
 * of cents — see `money.ts`. Settlement (rake, side pots, splits) lives in
 * `HandEvaluator.awardPots` / `awardUncontested`.
 */
export class PokerTable {
  readonly tableId: string;
  readonly smallBlind: number;
  readonly bigBlind: number;
  /** Ante per dealt-in player, in cents; 0 = none. See `PokerTableConfig.ante`. */
  readonly ante: number;
  readonly maxSeats: number;
  /** 2 for hold'em; 4/5/6 for the Omaha family. See `PokerTableConfig`. */
  readonly holeCardsPerPlayer: number;
  /** Pot-limit betting (PLO by default — see `PokerTableConfig.potLimit`). */
  readonly potLimit: boolean;
  /** Rake in basis points (`Table.feeBps`, 500 = 5%). See `computeRake`. */
  readonly rakeBps: number;
  /** See `PokerTableConfig.pacedRunout`. */
  readonly pacedRunout: boolean;
  /** Max rake per hand, in cents (`Table.feeCap`); `0` ⇒ uncapped, `undefined` ⇒ legacy cap. */
  readonly rakeCap: number | undefined;

  /** Fixed-length array; one entry per physical seat. */
  readonly seats: Seat[];

  /** Total chips in the pot, kept live — every committed chip lands here at once. */
  pot = 0;
  /** Highest `committedThisStreet` on the current betting round. */
  currentBet = 0;
  phase: HandPhase = HandPhase.PRE_FLOP;
  communityCards: Card[] = [];
  /**
   * Seat index of the dealer button. With the dead button rule (audit E3) this
   * can be an empty seat, or one whose player is not in the hand.
   */
  dealerButtonPosition = -1;
  /**
   * Where the blinds of the current / last hand were (-1 before the first
   * hand). The next hand's positions follow from these — see `planDeal`. The
   * small blind seat may have posted nothing (dead small blind); heads-up it
   * is the button.
   */
  smallBlindPosition = -1;
  bigBlindPosition = -1;
  /** Seat index to act, or -1 when nobody is to act (between hands / run-out). */
  currentTurn = -1;
  /**
   * Increments every time a turn is handed out (see `giveTurn`). Identifies a
   * turn even when the same seat acts twice in a row — e.g. heads-up, the big
   * blind closes preflop and is also first to act on the flop. Never reset,
   * so it is unique for the table's lifetime; sent in every state and action
   * prompt, and echoed back by clients with each action (`playerAction`).
   */
  turnSeq = 0;
  lastAggressorIndex: number | null = null;
  handInProgress = false;
  handNumber = 0;
  lastHandResult: HandResult | null = null;
  /**
   * Full breakdown of the last showdown — per-pot winners and every contesting
   * player's evaluated hand. `null` between hands or when the pot was won
   * uncontested (see `lastHandResult`).
   */
  lastShowdown: AwardResult | null = null;
  /**
   * Money breakdown of the last finished hand — contested **or** uncontested
   * (unlike `lastShowdown`): per-pot gross/rake/net per winner, final stacks.
   * `null` between `startHand()` and the hand ending.
   */
  lastSettlement: AwardResult | null = null;
  /** Rake (cents) taken from the most recent completed hand (0 = none / fee off). */
  lastRake = 0;
  /**
   * The public pot breakdown of the last finished hand (gross amounts, winners
   * and their shares), frozen at settlement so it survives seats emptying
   * afterwards. `null` while a hand is in progress / before the first hand.
   */
  private settledPots: TablePot[] | null = null;
  /**
   * Chips committed this hand by players who then stood up mid-hand. Their
   * seat is wiped, but the chips stay in the pot as dead money and must still
   * be settled — see `AwardableTable.departedContributions`.
   */
  departedContributions: number[] = [];
  /**
   * Paced mode only (`pacedRunout`): the hand is waiting for the controller to
   * call `continueRunout()` — either to deal the next street of an all-in
   * runout, or (in `RIVER`) to go to showdown and award the pot. Nobody can
   * act meanwhile (`currentTurn === -1`); live hands are shown face up.
   */
  awaitingAdvance = false;
  /**
   * Hand history of the current / last hand (Sprint 24): start stacks + hole
   * cards at the deal, then every blind and action in order. Replaced at each
   * `startHand()`; read by the controller when the hand ends.
   */
  handLog: HandLog | null = null;

  /** Test/replay deck-order hook — see `PokerTableConfig.shuffle`. */
  private readonly shuffleDeck: (deck: Card[]) => Card[];
  private deck: Card[] = [];
  private burned: Card[] = [];
  /** Size of the last legal full raise — the minimum extra for the next raise. */
  private minRaiseStep: number;
  /**
   * Per seat index: `currentBet` right after that seat last acted on this
   * street. A seat that has already acted may raise again only once the bet
   * has grown by at least a full raise since then — see `bettingOpenFor`.
   */
  private betAtLastAction: number[] = [];
  /**
   * Missed blinds of players who stood up (audit E1), by user id — so leaving
   * and sitting back down is not a way around them. While the seat they left
   * stays empty it keeps collecting the blinds that pass it (`seatIndex`
   * becomes `null` once somebody else takes it). Applied in `sitDown`.
   */
  private departedBlinds = new Map<
    string,
    { seatIndex: number | null; small: boolean; big: boolean }
  >();

  constructor(config: PokerTableConfig) {
    if (config.smallBlind <= 0 || config.bigBlind <= 0) {
      throw new Error('blinds must be positive');
    }
    assertCents(config.smallBlind, 'smallBlind');
    assertCents(config.bigBlind, 'bigBlind');
    if (config.smallBlind > config.bigBlind) {
      throw new Error('smallBlind cannot exceed bigBlind');
    }
    if (config.ante !== undefined) assertCents(config.ante, 'ante');
    if (config.rakeBps !== undefined) assertRakeBps(config.rakeBps);
    if (config.rakeCap !== undefined) {
      assertCents(config.rakeCap, 'rakeCap');
    }
    if (
      config.holeCardsPerPlayer !== undefined &&
      ![2, 4, 5, 6].includes(config.holeCardsPerPlayer)
    ) {
      // 3 is not a game: more than 2 cards means Omaha rules, and Omaha needs
      // at least 4 — a 3-card table used to deal fine and then die at showdown.
      throw new Error('holeCardsPerPlayer must be 2 (hold\'em) or 4, 5, 6 (Omaha)');
    }

    this.tableId =
      config.tableId ?? `table_${Math.random().toString(36).slice(2, 10)}`;
    this.smallBlind = config.smallBlind;
    this.bigBlind = config.bigBlind;
    this.ante = config.ante ?? 0;
    this.maxSeats = config.maxSeats ?? 6;
    this.holeCardsPerPlayer = config.holeCardsPerPlayer ?? 2;
    this.potLimit = config.potLimit ?? this.holeCardsPerPlayer > 2;
    this.rakeBps = config.rakeBps ?? DEFAULT_RAKE_BPS;
    this.rakeCap = config.rakeCap;
    this.pacedRunout = config.pacedRunout ?? false;
    this.shuffleDeck = config.shuffle ?? secureShuffle;
    const deckLimit = maxPlayersForDeck(this.holeCardsPerPlayer);
    if (this.maxSeats > deckLimit) {
      throw new Error(
        `${this.maxSeats} seats cannot be dealt ${this.holeCardsPerPlayer} hole cards ` +
          `each from one deck (max ${deckLimit})`,
      );
    }
    this.minRaiseStep = config.bigBlind;

    this.seats = Array.from({ length: this.maxSeats }, (_unused, index) =>
      PokerTable.emptySeat(index),
    );
  }

  /**
   * The canonical "nobody here" seat shape — every field at its default.
   * Used both to build the table and whenever a player fully leaves, so a
   * vacated seat can never retain a stale field from before they left
   * (the "ghost seating" class of bug: a leaving player lingering as
   * `SITTING_OUT` instead of the seat becoming truly `EMPTY`).
   */
  private static emptySeat(index: number): Seat {
    return {
      index,
      userId: null,
      stack: 0,
      status: SeatStatus.EMPTY,
      holeCards: [],
      committedThisStreet: 0,
      committedThisHand: 0,
      hasActedThisStreet: false,
      sittingOutNextHand: false,
      missedSmallBlind: false,
      missedBigBlind: false,
      deadThisHand: 0,
    };
  }

  /* ---------------------------------------------------------------------- */
  /*  Seating                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Seat a player. If no hand is running they are immediately ready to play
   * (mirrors `setSittingOut`'s own idle-table behaviour); if a hand is mid-way
   * they wait it out as `SITTING_OUT` and get dealt in from the next
   * `startHand()`. Never left "stuck" sitting out once a hand can include them.
   */
  sitDown(userId: string, seatIndex: number, buyIn: number): void {
    const seat = this.seatAt(seatIndex);
    if (seat.status !== SeatStatus.EMPTY) {
      throw new Error(`seat ${seatIndex} is taken`);
    }
    if (this.seats.some((s) => s.userId === userId)) {
      throw new Error(`${userId} is already seated`);
    }
    if (buyIn <= 0) {
      throw new Error('buy-in must be positive');
    }
    assertCents(buyIn, 'buy-in');

    seat.userId = userId;
    seat.stack = buyIn;
    // Somebody who left this table owing blinds still owes them (E1). A
    // first-time player has no record and owes nothing.
    const owed = this.departedBlinds.get(userId);
    this.departedBlinds.delete(userId);
    seat.missedSmallBlind = owed?.small ?? false;
    seat.missedBigBlind = owed?.big ?? false;
    seat.status = this.handInProgress
      ? SeatStatus.SITTING_OUT
      : SeatStatus.ACTIVE;
  }

  /**
   * Remove a player. If they are mid-hand they are folded first, then the
   * seat is replaced wholesale with a fresh `emptySeat` — never left as a
   * half-cleared "sitting out" leftover.
   *
   * Mid-hand the chips they already put in stay in the pot as dead money, and
   * the hand is re-checked at once: if only one live player is left they win
   * it right here (also during a paced runout), so the caller must treat this
   * like `playerAction` — the hand may have ended inside the call.
   *
   * @returns the stack (cents) the player leaves with — cash out THIS, not a
   *   stack read beforehand: leaving a live hand can return chips nobody
   *   could have matched (see `refundUnmatchable`). `0` if they aren't seated.
   *
   * NOTE — a player who is ALL_IN and stands up also forfeits: their hand is
   * dead and their chips go to the remaining players. The engine cannot keep
   * their equity alive on its own (the seat, and with it the place to pay
   * winnings, is gone); callers that want an all-in player's hand to run to
   * showdown must defer the stand-up until `handInProgress` is false.
   */
  standUp(userId: string): number {
    const seat = this.seats.find((s) => s.userId === userId);
    if (!seat) return 0;

    const wasTheirTurn = this.currentTurn === seat.index;
    const wasLive =
      seat.status === SeatStatus.ACTIVE || seat.status === SeatStatus.ALL_IN;
    if (this.handInProgress && wasLive) this.refundUnmatchable(seat);
    if (this.handInProgress && seat.status === SeatStatus.ACTIVE) {
      seat.status = SeatStatus.FOLDED;
      seat.hasActedThisStreet = true;
    }
    const logged = this.handInProgress
      ? this.handLog?.players.find((p) => p.userId === userId)
      : undefined;
    if (logged) {
      // Leaving mid-hand forfeits it: log a fold, keep the stack they left with.
      if (wasLive) this.logAction(seat, 'FOLD', 0);
      logged.departedStackCents = seat.stack;
    }
    const committed = seat.committedThisHand;
    const dead = Math.min(seat.deadThisHand ?? 0, committed);
    if (this.handInProgress && committed > 0) {
      if (dead > 0) this.departedContributions.push(dead);
      if (committed > dead) this.departedContributions.push(committed - dead);
    }
    this.departedBlinds.set(userId, {
      seatIndex: seat.index,
      small: !!seat.missedSmallBlind,
      big: !!seat.missedBigBlind,
    });
    const finalStack = seat.stack;
    this.seats[seat.index] = PokerTable.emptySeat(seat.index);
    // A live hand just lost a player. If it was their turn the action moves
    // on; either way the hand must be re-checked — it may now be down to one
    // player (who wins at once, instead of being left to act against nobody)
    // or the betting round may have just closed.
    if (wasLive && this.handInProgress) this.progress(wasTheirTurn);
    return finalStack;
  }

  /**
   * A player leaving a live hand forfeits what they put in — but never more
   * than an opponent could ever have matched. Nobody can win more from a
   * player than their own stack covers, so the part of the leaver's chips
   * above the deepest remaining live opponent (`committedThisHand + stack`)
   * goes back to the leaver's stack, out of the pot; only the rest stays in
   * as dead money. (Shove 10,000 into a 200-chip stack and walk away: 9,800
   * comes back.) The bet to call drops with it, so nobody is asked to match
   * chips that are no longer there.
   */
  private refundUnmatchable(seat: Seat): void {
    const others = this.seats.filter(
      (s) =>
        s.index !== seat.index &&
        (s.status === SeatStatus.ACTIVE || s.status === SeatStatus.ALL_IN),
    );
    if (others.length === 0) return;
    const cap = Math.max(...others.map((s) => s.committedThisHand + s.stack));
    // A dead blind is not a bet: it stays in the pot whatever the others have.
    const refund = seat.committedThisHand - (seat.deadThisHand ?? 0) - cap;
    if (refund <= 0) return;
    seat.stack += refund;
    seat.committedThisHand -= refund;
    seat.committedThisStreet -= Math.min(refund, seat.committedThisStreet);
    this.pot -= refund;
    const top = Math.max(...this.seats.map((s) => s.committedThisStreet));
    if (top < this.currentBet) this.currentBet = top;
  }

  /**
   * Keep the seat + stack but skip (or resume) being dealt into hands. Takes
   * effect immediately when no hand is running; otherwise from the next hand.
   */
  setSittingOut(userId: string, sitOut: boolean): void {
    const seat = this.getSeatOf(userId);
    if (!seat || seat.userId === null) {
      throw new Error(`${userId} is not seated`);
    }
    seat.sittingOutNextHand = sitOut;
    if (!this.handInProgress) {
      // A seat that owes blinds stays out until `startHand` lets it in.
      seat.status =
        !sitOut && seat.stack > 0 && !owesBlinds(seat)
          ? SeatStatus.ACTIVE
          : SeatStatus.SITTING_OUT;
    }
  }

  /**
   * How a seat that owes missed blinds wants to come back — see
   * `Seat.missedBlindChoice`. No effect (and nothing stored) when it owes none.
   */
  setMissedBlindChoice(userId: string, choice: MissedBlindChoice): void {
    const seat = this.getSeatOf(userId);
    if (!seat || seat.userId === null) {
      throw new Error(`${userId} is not seated`);
    }
    if (owesBlinds(seat)) seat.missedBlindChoice = choice;
  }

  /** Chips (cents) this seat must post to come back now; 0 when it owes none. */
  missedBlindsOwed(userId: string): number {
    const seat = this.getSeatOf(userId);
    if (!seat) return 0;
    return (
      (seat.missedBigBlind ? this.bigBlind : 0) +
      (seat.missedSmallBlind ? this.smallBlind : 0)
    );
  }

  /** How many players the next `startHand()` would deal in. */
  dealableSeatCount(): number {
    return this.planDeal().dealt.size;
  }

  /**
   * Who is dealt into the next hand and where the button and blinds land.
   * Pure: changes nothing.
   *
   * Dead button (audit E3): the big blind moves forward one player every
   * hand and the rest follows from it — the small blind is the seat that was
   * the big blind, the button the seat that was the small blind, whether or
   * not anybody still plays there. So a player leaving can leave a dead small
   * blind (nobody posts it) or the button on an empty seat, but nobody skips
   * a big blind or pays it twice in a row.
   *
   *   • the big blind is the next seat after the last big blind that wants to
   *     play — also one that owes blinds (it just posts the big blind);
   *   • a seat strictly between the button and the small blind was not in the
   *     blinds' path last hand (new player, or one coming back): it waits one
   *     hand for the button to pass, free of charge (`held`);
   *   • with two players left it is heads-up: the one who is not the big blind
   *     is the button and posts the small blind (never a dead blind heads-up).
   *
   * Missed blinds (audit E1):
   *   • a funded seat that is not sitting out and owes no blinds plays;
   *   • a seat that owes blinds and chose to post plays — but never as the
   *     button or the small blind (it waits one more hand for the button to
   *     pass). As the natural big blind it just posts that;
   *   • a seat that owes blinds and waits plays only as the natural big blind;
   *   • with fewer than two other players there is nobody to dodge: everyone
   *     willing plays and the missed blinds are dropped (`forgiven`) —
   *     otherwise a table of two could never restart.
   */
  private planDeal(): DealPlan {
    const willing = this.seats.filter(
      (s) => s.userId !== null && s.stack > 0 && !s.sittingOutNextHand,
    );
    const square = willing.filter((s) => !owesBlinds(s));
    const forgiven = square.length < 2;
    // Seats that may take any position in the hand.
    const free = new Set((forgiven ? willing : square).map((s) => s.index));

    // First hand at this table (or not enough players): no blinds to follow.
    if (this.bigBlindPosition < 0 || willing.length < 2) {
      return { dealt: free, held: new Set(), forgiven, ...this.freshPositions(free) };
    }

    const n = this.seats.length;
    const lastSmall = this.smallBlindPosition;
    const lastBig = this.bigBlindPosition;
    const bigBlind = this.nextSeat(lastBig, (s) => willing.includes(s));
    const passedOver = (index: number): boolean => {
      const d = (index - lastSmall + n) % n;
      return d > 0 && d < (lastBig - lastSmall + n) % n;
    };

    const dealt = new Set([bigBlind]);
    for (const s of willing) {
      if (s.index === bigBlind || passedOver(s.index)) continue;
      const posts =
        s.missedBlindChoice === 'POST' &&
        s.index !== lastSmall &&
        s.index !== lastBig;
      if (free.has(s.index) || posts) dealt.add(s.index);
    }

    let button = lastSmall;
    let smallBlind = lastBig;
    if (dealt.size < 3) {
      // Heads-up: the big blind against one player who owes nothing — the one
      // already in, else the nearest one before the big blind.
      let other = [...dealt].find((i) => i !== bigBlind && free.has(i));
      for (let step = 1; other === undefined && step < n; step++) {
        const index = (bigBlind - step + n) % n;
        if (free.has(index)) other = index;
      }
      dealt.clear();
      dealt.add(bigBlind);
      if (other !== undefined) dealt.add(other);
      button = smallBlind = other ?? bigBlind;
    }
    const held = new Set([...free].filter((i) => !dealt.has(i)));
    return { dealt, held, forgiven, button, smallBlind, bigBlind };
  }

  /**
   * Button / blinds when there is no previous hand to follow: the button goes
   * to the first player (or the next one after wherever it stands).
   */
  private freshPositions(
    dealt: ReadonlySet<number>,
  ): { button: number; smallBlind: number; bigBlind: number } {
    const plays = (s: Seat): boolean => dealt.has(s.index);
    const button =
      this.dealerButtonPosition < 0
        ? this.seats.findIndex(plays)
        : this.nextSeat(this.dealerButtonPosition, plays);
    const first = this.nextSeat(button, plays);
    // Heads-up the button is the small blind.
    if (dealt.size <= 2) return { button, smallBlind: button, bigBlind: first };
    return { button, smallBlind: first, bigBlind: this.nextSeat(first, plays) };
  }

  /**
   * A hand is starting: every occupied seat that is not in it — and every
   * empty seat a player left behind — is charged the blind that passed it.
   */
  private markMissedBlinds(
    plan: DealPlan,
    last: { smallBlind: number; bigBlind: number },
  ): void {
    const n = this.seats.length;
    const between = (from: number, to: number, index: number): boolean => {
      const d = (index - from + n) % n;
      return d > 0 && d < (to - from + n) % n;
    };
    // Measured along the way the blinds moved since last hand: the small
    // blind from the last small blind's seat up to the last big blind's, the
    // big blind from there to the new one. (Normally that is exactly "button
    // → small blind → big blind"; heads-up the button is the small blind, so
    // the hand's own positions would not say who was passed.)
    const first = last.bigBlind < 0;
    const from = first ? plan.button : last.smallBlind;
    const mid = first ? plan.smallBlind : last.bigBlind;
    const missed = (index: number): { small: boolean; big: boolean } => ({
      // The small blind's own seat counts: sitting out (or leaving) on the
      // hand you would post it is a missed small blind — a dead one (E3).
      small:
        between(from, mid, index) || (index === mid && !plan.dealt.has(index)),
      big: between(mid, plan.bigBlind, index),
    });
    for (const seat of this.seats) {
      if (seat.userId === null || plan.dealt.has(seat.index)) continue;
      if (plan.held.has(seat.index)) continue; // made to wait — not its fault
      const m = missed(seat.index);
      if (m.small) seat.missedSmallBlind = true;
      if (m.big) seat.missedBigBlind = true;
    }
    for (const record of this.departedBlinds.values()) {
      if (record.seatIndex === null) continue;
      if (this.seats[record.seatIndex]?.userId != null) {
        record.seatIndex = null; // somebody else sits there now
        continue;
      }
      const m = missed(record.seatIndex);
      if (m.small) record.small = true;
      if (m.big) record.big = true;
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  Hand lifecycle                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Start a new hand: move the button, shuffle, deal hole cards, post blinds and
   * set the action on the first player. Returns the fresh state.
   */
  startHand(): PokerTableState {
    if (this.handInProgress) {
      throw new Error('a hand is already in progress');
    }

    // Everything is validated BEFORE any state is touched, so a refused start
    // leaves the table exactly as it was. Count the players who will really be
    // dealt in — a funded seat that asked to sit out is not one of them (it
    // used to be counted, and a table with a single willing player then died
    // half-way through posting blinds with the hand marked "in progress").
    const plan = this.planDeal();
    const dealtIn = this.seats.filter((s) => plan.dealt.has(s.index));
    if (dealtIn.length < 2) {
      throw new Error('need at least 2 funded players to start a hand');
    }
    // Belt-and-braces for the constructor check: never deal a hand the deck
    // can't finish (it would die mid-hand — see `advancePhase`).
    if (dealtIn.length > maxPlayersForDeck(this.holeCardsPerPlayer)) {
      throw new Error('too many players for one deck');
    }
    const deck = this.shuffleDeck(createDeck());
    if (deck.length !== 52 || new Set(deck.map((c) => `${c.rank}${c.suit}`)).size !== 52) {
      throw new Error('shuffle must return all 52 distinct cards');
    }

    // Reset table-level state.
    this.deck = deck;
    this.burned = [];
    this.communityCards = [];
    this.pot = 0;
    this.currentBet = 0;
    this.minRaiseStep = this.bigBlind;
    this.lastAggressorIndex = null;
    this.lastHandResult = null;
    this.lastShowdown = null;
    this.lastSettlement = null;
    this.lastRake = 0;
    this.settledPots = null;
    this.departedContributions = [];
    this.awaitingAdvance = false;
    this.betAtLastAction = [];
    this.phase = HandPhase.PRE_FLOP;

    // Reset every seat for the new hand.
    for (const seat of this.seats) {
      seat.holeCards = [];
      seat.committedThisStreet = 0;
      seat.committedThisHand = 0;
      seat.hasActedThisStreet = false;
      seat.deadThisHand = 0;
      if (plan.dealt.has(seat.index)) {
        seat.status = SeatStatus.ACTIVE;
      } else if (seat.userId !== null) {
        seat.status = SeatStatus.SITTING_OUT;
      } else {
        seat.status = SeatStatus.EMPTY;
      }
    }

    // Move the button and the blinds (dead button rule — see `planDeal`).
    const last = {
      smallBlind: this.smallBlindPosition,
      bigBlind: this.bigBlindPosition,
    };
    this.dealerButtonPosition = plan.button;
    this.smallBlindPosition = plan.smallBlind;
    this.bigBlindPosition = plan.bigBlind;
    this.markMissedBlinds(plan, last);

    this.handInProgress = true;
    this.handNumber += 1;

    this.dealHoleCards();
    this.handLog = {
      handNumber: this.handNumber,
      startedAt: new Date(),
      dealerSeat: this.dealerButtonPosition,
      smallBlindCents: this.smallBlind,
      bigBlindCents: this.bigBlind,
      players: this.seats
        .filter((s) => s.status === SeatStatus.ACTIVE && s.userId !== null)
        .map((s) => ({
          seatIndex: s.index,
          userId: s.userId!,
          startStackCents: s.stack,
          holeCards: s.holeCards.map((c) => ({ ...c })),
        })),
      actions: [],
    };
    this.postAntes();
    this.postBlinds(plan);

    // If the blinds alone left nobody with a decision (everyone all-in, or the
    // one player with chips has already matched the biggest all-in) there is
    // nothing to bet — run the board straight to showdown. A lone player who
    // still owes chips (e.g. the small blind facing an all-in big blind) keeps
    // the turn `postBlinds` gave them: they must get to call or fold.
    this.capBetForLoneActor();
    if (this.isBettingRoundComplete()) {
      if (this.pacedRunout) this.pauseForAdvance();
      else this.advancePhase();
    }

    return this.getState();
  }

  /* ---------------------------------------------------------------------- */
  /*  Player actions                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Apply an action for the player whose turn it is, then move the action on
   * (or advance the street / end the hand).
   *
   * @param userId  Must own the seat at `currentTurn`.
   * @param action  FOLD | CHECK | CALL | RAISE.
   * @param amount  Only for RAISE: the *total* chips this player will have in
   *                front of them on this street (i.e. the "raise to" amount),
   *                not the increment. Ignored for the other actions.
   * @param expectedTurnSeq  The `turnSeq` of the decision the caller is
   *                answering (audit E2). When given, the action is refused
   *                with `STALE_ACTION` unless that exact turn is still open —
   *                so a double tap or a delayed CALL can never land on a
   *                later, bigger bet. Omitted only by server-side callers
   *                (action clock, bots) that act on the live turn directly.
   * @returns the updated table state.
   */
  playerAction(
    userId: string,
    action: PlayerActionType,
    amount = 0,
    expectedTurnSeq?: number,
  ): PokerTableState {
    if (
      expectedTurnSeq !== undefined &&
      (!this.handInProgress || this.currentTurn < 0 || expectedTurnSeq !== this.turnSeq)
    ) {
      throw new PokerActionError(
        'STALE_ACTION',
        'that action was for an earlier decision — the table has moved on',
      );
    }
    if (!this.handInProgress) {
      throw new Error('no hand in progress');
    }
    if (this.currentTurn < 0) {
      throw new Error('no player is to act');
    }

    const seat = this.seatAt(this.currentTurn);
    if (seat.userId !== userId) {
      throw new Error(`it is not ${userId}'s turn to act`);
    }
    if (seat.status !== SeatStatus.ACTIVE) {
      throw new Error('this seat cannot act');
    }

    const committedBefore = seat.committedThisHand;
    const betBefore = this.currentBet;
    switch (action) {
      case PlayerActionType.FOLD:
        this.applyFold(seat);
        break;
      case PlayerActionType.CHECK:
        this.applyCheck(seat);
        break;
      case PlayerActionType.CALL:
        this.applyCall(seat);
        break;
      case PlayerActionType.RAISE:
        this.applyRaise(seat, amount);
        break;
      default:
        throw new Error(`unknown action: ${String(action)}`);
    }

    this.betAtLastAction[seat.index] = this.currentBet;

    const added = seat.committedThisHand - committedBefore;
    let kind: HandActionKind;
    if (action === PlayerActionType.FOLD) kind = 'FOLD';
    else if (added === 0) kind = 'CHECK';
    else if ((seat.status as SeatStatus) === SeatStatus.ALL_IN) kind = 'ALL_IN';
    else if (action === PlayerActionType.CALL) kind = 'CALL';
    else kind = betBefore === 0 ? 'BET' : 'RAISE';
    this.logAction(seat, kind, added);

    this.progress();
    return this.getState();
  }

  private applyFold(seat: Seat): void {
    seat.status = SeatStatus.FOLDED;
    seat.hasActedThisStreet = true;
  }

  private applyCheck(seat: Seat): void {
    if (this.currentBet - seat.committedThisStreet > 0) {
      throw new Error('cannot check while facing a bet — call, raise or fold');
    }
    seat.hasActedThisStreet = true;
  }

  private applyCall(seat: Seat): void {
    const owed = this.currentBet - seat.committedThisStreet;
    if (owed <= 0) {
      // Nothing to call — treat as a check.
      seat.hasActedThisStreet = true;
      return;
    }
    const paid = this.commitChips(seat, owed);
    seat.hasActedThisStreet = true;
    if (seat.stack === 0 && paid > 0) {
      seat.status = SeatStatus.ALL_IN;
    }
  }

  private applyRaise(seat: Seat, raiseTo: number): void {
    if (!Number.isSafeInteger(raiseTo) || raiseTo <= 0) {
      throw new Error('raise requires a positive whole number of cents');
    }
    if (raiseTo <= this.currentBet) {
      throw new Error(
        `raise must be greater than the current bet of ${this.currentBet}`,
      );
    }
    // A player who already acted and has since faced less than a full raise
    // (a short all-in) may only call or fold. A "raise" that cannot even cover
    // the call is just an all-in call, so it stays allowed.
    const owedNow = this.currentBet - seat.committedThisStreet;
    if (seat.stack > owedNow && !this.bettingOpenFor(seat)) {
      throw new Error(
        'cannot raise: the betting was not reopened (you face less than a full raise) — call or fold',
      );
    }

    let chipsNeeded = raiseTo - seat.committedThisStreet;
    let isAllIn = false;
    if (chipsNeeded >= seat.stack) {
      chipsNeeded = seat.stack; // can't put in more than you have
      isAllIn = true;
    }

    const newTotal = seat.committedThisStreet + chipsNeeded;

    // Pot-limit: the (stack-clamped) total may not exceed the pot-limit max, so
    // an all-in is only legal when the whole stack fits under the cap.
    if (this.potLimit) {
      const maxTo = this.maxRaiseTo();
      if (maxTo !== null && newTotal > maxTo) {
        throw new PokerActionError(
          'RAISE_ABOVE_POT_LIMIT',
          `pot-limit: maximum raise is to ${maxTo}`,
        );
      }
    }
    const raiseIncrement = newTotal - this.currentBet;
    const isFullRaise = raiseIncrement >= this.minRaiseStep;

    // A short all-in that doesn't clear a full raise is allowed, but it does not
    // re-open the betting for players who have already acted.
    if (!isFullRaise && !isAllIn) {
      throw new Error(
        `minimum raise is to ${this.currentBet + this.minRaiseStep}`,
      );
    }

    this.commitChips(seat, chipsNeeded);

    if (newTotal > this.currentBet) {
      if (isFullRaise) {
        this.minRaiseStep = raiseIncrement;
        // A genuine raise re-opens the action for everyone still in the hand.
        for (const other of this.seats) {
          if (other.index !== seat.index && other.status === SeatStatus.ACTIVE) {
            other.hasActedThisStreet = false;
          }
        }
      }
      this.currentBet = newTotal;
      this.lastAggressorIndex = seat.index;
    }

    seat.hasActedThisStreet = true;
    seat.status = isAllIn ? SeatStatus.ALL_IN : SeatStatus.ACTIVE;
  }

  /* ---------------------------------------------------------------------- */
  /*  Progression: move the action / advance the street / end the hand      */
  /* ---------------------------------------------------------------------- */

  /**
   * @param moveTurn `false` when the seat that just changed was NOT the one to
   *   act (a player stood up out of turn): the hand is re-checked for an
   *   uncontested win / a closed round, but the action stays where it is.
   */
  private progress(moveTurn = true): void {
    // 1. Only one player left with a live hand -> they win it uncontested.
    const contesting = this.seats.filter(
      (s) => s.status === SeatStatus.ACTIVE || s.status === SeatStatus.ALL_IN,
    );
    if (contesting.length <= 1) {
      this.awaitingAdvance = false;
      this.finishHandUncontested(contesting[0] ?? null);
      return;
    }
    // Parked for a paced runout: nothing to bet, `continueRunout()` drives it.
    if (this.awaitingAdvance) return;
    this.capBetForLoneActor();

    // 2. Betting round finished -> next street (or showdown). In paced mode
    //    the river showdown and every all-in runout street wait for the
    //    controller (`continueRunout`) so clients get a visible beat.
    if (this.isBettingRoundComplete()) {
      if (
        this.pacedRunout &&
        (this.phase === HandPhase.RIVER || this.countActable() < 2)
      ) {
        this.pauseForAdvance();
      } else {
        this.advancePhase();
      }
      return;
    }

    // 3. Otherwise hand the action to the next player who can still act.
    if (!moveTurn) return;
    const actable = this.seats.filter((s) => s.status === SeatStatus.ACTIVE);
    if (actable.length === 1) {
      // Lone remaining bettor still owes a decision (e.g. call/fold an all-in).
      this.giveTurn(actable[0]!.index);
      return;
    }
    this.giveTurn(
      this.nextSeat(this.currentTurn, (s) => s.status === SeatStatus.ACTIVE),
    );
  }

  /**
   * A betting round is done when every seat that can still act has acted since
   * the last aggression *and* has matched the current bet. All-in and folded
   * seats don't count — they can't act.
   */
  private isBettingRoundComplete(): boolean {
    const contenders = this.seats.filter((s) => s.status === SeatStatus.ACTIVE);
    if (contenders.length === 0) return true;
    if (contenders.length === 1) {
      // Everyone else is all-in: the lone player has a decision only while
      // they still owe chips. Once matched there is nobody left to bet with.
      return contenders[0]!.committedThisStreet >= this.currentBet;
    }
    return contenders.every(
      (s) =>
        s.hasActedThisStreet && s.committedThisStreet === this.currentBet,
    );
  }

  /**
   * When exactly one player can still act, the most they can ever be asked to
   * match is the biggest bet actually in front of a live opponent. That can be
   * less than `currentBet` when a blind was posted short (the big blind is
   * all-in for 60 of 100: heads-up, the small blind owes 10, not 50) or when
   * the bettor has since left the table.
   */
  private capBetForLoneActor(): void {
    if (this.countActable() !== 1) return;
    const biggest = this.seats.reduce(
      (max, s) =>
        s.status === SeatStatus.ACTIVE || s.status === SeatStatus.ALL_IN
          ? Math.max(max, s.committedThisStreet)
          : max,
      0,
    );
    if (biggest < this.currentBet) this.currentBet = biggest;
  }

  /**
   * Progress the hand to the next phase, dealing the appropriate community
   * cards. Normally called automatically when a betting round closes, but it is
   * public so a controller/test can drive the state machine directly.
   */
  advancePhase(): void {
    if (!this.handInProgress) {
      throw new Error('no hand in progress');
    }
    // All-or-nothing: make sure the next street can actually be dealt before
    // touching any state. Previously the street's `hasActedThisStreet` flags
    // were reset *before* the burn, so a failed deal left the round "reopened"
    // on the same street — everyone checked again, forever.
    const needed =
      this.phase === HandPhase.PRE_FLOP
        ? 4
        : this.phase === HandPhase.FLOP || this.phase === HandPhase.TURN
          ? 2
          : 0;
    if (this.deck.length < needed) {
      throw new Error(
        `deck exhausted: need ${needed} cards for the next street, ${this.deck.length} left`,
      );
    }
    this.awaitingAdvance = false;

    switch (this.phase) {
      case HandPhase.PRE_FLOP:
        this.resetStreet();
        this.burnCard();
        this.dealCommunity(3); // the flop
        this.phase = HandPhase.FLOP;
        break;
      case HandPhase.FLOP:
        this.resetStreet();
        this.burnCard();
        this.dealCommunity(1); // the turn
        this.phase = HandPhase.TURN;
        break;
      case HandPhase.TURN:
        this.resetStreet();
        this.burnCard();
        this.dealCommunity(1); // the river
        this.phase = HandPhase.RIVER;
        break;
      case HandPhase.RIVER:
        this.goToShowdown();
        return;
      case HandPhase.SHOWDOWN:
        throw new Error('hand is already at showdown');
      default:
        throw new Error(`unexpected phase: ${String(this.phase)}`);
    }

    this.openBettingRound();

    // If nobody can act (everyone still in is all-in) keep dealing streets
    // until the board is complete. The RIVER branch of this same switch turns
    // the final recursion into a showdown, so this terminates. Paced mode
    // stops after each street instead and lets the controller time the next.
    if (this.currentTurn === -1) {
      if (this.pacedRunout) this.pauseForAdvance();
      else this.advancePhase();
    }
  }

  /**
   * Paced mode: resume a hand parked in `awaitingAdvance` — deal the next
   * runout street, or (from `RIVER`) run the showdown and award the pot. If
   * players left during the pause and only one live hand remains, it's won
   * uncontested instead. No-op when nothing is pending.
   */
  continueRunout(): void {
    if (!this.handInProgress || !this.awaitingAdvance) return;
    const contesting = this.seats.filter(
      (s) => s.status === SeatStatus.ACTIVE || s.status === SeatStatus.ALL_IN,
    );
    if (contesting.length <= 1) {
      this.awaitingAdvance = false;
      this.finishHandUncontested(contesting[0] ?? null);
      return;
    }
    this.advancePhase();
  }

  /** Park the hand with nobody to act until `continueRunout()`. */
  private pauseForAdvance(): void {
    this.resetStreet(); // street bets are gathered into the pot now
    this.currentBet = 0;
    this.currentTurn = -1;
    this.awaitingAdvance = true;
  }

  /** Clear per-street betting bookkeeping (chips are already in the pot). */
  private resetStreet(): void {
    for (const seat of this.seats) {
      seat.committedThisStreet = 0;
      seat.hasActedThisStreet = false;
    }
  }

  /** Open a fresh betting round on a new street. */
  private openBettingRound(): void {
    this.currentBet = 0;
    this.minRaiseStep = this.bigBlind;
    this.lastAggressorIndex = null;

    // First to act post-flop is the first ACTIVE seat clockwise from the button.
    const order = this.activeOrderFromButton();
    this.giveTurn(order.length >= 2 ? order[0]! : -1);
  }

  /** Hand the action to `seatIndex` (or nobody, -1) as a brand-new turn. */
  private giveTurn(seatIndex: number): void {
    this.currentTurn = seatIndex;
    if (seatIndex >= 0) this.turnSeq += 1;
  }

  private goToShowdown(): void {
    this.resetStreet();
    this.phase = HandPhase.SHOWDOWN;
    this.currentTurn = -1;
    this.handInProgress = false;
    // Evaluate every remaining hand, take rake, split into main + side pots and
    // pay out. `awardPots` mutates seat stacks, zeroes `this.pot`, and sets
    // `this.lastHandResult`.
    this.lastShowdown = awardPots(this);
    this.lastSettlement = this.lastShowdown;
    this.lastRake = this.lastShowdown.rake;
    this.settledPots = this.freezeSettledPots(this.lastSettlement);
  }

  /** `AwardResult` → the public per-pot breakdown (gross shares, user ids). */
  private freezeSettledPots(settlement: AwardResult): TablePot[] {
    const userIdOf = (seatIndex: number): string | null =>
      this.seats[seatIndex]?.userId ?? null;
    return settlement.awards.map((award) => ({
      potIndex: award.potIndex,
      amount: award.amount,
      eligibleSeatIndexes: [...award.eligibleSeatIndexes],
      eligiblePlayerIds: playerIds(award.eligibleSeatIndexes, userIdOf),
      winners: award.perWinner.map((w) => ({
        seatIndex: w.seatIndex,
        userId: userIdOf(w.seatIndex),
        amount: w.gross,
      })),
    }));
  }

  /**
   * Main + side pots for the wire — see `PokerTableState.pots`. Live while a
   * hand is being played, the frozen settlement afterwards.
   */
  private potBreakdown(): Pick<PokerTableState, 'pots' | 'totalPot' | 'uncalledBet'> {
    if (!this.handInProgress) {
      const pots = (this.settledPots ?? []).map((p) => ({
        ...p,
        eligibleSeatIndexes: [...p.eligibleSeatIndexes],
        eligiblePlayerIds: [...p.eligiblePlayerIds],
        winners: p.winners?.map((w) => ({ ...w })) ?? null,
      }));
      const returned = this.lastSettlement?.uncalledReturned;
      return {
        pots,
        totalPot: sumPots(pots),
        uncalledBet: returned ? { ...returned } : null,
      };
    }

    const contributors: LivePotContributor[] = [
      ...this.seats
        .filter(
          (s) =>
            s.committedThisHand > 0 ||
            (s.holeCards.length > 0 &&
              (s.status === SeatStatus.ACTIVE || s.status === SeatStatus.ALL_IN)),
        )
        .map((s) => ({
          seatIndex: s.index,
          contributed: s.committedThisHand - (s.deadThisHand ?? 0),
          eligible:
            s.holeCards.length > 0 &&
            (s.status === SeatStatus.ACTIVE || s.status === SeatStatus.ALL_IN),
          allIn: s.status === SeatStatus.ALL_IN,
        })),
      // Dead money: left by players who stood up, or posted as a missed blind.
      ...[
        ...this.departedContributions,
        ...this.seats.map((s) => s.deadThisHand ?? 0).filter((c) => c > 0),
      ].map((contributed, i) => ({
        seatIndex: -1 - i,
        contributed,
        eligible: false,
        allIn: false,
      })),
    ];

    // Betting is over while the hand is parked, so an unmatched bet can no
    // longer be called: it is not part of any pot (settlement returns it).
    const uncalledBet = this.awaitingAdvance ? findUncalledBet(contributors) : null;
    if (uncalledBet) {
      contributors.find((c) => c.seatIndex === uncalledBet.seatIndex)!.contributed -=
        uncalledBet.amount;
    }

    const userIdOf = (seatIndex: number): string | null =>
      this.seats[seatIndex]?.userId ?? null;
    const pots: TablePot[] = calculateLivePots(contributors).map((pot, potIndex) => ({
      potIndex,
      amount: pot.amount,
      eligibleSeatIndexes: pot.eligibleSeatIndexes,
      eligiblePlayerIds: playerIds(pot.eligibleSeatIndexes, userIdOf),
      winners: null,
    }));
    return { pots, totalPot: sumPots(pots), uncalledBet };
  }

  private finishHandUncontested(winner: Seat | null): void {
    this.resetStreet();
    this.phase = HandPhase.SHOWDOWN;
    this.currentTurn = -1;
    this.handInProgress = false;
    this.lastShowdown = null;
    if (!winner) {
      // Nobody left to pay (can't happen through normal play) — dead pot.
      this.pot = 0;
      this.lastRake = 0;
      this.lastSettlement = null;
      this.settledPots = null;
      this.lastHandResult = {
        uncontested: true,
        potAwarded: 0,
        winnerSeatIndexes: [],
      };
      return;
    }
    // Uncalled bet back first, then rake the pot — unless it ended before the
    // flop (no flop, no drop). Sets `lastHandResult`, zeroes the pot.
    this.lastSettlement = awardUncontested(this);
    this.lastRake = this.lastSettlement.rake;
    this.settledPots = this.freezeSettledPots(this.lastSettlement);
  }

  /* ---------------------------------------------------------------------- */
  /*  Dealing helpers                                                       */
  /* ---------------------------------------------------------------------- */

  private dealHoleCards(): void {
    const order = this.activeOrderFromButton();
    // `holeCardsPerPlayer` each (2 for hold'em, 4/5/6 for Omaha), dealt one at
    // a time, starting left of the button.
    for (let round = 0; round < this.holeCardsPerPlayer; round++) {
      for (const index of order) {
        this.seatAt(index).holeCards.push(this.drawCard());
      }
    }
  }

  private postBlinds(plan: DealPlan): void {
    const headsUp = plan.dealt.size === 2;
    const bigBlindIndex = plan.bigBlind;

    // Heads-up the button posts the small blind and acts first pre-flop. With
    // more players the small blind can be dead: its player is gone (E3).
    if (plan.dealt.has(plan.smallBlind)) {
      this.postBlind(plan.smallBlind, this.smallBlind, 'POST_SB');
    }
    this.postBlind(bigBlindIndex, this.bigBlind, 'POST_BB');
    this.settleMissedBlinds(bigBlindIndex, plan.forgiven);

    this.currentBet = this.bigBlind;
    this.minRaiseStep = this.bigBlind;
    this.lastAggressorIndex = bigBlindIndex;

    // First to act pre-flop: UTG (left of the big blind), or the button heads-up.
    this.giveTurn(
      headsUp
        ? this.dealerButtonPosition
        : this.nextSeat(bigBlindIndex, (s) => s.status === SeatStatus.ACTIVE),
    );
  }

  /**
   * Everyone dealt into this hand is square with the blinds again (E1). A
   * returning seat that is not the big blind pays what it missed first: the
   * big blind live (a bet in front of it — it may still check or raise when
   * the action gets there), the small blind dead (straight into the pot).
   */
  private settleMissedBlinds(bigBlindIndex: number, forgiven: boolean): void {
    for (const seat of this.seats) {
      if (seat.holeCards.length === 0) continue; // not in this hand
      const live = seat.missedBigBlind ? this.bigBlind : 0;
      const dead = seat.missedSmallBlind ? this.smallBlind : 0;
      seat.missedBigBlind = false;
      seat.missedSmallBlind = false;
      seat.missedBlindChoice = undefined;
      if (forgiven || seat.index === bigBlindIndex) continue;
      if (live > 0) this.postBlind(seat.index, live, 'POST_BB');
      if (dead > 0 && seat.stack > 0) {
        const paid = Math.min(dead, seat.stack);
        seat.stack -= paid;
        seat.committedThisHand += paid;
        seat.deadThisHand = paid;
        this.pot += paid;
        this.logAction(seat, 'POST_SB', paid);
        if (seat.stack === 0) seat.status = SeatStatus.ALL_IN;
      }
    }
  }

  /**
   * Every dealt-in player antes, before the blinds, clockwise from the seat
   * left of the button. The ante goes straight into the pot and into the
   * player's hand total (`committedThisHand`) — so it counts toward the pots
   * that player can win — but not into the street bet: the blinds and calls
   * are on top of it. A stack smaller than the ante goes all-in for what it
   * has (and then posts no blind). Integer cents; nothing is rounded.
   */
  private postAntes(): void {
    if (this.ante <= 0) return;
    for (const seat of this.activeOrderFromButton().map((i) => this.seatAt(i))) {
      const paid = Math.min(this.ante, seat.stack);
      if (paid <= 0) continue;
      seat.stack -= paid;
      seat.committedThisHand += paid;
      this.pot += paid;
      this.logAction(seat, 'POST_ANTE', paid);
      if (seat.stack === 0) seat.status = SeatStatus.ALL_IN;
    }
  }

  private postBlind(
    seatIndex: number,
    blind: number,
    kind: 'POST_SB' | 'POST_BB',
  ): void {
    const seat = this.seatAt(seatIndex);
    // All-in on the ante: nothing left to post.
    if (seat.stack === 0) return;
    const paid = this.commitChips(seat, blind);
    this.logAction(seat, kind, paid);
    if (seat.stack === 0) {
      seat.status = SeatStatus.ALL_IN;
    }
    // Blinds are "live" — the SB/BB still owe an action, so hasActedThisStreet
    // stays false.
  }

  /** Append one entry to the current hand's log (no-op between hands). */
  private logAction(seat: Seat, type: HandActionKind, amountCents: number): void {
    const log = this.handLog;
    if (!log || !this.handInProgress) return;
    log.actions.push({
      seq: log.actions.length,
      street: streetOf(this.phase),
      userId: seat.userId,
      seatIndex: seat.index,
      type,
      amountCents,
      totalBetCents: seat.committedThisStreet,
      potAfterCents: this.pot,
    });
  }

  private drawCard(): Card {
    const card = this.deck.pop();
    if (!card) {
      throw new Error('deck is empty');
    }
    return card;
  }

  private burnCard(): void {
    this.burned.push(this.drawCard());
  }

  private dealCommunity(count: number): void {
    for (let i = 0; i < count; i++) {
      this.communityCards.push(this.drawCard());
    }
  }

  /**
   * Move `amount` chips (capped at the player's stack) from a seat's stack into
   * the pot. Returns the amount actually moved.
   */
  private commitChips(seat: Seat, amount: number): number {
    const paid = Math.max(0, Math.min(amount, seat.stack));
    seat.stack -= paid;
    seat.committedThisStreet += paid;
    seat.committedThisHand += paid;
    this.pot += paid;
    return paid;
  }

  /* ---------------------------------------------------------------------- */
  /*  Seat navigation                                                       */
  /* ---------------------------------------------------------------------- */

  /**
   * Seat indexes with status ACTIVE, in clockwise order starting from the seat
   * immediately left of the button. Drives blind posting, dealing and
   * first-to-act.
   */
  private activeOrderFromButton(): number[] {
    const order: number[] = [];
    let cursor = this.dealerButtonPosition;
    for (let i = 0; i < this.seats.length; i++) {
      cursor = this.nextSeat(cursor, (s) => s.status === SeatStatus.ACTIVE);
      if (cursor === -1 || order.includes(cursor)) break;
      order.push(cursor);
    }
    return order;
  }

  /** Next seat clockwise from `from` matching `predicate`, or -1 if none. */
  private nextSeat(from: number, predicate: (seat: Seat) => boolean): number {
    const n = this.seats.length;
    for (let step = 1; step <= n; step++) {
      const index = (from + step + n) % n;
      const seat = this.seats[index];
      if (seat && predicate(seat)) return index;
    }
    return -1;
  }

  private countActable(): number {
    return this.seats.reduce(
      (count, s) => (s.status === SeatStatus.ACTIVE ? count + 1 : count),
      0,
    );
  }

  private seatAt(index: number): Seat {
    const seat = this.seats[index];
    if (!seat) {
      throw new RangeError(`no seat at index ${index}`);
    }
    return seat;
  }

  /* ---------------------------------------------------------------------- */
  /*  Read helpers                                                          */
  /* ---------------------------------------------------------------------- */

  getSeatOf(userId: string): Seat | undefined {
    return this.seats.find((s) => s.userId === userId);
  }

  /** Chips the given player must put in to call the current bet. */
  amountToCall(userId: string): number {
    const seat = this.getSeatOf(userId);
    if (!seat) return 0;
    return Math.max(0, this.currentBet - seat.committedThisStreet);
  }

  /**
   * The minimum legal "raise to" amount right now — `currentBet` plus the size
   * of the last full raise (or `bigBlind` if the street hasn't seen one yet).
   * Mirrors the bound `applyRaise` enforces; exposed so callers (e.g. the mock
   * player AI) can size a raise without duplicating that rule.
   */
  minRaiseTo(): number {
    return this.currentBet + this.minRaiseStep;
  }

  /**
   * The maximum legal "raise to" for the player to act under pot-limit rules:
   * `currentBet` + the pot after that player calls (`pot + amountToCall`).
   * `null` for no-limit tables, or when no one is to act.
   */
  maxRaiseTo(): number | null {
    if (!this.potLimit || this.currentTurn < 0) return null;
    const seat = this.seats[this.currentTurn];
    if (!seat) return null;
    const owed = Math.max(0, this.currentBet - seat.committedThisStreet);
    return this.currentBet + this.pot + owed;
  }

  /**
   * Has the betting been (re)opened for `seat`? Always for a seat that has
   * not acted yet this street. A seat that HAS acted may raise again only if
   * the bet has since grown by at least one full raise — a short all-in (less
   * than a full raise) does not reopen the betting, though several short
   * all-ins that add up to a full raise do. Otherwise: call or fold only.
   */
  private bettingOpenFor(seat: Seat): boolean {
    if (!seat.hasActedThisStreet) return true;
    const facedSince = this.currentBet - (this.betAtLastAction[seat.index] ?? 0);
    return facedSince >= this.minRaiseStep;
  }

  /**
   * Should the player to act be offered a bet / raise right now? `false` when:
   *   • nobody is to act;
   *   • the betting is not open to them (`bettingOpenFor`) — the engine
   *     REJECTS a raise here;
   *   • calling already takes their whole stack, or every opponent still in
   *     the hand is all-in. A RAISE sent anyway is tolerated for older
   *     clients (it can only act as an all-in call / an over-shove whose
   *     unmatched part is returned), but there is nothing to raise;
   *   • (pot-limit) no legal size fits under the pot cap.
   */
  canRaise(): boolean {
    if (!this.handInProgress || this.currentTurn < 0) return false;
    const seat = this.seats[this.currentTurn];
    if (!seat || seat.status !== SeatStatus.ACTIVE) return false;
    const owed = Math.max(0, this.currentBet - seat.committedThisStreet);
    if (seat.stack <= owed) return false;
    const opponentCanAct = this.seats.some(
      (s) => s.index !== seat.index && s.status === SeatStatus.ACTIVE,
    );
    if (!opponentCanAct) return false;
    if (!this.bettingOpenFor(seat)) return false;
    if (this.potLimit) {
      const allInTo = seat.committedThisStreet + seat.stack;
      const smallest = Math.min(this.minRaiseTo(), allInTo);
      if (smallest > this.currentBet + this.pot + owed) return false;
    }
    return true;
  }

  /**
   * Smallest legal "raise to" for the player to act — the full minimum raise
   * (`minRaiseTo()`), or their all-in total when their stack is smaller than
   * that. `null` when they cannot raise at all (`canRaise()` is false).
   */
  minRaiseToForActor(): number | null {
    if (!this.canRaise()) return null;
    const seat = this.seats[this.currentTurn]!;
    return Math.min(this.minRaiseTo(), seat.committedThisStreet + seat.stack);
  }

  /** A deep-ish, serialisable snapshot of the table. */
  getState(): PokerTableState {
    return {
      tableId: this.tableId,
      moneyUnit: 'CENTS',
      phase: this.phase,
      handNumber: this.handNumber,
      handInProgress: this.handInProgress,
      awaitingAdvance: this.awaitingAdvance,
      pot: this.pot,
      ...this.potBreakdown(),
      currentBet: this.currentBet,
      minRaiseStep: this.minRaiseStep,
      potLimit: this.potLimit,
      maxRaiseTo: this.maxRaiseTo(),
      canRaise: this.canRaise(),
      minRaiseTo: this.minRaiseToForActor(),
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      holeCardsPerPlayer: this.holeCardsPerPlayer,
      dealerButtonPosition: this.dealerButtonPosition,
      currentTurn: this.currentTurn,
      turnSeq: this.turnSeq,
      lastAggressorIndex: this.lastAggressorIndex,
      communityCards: this.communityCards.map((c) => ({ ...c })),
      seats: this.seats.map((seat) => ({
        ...seat,
        holeCards: seat.holeCards.map((c) => ({ ...c })),
      })),
      lastHandResult: this.lastHandResult
        ? {
            ...this.lastHandResult,
            winnerSeatIndexes: [...this.lastHandResult.winnerSeatIndexes],
          }
        : null,
    };
  }
}

function owesBlinds(seat: Seat): boolean {
  return !!(seat.missedSmallBlind || seat.missedBigBlind);
}

function sumPots(pots: readonly TablePot[]): number {
  return pots.reduce((sum, p) => sum + p.amount, 0);
}

function playerIds(
  seatIndexes: readonly number[],
  userIdOf: (seatIndex: number) => string | null,
): string[] {
  return seatIndexes.map(userIdOf).filter((id): id is string => id !== null);
}
