/**
 * Property / differential fuzz of the poker engine.
 *
 * Plays tens of thousands of random hands (seeded — a failure prints the seed,
 * the table, the hand and the last operations, and reproduces exactly) and
 * checks the engine after EVERY operation against `Model` below: a small,
 * independent re-statement of the rules that shares no code with the engine.
 * Showdown winners come from the brute-force reference evaluator in
 * `engineTestKit.ts`.
 *
 *   FUZZ_HANDS=200000 npm --prefix server run test:unit   # bigger run
 *   FUZZ_SEED=12345   npm --prefix server run test:unit   # another / a failing seed
 *
 * Covered: 2–9 players; NLH and PLO4/5/6 (table size capped by the deck);
 * very short / odd-cent / deep stacks; legal actions and illegal ones (which
 * must throw and change nothing); sit-out toggles; stand-ups at any moment
 * (on the clock, out of turn, all-in, folded, during a paced runout);
 * sit-downs mid-hand; rebuys; rake off / on with every cap mode; both
 * `pacedRunout` modes.
 */
import { describe, expect, it } from 'vitest';

import {
  type Card,
  HandPhase,
  maxPlayersForDeck,
  PlayerActionType,
  PokerTable,
  SeatStatus,
} from '../../src/poker';
import {
  type BlindSpots,
  deadButtonDeal,
  forgiveMissedBlinds,
  mulberry32,
  refBestHoldem,
  refBestOmaha,
  refCompare,
  seededShuffle,
} from './engineTestKit';

const HANDS = Math.max(1, Number(process.env.FUZZ_HANDS ?? 30_000));
const SEED = Number(process.env.FUZZ_SEED ?? 20_261_209);
const HANDS_PER_TABLE = 40;
const MAX_STEPS_PER_HAND = 600;

/* -------------------------------------------------------------------------- */
/*  The model                                                                 */
/* -------------------------------------------------------------------------- */

type MStatus = 'EMPTY' | 'OUT' | 'ACTIVE' | 'FOLDED' | 'ALL_IN';
const PHASES = [
  HandPhase.PRE_FLOP,
  HandPhase.FLOP,
  HandPhase.TURN,
  HandPhase.RIVER,
  HandPhase.SHOWDOWN,
] as const;
const BOARD_CARDS = [0, 3, 4, 5];

interface MSeat {
  userId: string | null;
  stack: number;
  status: MStatus;
  street: number;
  hand: number;
  acted: boolean;
  sitOutNext: boolean;
  /** The bet level right after this seat last acted on the street. */
  betAtLast: number;
}

interface MPot {
  amount: number;
  eligible: number[];
}

interface MSettlement {
  showdown: boolean;
  uncalled: { seatIndex: number; amount: number } | null;
  pots: MPot[];
  potTotal: number;
  rake: number;
  /** Per pot, in odd-cent order. */
  shares: { seatIndex: number; gross: number; net: number }[][];
}

interface ModelConfig {
  seats: number;
  sb: number;
  bb: number;
  /** Ante per dealt-in player (cents), posted before the blinds; 0 = none. */
  ante: number;
  potLimit: boolean;
  paced: boolean;
  rakeBps: number;
  /** `undefined` ⇒ 3 big blinds, `0` ⇒ uncapped. */
  rakeCap: number | undefined;
}

const emptySeat = (): MSeat => ({
  userId: null,
  stack: 0,
  status: 'EMPTY',
  street: 0,
  hand: 0,
  acted: false,
  sitOutNext: false,
  betAtLast: 0,
});

class Model {
  readonly seats: MSeat[];
  button = -1;
  /** Where the blinds were last hand, and how many players this hand dealt in. */
  blinds: BlindSpots | null = null;
  dealtIn = 0;
  inHand = false;
  phase = 0;
  currentBet = 0;
  minStep: number;
  turn = -1;
  awaiting = false;
  pot = 0;
  dead: number[] = [];
  /** Stacks carried away by players who stood up. */
  left = 0;
  rakeTaken = 0;
  boughtIn = 0;
  /** Set when a hand has just ended and still has to be paid out. */
  pending: { showdown: boolean } | null = null;
  committedThisHand = 0;
  /** Stand-ups that got unmatchable chips back / the stack the last leaver took. */
  refunds = 0;
  /** Antes posted this hand / players put all-in by an ante (whole run). */
  handAntes = 0;
  handAnteAllIns = 0;
  lastLeftWith = 0;

  constructor(readonly cfg: ModelConfig) {
    this.seats = Array.from({ length: cfg.seats }, emptySeat);
    this.minStep = cfg.bb;
  }

  /* -- helpers -- */
  private is(i: number, ...statuses: MStatus[]): boolean {
    return statuses.includes(this.seats[i]!.status);
  }
  actives(): number[] {
    return this.seats.flatMap((s, i) => (s.status === 'ACTIVE' ? [i] : []));
  }
  live(): number[] {
    return this.seats.flatMap((s, i) => (s.status === 'ACTIVE' || s.status === 'ALL_IN' ? [i] : []));
  }
  private nextActive(from: number): number {
    const n = this.seats.length;
    for (let step = 1; step <= n; step++) {
      const i = (((from + step) % n) + n) % n;
      if (this.is(i, 'ACTIVE')) return i;
    }
    return -1;
  }
  /** Active seats clockwise, starting left of the button. */
  private orderFromButton(): number[] {
    const n = this.seats.length;
    const out: number[] = [];
    for (let step = 1; step <= n; step++) {
      const i = (this.button + step) % n;
      if (this.is(i, 'ACTIVE')) out.push(i);
    }
    return out;
  }
  seatOf(userId: string): number {
    return this.seats.findIndex((s) => s.userId === userId);
  }
  owed(i: number): number {
    return Math.max(0, this.currentBet - this.seats[i]!.street);
  }
  private commit(i: number, amount: number): number {
    const s = this.seats[i]!;
    const paid = Math.min(amount, s.stack);
    s.stack -= paid;
    s.street += paid;
    s.hand += paid;
    this.pot += paid;
    this.committedThisHand += paid;
    return paid;
  }

  /* -- seating -- */
  sitDown(userId: string, i: number, amount: number): void {
    const s = this.seats[i]!;
    s.userId = userId;
    s.stack = amount;
    s.status = this.inHand ? 'OUT' : 'ACTIVE';
    this.boughtIn += amount;
  }
  setSitOut(userId: string, flag: boolean): void {
    const s = this.seats[this.seatOf(userId)]!;
    s.sitOutNext = flag;
    if (!this.inHand) s.status = !flag && s.stack > 0 ? 'ACTIVE' : 'OUT';
  }
  rebuy(userId: string, amount: number): void {
    this.seats[this.seatOf(userId)]!.stack += amount;
    this.boughtIn += amount;
  }
  dealtInCount(): number {
    return this.seats.filter((s) => s.userId !== null && s.stack > 0 && !s.sitOutNext).length;
  }
  standUp(userId: string): void {
    const i = this.seatOf(userId);
    const s = this.seats[i]!;
    const wasTurn = this.turn === i;
    const wasLive = s.status === 'ACTIVE' || s.status === 'ALL_IN';
    if (this.inHand && wasLive) {
      // Chips no remaining live opponent could ever match come back to the leaver.
      const reach = this.live().filter((o) => o !== i).map((o) => this.seats[o]!.hand + this.seats[o]!.stack);
      const refund = reach.length > 0 ? Math.max(0, s.hand - Math.max(...reach)) : 0;
      if (refund > 0) {
        s.stack += refund;
        s.hand -= refund;
        s.street -= Math.min(refund, s.street);
        this.pot -= refund;
        this.refunds += 1;
        this.currentBet = Math.min(this.currentBet, Math.max(...this.seats.map((o) => o.street)));
      }
    }
    this.lastLeftWith = s.stack;
    this.left += s.stack;
    if (this.inHand && s.hand > 0) this.dead.push(s.hand);
    this.seats[i] = emptySeat();
    if (this.inHand && wasLive) this.resolve(wasTurn);
  }

  /* -- hand flow -- */
  startHand(): void {
    for (const s of this.seats) {
      s.street = 0;
      s.hand = 0;
      s.acted = false;
      s.betAtLast = 0;
      s.status = s.userId === null ? 'EMPTY' : s.stack > 0 && !s.sitOutNext ? 'ACTIVE' : 'OUT';
    }
    this.pot = 0;
    this.dead = [];
    this.committedThisHand = 0;
    this.awaiting = false;
    this.pending = null;
    this.phase = 0;
    // Dead button rule (E3): the blinds follow last hand's blinds; a seat
    // between the button and the small blind waits this hand out.
    const deal = deadButtonDeal(this.seats.length, this.actives(), this.blinds);
    for (const i of this.actives()) if (!deal.dealt.includes(i)) this.seats[i]!.status = 'OUT';
    this.blinds = { button: deal.button, smallBlind: deal.smallBlind, bigBlind: deal.bigBlind };
    this.button = deal.button;
    this.dealtIn = deal.dealt.length;
    this.inHand = true;

    const headsUp = deal.dealt.length === 2;
    const sb = deal.smallBlind;
    const bb = deal.bigBlind;
    // Antes first: into the pot and the hand total, never the street bet. A
    // stack smaller than the ante is all-in for what it has (and posts no blind).
    this.handAntes = 0;
    this.handAnteAllIns = 0;
    if (this.cfg.ante > 0) {
      for (const i of this.orderFromButton()) {
        const s = this.seats[i]!;
        const paid = Math.min(this.cfg.ante, s.stack);
        s.stack -= paid;
        s.hand += paid;
        this.pot += paid;
        this.committedThisHand += paid;
        this.handAntes += paid;
        if (s.stack === 0) {
          s.status = 'ALL_IN';
          this.handAnteAllIns += 1;
        }
      }
    }
    for (const [i, blind] of [
      [sb, this.cfg.sb],
      [bb, this.cfg.bb],
    ] as const) {
      if (!this.is(i, 'ACTIVE')) continue; // dead small blind: its player is gone
      this.commit(i, blind);
      if (this.seats[i]!.stack === 0) this.seats[i]!.status = 'ALL_IN';
    }
    this.currentBet = this.cfg.bb;
    this.minStep = this.cfg.bb;
    this.turn = headsUp ? this.button : this.nextActive(bb);

    this.capForLoneActor();
    if (this.roundComplete()) {
      if (this.cfg.paced) this.pause();
      else this.advance();
    }
  }

  private capForLoneActor(): void {
    if (this.actives().length !== 1) return;
    const biggest = Math.max(...this.live().map((i) => this.seats[i]!.street));
    this.currentBet = Math.min(this.currentBet, biggest);
  }

  private roundComplete(): boolean {
    const a = this.actives();
    if (a.length === 0) return true;
    if (a.length === 1) return this.seats[a[0]!]!.street >= this.currentBet;
    return a.every((i) => this.seats[i]!.acted && this.seats[i]!.street === this.currentBet);
  }

  private resolve(moveTurn: boolean): void {
    if (this.live().length <= 1) {
      this.awaiting = false;
      this.finish(false);
      return;
    }
    if (this.awaiting) return;
    this.capForLoneActor();
    const a = this.actives();
    if (this.roundComplete()) {
      if (this.cfg.paced && (this.phase === 3 || a.length < 2)) this.pause();
      else this.advance();
      return;
    }
    if (!moveTurn) return;
    this.turn = a.length === 1 ? a[0]! : this.nextActive(this.turn);
  }

  private resetStreet(): void {
    for (const s of this.seats) {
      s.street = 0;
      s.acted = false;
    }
  }

  private pause(): void {
    this.resetStreet();
    this.currentBet = 0;
    this.turn = -1;
    this.awaiting = true;
  }

  private advance(): void {
    this.awaiting = false;
    if (this.phase === 3) {
      this.finish(true);
      return;
    }
    this.resetStreet();
    this.phase += 1;
    this.currentBet = 0;
    this.minStep = this.cfg.bb;
    const order = this.orderFromButton();
    this.turn = order.length >= 2 ? order[0]! : -1;
    if (this.turn === -1) {
      if (this.cfg.paced) this.pause();
      else this.advance();
    }
  }

  continueRunout(): void {
    if (!this.inHand || !this.awaiting) return;
    this.advance();
  }

  private finish(showdown: boolean): void {
    this.resetStreet();
    this.inHand = false;
    this.turn = -1;
    this.pending = { showdown };
    if (showdown) this.phase = 4;
    else this.uncontestedAt = this.phase;
    this.phase = 4;
  }
  /** Street the hand was on when it ended without a showdown. */
  uncontestedAt = 0;

  /* -- actions -- */
  bettingOpenFor(i: number): boolean {
    const s = this.seats[i]!;
    return !s.acted || this.currentBet - s.betAtLast >= this.minStep;
  }
  potCap(i: number): number {
    return this.currentBet + this.pot + this.owed(i);
  }
  canRaise(): boolean {
    if (!this.inHand || this.turn < 0) return false;
    const i = this.turn;
    const s = this.seats[i]!;
    if (s.stack <= this.owed(i)) return false;
    if (this.actives().length < 2) return false;
    if (!this.bettingOpenFor(i)) return false;
    return this.raiseRange(i) !== null;
  }
  /** Legal raise-to window for seat `i`, ignoring the "betting open" rule. */
  raiseRange(i: number): { lo: number; hi: number } | null {
    const s = this.seats[i]!;
    if (s.stack <= this.owed(i)) return null;
    const allInTo = s.street + s.stack;
    const lo = Math.min(this.currentBet + this.minStep, allInTo);
    const hi = this.cfg.potLimit ? Math.min(allInTo, this.potCap(i)) : allInTo;
    return lo <= hi ? { lo, hi } : null;
  }

  act(action: PlayerActionType, raiseTo = 0): void {
    const i = this.turn;
    const s = this.seats[i]!;
    if (action === PlayerActionType.FOLD) {
      s.status = 'FOLDED';
      s.acted = true;
    } else if (action === PlayerActionType.CHECK) {
      s.acted = true;
    } else if (action === PlayerActionType.CALL) {
      const owed = this.owed(i);
      if (owed > 0) {
        this.commit(i, owed);
        if (s.stack === 0) s.status = 'ALL_IN';
      }
      s.acted = true;
    } else {
      const want = raiseTo - s.street;
      const allIn = want >= s.stack;
      this.commit(i, want);
      const total = s.street;
      if (total > this.currentBet) {
        const increment = total - this.currentBet;
        if (increment >= this.minStep) {
          this.minStep = increment;
          for (const o of this.seats) if (o !== s && o.status === 'ACTIVE') o.acted = false;
        }
        this.currentBet = total;
      }
      s.acted = true;
      s.status = allIn ? 'ALL_IN' : 'ACTIVE';
    }
    s.betAtLast = this.currentBet;
    this.resolve(true);
  }

  /* -- settlement -- */
  settle(boardCards: number, rankOf: (seatIndex: number) => number[]): MSettlement {
    const { showdown } = this.pending!;
    this.pending = null;
    const n = this.seats.length;
    const live = this.live();
    const stakes = [
      ...this.seats.flatMap((s, i) =>
        s.hand > 0 || live.includes(i) ? [{ seat: i, amount: s.hand, live: live.includes(i) }] : [],
      ),
      ...this.dead.map((amount) => ({ seat: -1, amount, live: false })),
    ];

    // An unmatched top bet goes back to a bettor who is still in the hand.
    let uncalled: MSettlement['uncalled'] = null;
    const sorted = [...stakes].sort((a, b) => b.amount - a.amount);
    const top = sorted[0];
    const second = sorted[1]?.amount ?? 0;
    if (top && top.live && top.amount > second) {
      uncalled = { seatIndex: top.seat, amount: top.amount - second };
      top.amount = second;
      this.seats[top.seat]!.stack += uncalled.amount;
    }

    // One pot per distinct stake of a live player; dead chips fall into the
    // pot whose level covers them, anything above the top live stake into the last.
    const total = stakes.reduce((sum, s) => sum + s.amount, 0);
    const levels = [...new Set(stakes.filter((s) => s.live && s.amount > 0).map((s) => s.amount))].sort(
      (a, b) => a - b,
    );
    const pots: MPot[] = [];
    let prev = 0;
    for (const level of levels) {
      pots.push({
        amount: stakes.reduce((sum, s) => sum + Math.min(s.amount, level) - Math.min(s.amount, prev), 0),
        eligible: stakes.filter((s) => s.live && s.amount >= level).map((s) => s.seat).sort((a, b) => a - b),
      });
      prev = level;
    }
    if (pots.length === 0) {
      if (total > 0) pots.push({ amount: total, eligible: [...live] });
    } else {
      pots[pots.length - 1]!.amount += stakes.reduce((sum, s) => sum + Math.max(0, s.amount - prev), 0);
    }
    const potTotal = pots.reduce((sum, p) => sum + p.amount, 0);
    if (potTotal !== total) throw new Error(`model: pots ${potTotal} ≠ stakes ${total}`);

    // Rake: a percentage of the whole pot, rounded down, capped; none before a flop.
    let rake = 0;
    if (boardCards >= 3 && this.cfg.rakeBps > 0) {
      rake = Math.floor((potTotal * this.cfg.rakeBps) / 10_000);
      const cap = this.cfg.rakeCap === undefined ? 3 * this.cfg.bb : this.cfg.rakeCap;
      if (cap > 0) rake = Math.min(rake, cap);
      rake = Math.min(rake, potTotal);
    }
    const potRake = pots.map((p) => (potTotal > 0 ? Math.floor((rake * p.amount) / potTotal) : 0));
    let spare = rake - potRake.reduce((a, b) => a + b, 0);
    while (spare > 0) {
      const i = potRake.findIndex((r, idx) => r < pots[idx]!.amount);
      potRake[i]! += 1;
      spare -= 1;
    }

    const clockwise = (seat: number): number => (seat - this.button - 1 + n) % n;
    const split = (amount: number, ways: number): number[] =>
      Array.from({ length: ways }, (_, k) => Math.floor(amount / ways) + (k < amount % ways ? 1 : 0));
    const shares = pots.map((pot, p) => {
      let winners = pot.eligible;
      if (showdown) {
        const ranks = pot.eligible.map((seat) => ({ seat, rank: rankOf(seat) }));
        const best = ranks.reduce((a, b) => (refCompare(b.rank, a.rank) > 0 ? b : a)).rank;
        winners = ranks.filter((r) => refCompare(r.rank, best) === 0).map((r) => r.seat);
      }
      const ordered = [...winners].sort((a, b) => clockwise(a) - clockwise(b));
      const gross = split(pot.amount, ordered.length);
      const net = split(pot.amount - potRake[p]!, ordered.length);
      return ordered.map((seatIndex, k) => {
        this.seats[seatIndex]!.stack += net[k]!;
        return { seatIndex, gross: gross[k]!, net: net[k]! };
      });
    });

    this.pot = 0;
    this.rakeTaken += rake;
    return { showdown, uncalled, pots, potTotal, rake, shares };
  }
}

/* -------------------------------------------------------------------------- */
/*  Engine ⇄ model comparison                                                 */
/* -------------------------------------------------------------------------- */

const STATUS: Record<MStatus, SeatStatus> = {
  EMPTY: SeatStatus.EMPTY,
  OUT: SeatStatus.SITTING_OUT,
  ACTIVE: SeatStatus.ACTIVE,
  FOLDED: SeatStatus.FOLDED,
  ALL_IN: SeatStatus.ALL_IN,
};

function fail(message: string): never {
  throw new Error(message);
}
function same(what: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) fail(`${what}: engine ${String(actual)} ≠ expected ${String(expected)}`);
}

const cardKey = (c: Card): string => `${c.rank}${c.suit}`;

/** Compare every observable engine value with the model + check the invariants. */
function compare(t: PokerTable, m: Model, holeCount: number): void {
  const s = t.getState();
  same('handInProgress', s.handInProgress, m.inHand);
  same('awaitingAdvance', s.awaitingAdvance, m.awaiting);
  same('phase', s.phase, PHASES[m.phase]);
  same('pot', s.pot, m.pot);
  same('currentTurn', s.currentTurn, m.turn);
  same('button', s.dealerButtonPosition, m.button);

  let stacks = 0;
  s.seats.forEach((seat, i) => {
    const ms = m.seats[i]!;
    same(`seat ${i} userId`, seat.userId, ms.userId);
    same(`seat ${i} stack`, seat.stack, ms.stack);
    same(`seat ${i} status`, seat.status, STATUS[ms.status]);
    same(`seat ${i} committedThisStreet`, seat.committedThisStreet, ms.street);
    same(`seat ${i} committedThisHand`, seat.committedThisHand, ms.hand);
    if (m.inHand && ms.status === 'ACTIVE') same(`seat ${i} hasActed`, seat.hasActedThisStreet, ms.acted);
    if (!Number.isSafeInteger(seat.stack) || seat.stack < 0) fail(`seat ${i} stack ${seat.stack}`);
    if (seat.committedThisStreet < 0 || seat.committedThisHand < seat.committedThisStreet) {
      fail(`seat ${i} commitments ${seat.committedThisStreet}/${seat.committedThisHand}`);
    }
    stacks += seat.stack;
  });

  // Every chip ever bought in is on a stack, in the pot, gone with a leaver, or raked.
  same('chip conservation', stacks + s.pot + m.left + m.rakeTaken, m.boughtIn);
  if (!Number.isSafeInteger(s.pot) || s.pot < 0) fail(`pot ${s.pot}`);

  // The public pot breakdown always adds up, and only live seats are eligible.
  same('totalPot = Σ pots', s.totalPot, s.pots.reduce((sum, p) => sum + p.amount, 0));
  for (const pot of s.pots) {
    if (pot.amount <= 0) fail(`empty pot ${pot.potIndex}`);
    same(`pot ${pot.potIndex} index`, pot.potIndex, s.pots.indexOf(pot));
  }

  if (!m.inHand) {
    same('canRaise (no hand)', s.canRaise, false);
    same('minRaiseTo (no hand)', s.minRaiseTo, null);
    return;
  }

  same('currentBet', s.currentBet, m.currentBet);
  same('minRaiseStep', s.minRaiseStep, m.minStep);
  same('board cards', s.communityCards.length, BOARD_CARDS[m.phase]);
  same('Σ pots + uncalled = pot', s.totalPot + (s.uncalledBet?.amount ?? 0), s.pot);
  if (s.uncalledBet && !s.awaitingAdvance) fail('uncalledBet shown while betting is open');
  const live = new Set(m.live());
  for (const pot of s.pots) {
    for (const seat of pot.eligibleSeatIndexes) {
      if (!live.has(seat)) fail(`pot ${pot.potIndex}: seat ${seat} is eligible but not live`);
    }
  }
  if (s.pots.length > 0) {
    // Every live seat that has matched the lowest all-in can win the main pot.
    const reach = Math.min(...[...live].map((i) => m.seats[i]!.hand));
    for (const i of live) {
      const ms = m.seats[i]!;
      const inMain = s.pots[0]!.eligibleSeatIndexes.includes(i);
      if (!inMain && (ms.status === 'ACTIVE' || ms.hand >= reach) && ms.hand > 0) {
        fail(`seat ${i} is live but not eligible for the main pot`);
      }
    }
  }

  // Cards: everyone dealt in holds exactly N, nothing is duplicated.
  const seen = new Set<string>();
  for (const c of s.communityCards) seen.add(cardKey(c));
  let cardCount = s.communityCards.length;
  s.seats.forEach((seat, i) => {
    const dealt = ['ACTIVE', 'ALL_IN', 'FOLDED'].includes(m.seats[i]!.status);
    same(`seat ${i} hole cards`, seat.holeCards.length, dealt ? holeCount : 0);
    for (const c of seat.holeCards) seen.add(cardKey(c));
    cardCount += seat.holeCards.length;
  });
  same('duplicate cards', seen.size, cardCount);

  // Whose turn.
  if (m.turn >= 0) {
    const ms = m.seats[m.turn]!;
    same('turn seat is ACTIVE', ms.status, 'ACTIVE');
    if (ms.acted && ms.street === m.currentBet && m.actives().length > 1) {
      fail(`seat ${m.turn} has the turn but already acted and owes nothing`);
    }
    same('amountToCall', t.amountToCall(ms.userId!), m.owed(m.turn));
  } else if (!m.awaiting) {
    fail('hand in progress, nobody to act, and not parked');
  }

  // Raise window.
  same('canRaise', s.canRaise, m.canRaise());
  same('canRaise()', t.canRaise(), m.canRaise());
  const range = m.turn >= 0 ? m.raiseRange(m.turn) : null;
  same('minRaiseTo', s.minRaiseTo, m.canRaise() ? range!.lo : null);
  same('maxRaiseTo', s.maxRaiseTo, m.cfg.potLimit && m.turn >= 0 ? m.potCap(m.turn) : null);
  if (s.canRaise) {
    const actor = s.seats[s.currentTurn]!;
    const allInTo = actor.committedThisStreet + actor.stack;
    if (s.minRaiseTo! <= s.currentBet) fail(`minRaiseTo ${s.minRaiseTo} ≤ currentBet ${s.currentBet}`);
    if (s.minRaiseTo! > allInTo) fail(`minRaiseTo ${s.minRaiseTo} > all-in ${allInTo}`);
    if (s.maxRaiseTo !== null && s.minRaiseTo! > s.maxRaiseTo) {
      fail(`minRaiseTo ${s.minRaiseTo} > maxRaiseTo ${s.maxRaiseTo}`);
    }
  }
}

/** A hand just ended: pay it out in the model and compare the engine's settlement. */
function compareSettlement(
  t: PokerTable,
  m: Model,
  holeCards: Map<number, Card[]>,
  omaha: boolean,
  stats: Stats,
): void {
  const board = t.communityCards;
  const showdown = m.pending!.showdown;
  if (showdown) same('showdown board', board.length, 5);
  else same('uncontested board', board.length, BOARD_CARDS[Math.min(m.uncontestedAt, 3)]);

  const rankCache = new Map<number, number[]>();
  const rankOf = (seat: number): number[] => {
    let rank = rankCache.get(seat);
    if (!rank) {
      const hole = holeCards.get(seat) ?? fail(`no hole cards recorded for seat ${seat}`);
      rank = omaha ? refBestOmaha(hole, board) : refBestHoldem(hole, board);
      rankCache.set(seat, rank);
    }
    return rank;
  };
  const expected = m.settle(board.length, rankOf);
  const actual = t.lastSettlement ?? fail('hand ended without a settlement');

  same('settlement: uncalled', JSON.stringify(actual.uncalledReturned), JSON.stringify(expected.uncalled));
  same('settlement: potTotal', actual.potTotal, expected.potTotal);
  same('settlement: rake', actual.rake, expected.rake);
  same('lastRake', t.lastRake, expected.rake);
  same('settlement: pot count', actual.awards.length, expected.pots.length);
  expected.pots.forEach((pot, p) => {
    const award = actual.awards[p]!;
    same(`pot ${p} amount`, award.amount, pot.amount);
    same(`pot ${p} eligible`, award.eligibleSeatIndexes.join(','), pot.eligible.join(','));
    same(
      `pot ${p} winners`,
      award.perWinner.map((w) => `${w.seatIndex}:${w.gross}:${w.net}`).join(' '),
      expected.shares[p]!.map((w) => `${w.seatIndex}:${w.gross}:${w.net}`).join(' '),
    );
    for (const w of award.perWinner) {
      if (!pot.eligible.includes(w.seatIndex)) fail(`pot ${p}: winner ${w.seatIndex} not eligible`);
      if (w.net < 0 || w.net > w.gross) fail(`pot ${p}: net ${w.net} vs gross ${w.gross}`);
    }
  });
  same('showdown recorded', t.lastShowdown !== null, showdown);
  same('lastHandResult.uncontested', t.lastHandResult?.uncontested, !showdown);
  same('lastHandResult.potAwarded', t.lastHandResult?.potAwarded, expected.potTotal - expected.rake);

  // Rake rules, stated directly.
  if (board.length < 3) same('no flop, no drop', actual.rake, 0);
  const cap = m.cfg.rakeCap === undefined ? 3 * m.cfg.bb : m.cfg.rakeCap;
  if (cap > 0 && actual.rake > cap) fail(`rake ${actual.rake} above cap ${cap}`);
  if (actual.rake * 10_000 > expected.potTotal * m.cfg.rakeBps) fail(`rake ${actual.rake} above the percentage`);

  // The frozen public breakdown matches, and the hand log accounts for every chip.
  const s = t.getState();
  same('settled totalPot', s.totalPot, expected.potTotal);
  same('settled pots', s.pots.length, expected.pots.length);
  s.pots.forEach((pot, p) => {
    same(`settled pot ${p}`, pot.winners?.map((w) => `${w.seatIndex}:${w.amount}`).join(' '),
      expected.shares[p]!.map((w) => `${w.seatIndex}:${w.gross}`).join(' '));
  });
  same(
    'hand log Σ amounts',
    t.handLog!.actions.reduce((sum, a) => sum + a.amountCents, 0),
    m.committedThisHand,
  );

  stats.hands += 1;
  const antes = t.handLog!.actions.filter((a) => a.type === 'POST_ANTE');
  same('hand log antes', antes.length > 0, m.cfg.ante > 0 && m.handAntes > 0);
  same('hand log ante Σ', antes.reduce((sum, a) => sum + a.amountCents, 0), m.handAntes);
  if (antes.length > 0) stats.anteHands += 1;
  stats.anteAllIns += m.handAnteAllIns;
  if (showdown) stats.showdowns += 1;
  else stats.uncontested += 1;
  if (expected.pots.length > 1) stats.sidePotHands += 1;
  stats.maxPots = Math.max(stats.maxPots, expected.pots.length);
  if (expected.uncalled) stats.uncalledReturned += 1;
  if (expected.rake > 0) stats.rakedHands += 1;
  if (expected.shares.some((sh) => sh.length > 1)) stats.chops += 1;
  if (expected.shares.some((sh) => sh.length > 1 && sh[0]!.gross !== sh[sh.length - 1]!.gross)) {
    stats.oddCentSplits += 1;
  }
}

/* -------------------------------------------------------------------------- */
/*  The fuzz driver                                                           */
/* -------------------------------------------------------------------------- */

interface Stats {
  tables: number;
  hands: number;
  showdowns: number;
  uncontested: number;
  sidePotHands: number;
  maxPots: number;
  chops: number;
  oddCentSplits: number;
  uncalledReturned: number;
  rakedHands: number;
  actions: number;
  illegalRejected: number;
  reopenBlocked: number;
  shortAllIns: number;
  anteHands: number;
  anteAllIns: number;
  loneActorDecisions: number;
  standUpsMidHand: number;
  standUpsAllIn: number;
  standUpRefunds: number;
  pacedPauses: number;
  refusedStarts: number;
  byGame: Record<string, number>;
  byPlayers: Record<number, number>;
}

function fingerprint(t: PokerTable): string {
  return JSON.stringify([
    t.getState(),
    t.turnSeq,
    t.handLog?.actions.length ?? -1,
    t.departedContributions,
    t.lastRake,
  ]);
}

function runTable(tableNo: number, seed: number, budget: number, stats: Stats): number {
  const rand = mulberry32(seed);
  const int = (n: number): number => Math.floor(rand() * n); // 0 … n-1
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const chance = (p: number): boolean => rand() < p;

  // ---- table configuration ----
  const holeCount = pick([2, 2, 2, 2, 2, 4, 4, 5, 6]);
  const omaha = holeCount > 2;
  const seatLimit = Math.min(9, maxPlayersForDeck(holeCount));
  const seatCount = chance(0.35) ? seatLimit : 2 + int(seatLimit - 1);
  const [sb, bb] = pick([
    [1, 2],
    [5, 10],
    [50, 100],
    [25, 50],
    [3, 7],
    [100, 100],
    [10, 25],
  ] as const);
  const rakeBps = pick([0, 0, 0, 50, 100, 250, 500, 1000]);
  const rakeCap = pick([undefined, 0, 3, bb, 5 * bb, 500]);
  const paced = chance(0.5);
  // Half the tables play with an ante: tiny, odd, half a BB, a full BB, or huge
  // (2–10 BB, so short stacks go all-in on the ante itself).
  const ante = chance(0.5) ? 0 : pick([1, 3, Math.max(1, Math.floor(bb / 2)), bb, 2 * bb, 10 * bb]);
  const cfg: ModelConfig = {
    seats: seatCount,
    sb,
    bb,
    ante,
    potLimit: omaha,
    paced,
    rakeBps,
    rakeCap,
  };
  const game = omaha ? `PLO${holeCount}` : 'NLH';

  const t = new PokerTable({
    smallBlind: sb,
    bigBlind: bb,
    ante,
    maxSeats: seatCount,
    holeCardsPerPlayer: holeCount,
    rakeBps,
    rakeCap,
    pacedRunout: paced,
    shuffle: seededShuffle(rand),
  });
  const m = new Model(cfg);
  const trace: string[] = [];
  const note = (line: string): void => {
    trace.push(line);
    if (trace.length > 40) trace.shift();
  };

  let nextUser = 0;
  const randomStack = (): number => {
    const r = rand();
    if (r < 0.12) return 1 + int(bb); // less than a big blind
    if (r < 0.3) return bb + int(bb * 6); // very short
    if (r < 0.75) return bb * 10 + int(bb * 150); // normal, odd cents
    return bb * 150 + int(bb * 600); // deep
  };
  const seated = (): string[] => m.seats.flatMap((s) => (s.userId ? [s.userId] : []));

  const sitDown = (): void => {
    const empty = m.seats.flatMap((s, i) => (s.userId === null ? [i] : []));
    if (empty.length === 0) return;
    const seat = pick(empty);
    const userId = `p${nextUser++}`;
    const stack = randomStack();
    note(`sitDown ${userId} seat ${seat} ${stack}`);
    t.sitDown(userId, seat, stack);
    m.sitDown(userId, seat, stack);
  };
  const standUp = (userId: string): void => {
    const ms = m.seats[m.seatOf(userId)]!;
    note(`standUp ${userId} (${ms.status})`);
    if (m.inHand) {
      stats.standUpsMidHand += 1;
      if (ms.status === 'ALL_IN') stats.standUpsAllIn += 1;
    }
    const refundsBefore = m.refunds;
    const leftWith = t.standUp(userId);
    m.standUp(userId);
    same('standUp() return value', leftWith, m.lastLeftWith);
    stats.standUpRefunds += m.refunds - refundsBefore;
  };
  const toggleSitOut = (userId: string): void => {
    const flag = !m.seats[m.seatOf(userId)]!.sitOutNext;
    note(`sitOut ${userId} ${flag}`);
    t.setSittingOut(userId, flag);
    m.setSitOut(userId, flag);
  };

  let holeCards = new Map<number, Card[]>();
  /** After any operation: compare, and settle a hand that has just ended. */
  const verify = (): void => {
    if (m.pending) compareSettlement(t, m, holeCards, omaha, stats);
    compare(t, m, holeCount);
  };

  const mustReject = (label: string, fn: () => void): void => {
    const before = fingerprint(t);
    let threw = false;
    try {
      fn();
    } catch {
      threw = true;
    }
    if (!threw) fail(`illegal operation was accepted: ${label}`);
    if (fingerprint(t) !== before) fail(`rejected operation changed the table: ${label}`);
    stats.illegalRejected += 1;
  };

  /** One illegal operation appropriate to the current state. */
  const tryIllegal = (): void => {
    const users = seated();
    if (!m.inHand) {
      if (users.length > 0) {
        mustReject('action between hands', () => t.playerAction(pick(users), PlayerActionType.CHECK));
      }
      const taken = m.seats.findIndex((s) => s.userId !== null);
      if (taken >= 0) mustReject('sit on a taken seat', () => t.sitDown('intruder', taken, 1_000));
      const free = m.seats.findIndex((s) => s.userId === null);
      if (free >= 0) {
        mustReject('zero buy-in', () => t.sitDown('intruder', free, 0));
        mustReject('fractional buy-in', () => t.sitDown('intruder', free, 100.5));
        if (users.length > 0) mustReject('seated twice', () => t.sitDown(users[0]!, free, 1_000));
      }
      mustReject('sit-out of a stranger', () => t.setSittingOut('stranger', true));
      return;
    }
    mustReject('startHand mid-hand', () => t.startHand());
    if (m.turn < 0) {
      mustReject('action while parked', () => t.playerAction(pick(users), pick([PlayerActionType.CHECK, PlayerActionType.FOLD, PlayerActionType.CALL])));
      return;
    }
    const i = m.turn;
    const ms = m.seats[i]!;
    const me = ms.userId!;
    const owed = m.owed(i);
    const others = users.filter((u) => u !== me);
    const options: (() => void)[] = [
      () => mustReject('stranger acts', () => t.playerAction('stranger', PlayerActionType.FOLD)),
      () => mustReject('raise to NaN', () => t.playerAction(me, PlayerActionType.RAISE, Number.NaN)),
      () => mustReject('fractional raise', () => t.playerAction(me, PlayerActionType.RAISE, m.currentBet + bb + 0.5)),
      () => mustReject('negative raise', () => t.playerAction(me, PlayerActionType.RAISE, -bb)),
      () => mustReject('raise to the current bet', () => t.playerAction(me, PlayerActionType.RAISE, m.currentBet)),
      () => mustReject('unknown action', () => t.playerAction(me, 'ALLIN' as never)),
    ];
    if (others.length > 0) {
      options.push(() =>
        mustReject('out of turn', () =>
          t.playerAction(pick(others), pick([PlayerActionType.FOLD, PlayerActionType.CALL, PlayerActionType.RAISE]), m.currentBet + m.minStep),
        ),
      );
    }
    if (owed > 0) options.push(() => mustReject('check facing a bet', () => t.playerAction(me, PlayerActionType.CHECK)));
    const allInTo = ms.street + ms.stack;
    if (ms.stack > owed) {
      const range = m.raiseRange(i);
      if (!m.bettingOpenFor(i)) {
        // Already acted, facing less than a full raise: no raise of any size.
        options.push(() => mustReject('re-raise after a short all-in (min)', () => t.playerAction(me, PlayerActionType.RAISE, m.currentBet + m.minStep)));
        options.push(() => mustReject('re-raise after a short all-in (all-in)', () => t.playerAction(me, PlayerActionType.RAISE, allInTo)));
        options.push(() => mustReject('re-raise after a short all-in (+1)', () => t.playerAction(me, PlayerActionType.RAISE, m.currentBet + 1)));
      } else {
        if (range && range.lo > m.currentBet + 1 && range.lo < allInTo) {
          options.push(() => mustReject('raise below the minimum', () => t.playerAction(me, PlayerActionType.RAISE, range.lo - 1)));
          options.push(() => mustReject('raise by one chip', () => t.playerAction(me, PlayerActionType.RAISE, m.currentBet + 1)));
        }
        if (m.cfg.potLimit && allInTo > m.potCap(i)) {
          options.push(() => mustReject('raise above the pot', () => t.playerAction(me, PlayerActionType.RAISE, m.potCap(i) + 1)));
          options.push(() => mustReject('all-in above the pot', () => t.playerAction(me, PlayerActionType.RAISE, allInTo + int(1_000))));
        }
      }
    }
    pick(options)();
  };

  /** One legal action for the player on the clock. */
  const legalAction = (): void => {
    const i = m.turn;
    const ms = m.seats[i]!;
    const me = ms.userId!;
    const owed = m.owed(i);
    const range = m.raiseRange(i);
    const open = m.bettingOpenFor(i);
    if (ms.stack > owed && !open && m.actives().length > 1) stats.reopenBlocked += 1;
    if (m.actives().length === 1) stats.loneActorDecisions += 1;

    const r = rand();
    const foldChance = owed > 0 ? 0.2 : 0.03;
    let action: PlayerActionType;
    let amount = 0;
    if (range && open && r < 0.34) {
      action = PlayerActionType.RAISE;
      const q = rand();
      if (q < 0.3) amount = range.lo;
      else if (q < 0.48) amount = range.hi;
      else if (q < 0.6) amount = ms.street + ms.stack + int(5_000); // "all-in" with a number beyond the stack
      else amount = range.lo + int(range.hi - range.lo + 1);
      // A beyond-the-stack number is only legal when the all-in fits the pot cap.
      if (amount > range.hi && range.hi < ms.street + ms.stack) amount = range.hi;
      if (Math.min(amount, ms.street + ms.stack) - m.currentBet < m.minStep) stats.shortAllIns += 1;
    } else if (ms.stack <= owed && r < 0.08) {
      // Cannot cover the call: a RAISE is tolerated as an all-in call.
      action = PlayerActionType.RAISE;
      amount = m.currentBet + 1 + int(1_000);
    } else if (chance(foldChance)) {
      action = PlayerActionType.FOLD;
    } else if (owed === 0 && chance(0.85)) {
      action = PlayerActionType.CHECK;
    } else {
      action = PlayerActionType.CALL; // with nothing owed this is a check
    }
    note(`${me}@${i} ${action}${action === PlayerActionType.RAISE ? ` ${amount}` : ''} (bet ${m.currentBet}, owed ${owed}, stack ${ms.stack})`);
    t.playerAction(me, action, amount);
    m.act(action, amount);
    stats.actions += 1;
  };

  let played = 0;
  try {
    for (let k = chance(0.5) ? seatCount : 2 + int(seatCount - 1); k > 0; k--) sitDown();
    verify();

    for (let h = 0; h < HANDS_PER_TABLE && played < budget; h++) {
      // ---- between hands: people come, go, sit out, rebuy ----
      for (const userId of seated()) {
        const ms = m.seats[m.seatOf(userId)]!;
        if (ms.stack === 0) {
          if (chance(0.6)) {
            const amount = randomStack();
            note(`rebuy ${userId} ${amount}`);
            t.getSeatOf(userId)!.stack += amount; // what the controller does on a rebuy
            m.rebuy(userId, amount);
            t.setSittingOut(userId, ms.sitOutNext);
            m.setSitOut(userId, ms.sitOutNext);
          } else {
            standUp(userId);
          }
        } else if (chance(0.04)) standUp(userId);
        else if (chance(ms.sitOutNext ? 0.5 : 0.06)) toggleSitOut(userId);
      }
      while (seated().length < seatCount && chance(seated().length < 2 ? 1 : 0.7)) sitDown();
      verify();
      if (chance(0.1)) tryIllegal();

      if (m.dealtInCount() < 2) {
        mustReject('startHand with fewer than two players', () => t.startHand());
        stats.refusedStarts += 1;
        // Bring people back so the table keeps running.
        for (const userId of seated()) {
          const ms = m.seats[m.seatOf(userId)]!;
          if (ms.sitOutNext && ms.stack > 0) toggleSitOut(userId);
        }
        while (m.dealtInCount() < 2 && seated().length < seatCount) sitDown();
        verify();
        if (m.dealtInCount() < 2) continue;
      }

      // ---- deal ----
      note(`--- hand ${h + 1} (${m.dealtInCount()} players) ---`);
      t.startHand();
      forgiveMissedBlinds(t);
      m.startHand();
      holeCards = new Map(
        t.seats.flatMap((s) => (s.holeCards.length > 0 ? [[s.index, s.holeCards.map((c) => ({ ...c }))] as const] : [])),
      );
      same('players dealt in', holeCards.size, m.dealtIn);
      verify();

      // ---- play ----
      let steps = 0;
      while (m.inHand) {
        if (++steps > MAX_STEPS_PER_HAND) fail('hand did not terminate');
        const r = rand();
        if (r < 0.1) tryIllegal();
        else if (r < 0.125 && seated().length > 0) standUp(pick(seated()));
        else if (r < 0.14 && seated().length > 0) toggleSitOut(pick(seated()));
        else if (r < 0.15) sitDown();
        else if (m.awaiting) {
          stats.pacedPauses += 1;
          note('continueRunout');
          t.continueRunout();
          m.continueRunout();
        } else legalAction();
        verify();
      }
      played += 1;
      stats.byGame[game] = (stats.byGame[game] ?? 0) + 1;
      stats.byPlayers[m.dealtIn] = (stats.byPlayers[m.dealtIn] ?? 0) + 1;
    }
  } catch (err) {
    throw new Error(
      `[engine fuzz] FUZZ_SEED=${SEED} table #${tableNo} (seed ${seed}) ${game} ${seatCount}-max ` +
        `blinds ${sb}/${bb} ante ${ante} rake ${rakeBps}bps cap ${String(rakeCap)} paced=${paced}, after ${played} hands:\n` +
        `  ${(err as Error).message}\n  last operations:\n    ${trace.join('\n    ')}`,
    );
  }
  return played;
}

describe('engine fuzz: random hands vs an independent model', () => {
  it(
    `plays ${HANDS} random hands (seed ${SEED}) with every invariant checked after every operation`,
    async () => {
      const stats: Stats = {
        tables: 0, hands: 0, showdowns: 0, uncontested: 0, sidePotHands: 0, maxPots: 0, chops: 0,
        oddCentSplits: 0, uncalledReturned: 0, rakedHands: 0, actions: 0, illegalRejected: 0,
        reopenBlocked: 0, shortAllIns: 0, anteHands: 0, anteAllIns: 0, loneActorDecisions: 0, standUpsMidHand: 0, standUpsAllIn: 0, standUpRefunds: 0,
        pacedPauses: 0, refusedStarts: 0, byGame: {}, byPlayers: {},
      };
      console.log(`[engine fuzz] FUZZ_SEED=${SEED} FUZZ_HANDS=${HANDS}`);
      const seeds = mulberry32(SEED);
      let played = 0;
      while (played < HANDS) {
        const tableSeed = Math.floor(seeds() * 2 ** 31);
        played += runTable(stats.tables, tableSeed, HANDS - played, stats);
        stats.tables += 1;
        if (stats.tables > HANDS * 4 + 100) throw new Error('fuzz made no progress');
        // Let the test runner breathe on long runs (FUZZ_HANDS in the hundreds of thousands).
        if (stats.tables % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
      console.log(`[engine fuzz] ${JSON.stringify(stats)}`);

      expect(stats.hands).toBe(played);
      expect(played).toBeGreaterThanOrEqual(HANDS);
      if (HANDS >= 5_000) {
        // The run really exercised what it claims to.
        for (const game of ['NLH', 'PLO4', 'PLO5', 'PLO6']) expect(stats.byGame[game] ?? 0).toBeGreaterThan(100);
        for (let n = 2; n <= 9; n++) expect(stats.byPlayers[n] ?? 0).toBeGreaterThan(20);
        expect(stats.showdowns).toBeGreaterThan(1_000);
        expect(stats.uncontested).toBeGreaterThan(1_000);
        expect(stats.sidePotHands).toBeGreaterThan(300);
        expect(stats.maxPots).toBeGreaterThanOrEqual(3);
        expect(stats.chops).toBeGreaterThan(30);
        expect(stats.oddCentSplits).toBeGreaterThan(5);
        expect(stats.uncalledReturned).toBeGreaterThan(500);
        expect(stats.rakedHands).toBeGreaterThan(500);
        expect(stats.illegalRejected).toBeGreaterThan(5_000);
        expect(stats.reopenBlocked).toBeGreaterThan(50);
        expect(stats.shortAllIns).toBeGreaterThan(200);
        expect(stats.anteHands).toBeGreaterThan(1_000);
        expect(stats.anteAllIns).toBeGreaterThan(50);
        expect(stats.loneActorDecisions).toBeGreaterThan(200);
        expect(stats.standUpsMidHand).toBeGreaterThan(500);
        expect(stats.standUpsAllIn).toBeGreaterThan(30);
        expect(stats.standUpRefunds).toBeGreaterThan(30);
        expect(stats.pacedPauses).toBeGreaterThan(1_000);
        expect(stats.refusedStarts).toBeGreaterThan(10);
      }
    },
    Math.max(120_000, HANDS * 12),
  );
});
