/**
 * Table rules enforced by the server over real sockets:
 *   • PLO: a raise above the pot is refused (`RAISE_ABOVE_POT_LIMIT`);
 *   • sit-out / sit-in: a new seat is "in" by default, a sitting-out seat is
 *     skipped by the deal, the blinds and the turn order;
 *   • a disconnected player never stalls the table: their turn is auto-played
 *     by the clock and they are sat out of the following hands.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { PokerTable } from '../../src/poker';
import * as BankrollService from '../../src/services/BankrollService';
import type {
  ActionTimeoutPayload,
  HandResultPayload,
  SeatAck,
  TableErrorPayload,
  TableStateUpdatePayload,
} from '../../src/socket/events';
import {
  addMember,
  ledgerRows,
  makeClub,
  makeTable,
  makeUser,
  newTag,
  sleep,
  stakeRows,
  startTableSockets,
  type SocketHarness,
  type TableClient,
  waitFor,
  walletCents,
} from './helpers';

const tag = newTag('tr');
let h: SocketHarness;
let clubId: string;

const WALLET = 50_000;
const BUY_IN = 5_000;

beforeAll(async () => {
  h = await startTableSockets();
  const owner = await makeUser(tag, 'owner');
  clubId = (await makeClub(tag, owner)).id;
});

afterAll(async () => {
  delete process.env.DISCONNECT_GRACE_MS;
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, tableId: string, seatIndex: number, buyIn: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const resync = (c: TableClient, tableId: string) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

let round = 0;
async function seated(n: number, tableOpts: Parameters<typeof makeTable>[1] = {}) {
  round += 1;
  const tableId = await makeTable(clubId, tableOpts);
  const users: User[] = [];
  const clients: TableClient[] = [];
  for (let i = 0; i < n; i++) {
    const user = await makeUser(tag, `p${round}x${i}`);
    await addMember(clubId, user, { chipsCents: WALLET });
    const c = await h.client(user);
    expect(await sitDown(c, tableId, i, BUY_IN)).toMatchObject({ ok: true, seatIndex: i });
    users.push(user);
    clients.push(c);
  }
  return { tableId, users, clients, byUser: new Map(users.map((u, i) => [u.id, clients[i]!])) };
}

const waitForHand = (c: TableClient, tableId: string, handNumber: number) =>
  waitFor(async () => {
    const s = await resync(c, tableId);
    return s.handInProgress && s.handNumber === handNumber ? s : null;
  }, 15_000, `hand #${handNumber}`);

describe('PLO pot limit over the socket', () => {
  it('a raise above the pot is refused with RAISE_ABOVE_POT_LIMIT and changes nothing; a pot-sized raise is accepted', async () => {
    const { tableId, clients, byUser } = await seated(2, { gameType: 'PLO4' });
    const s = await resync(clients[0]!, tableId);
    expect(s.handInProgress).toBe(true);
    expect(s.potLimit).toBe(true);
    expect(s.holeCardsPerPlayer).toBe(4);
    // Heads-up preflop, SB to act: pot 3.00, 1.00 to call → max raise-to = 2 + 3 + 1 = 6.00.
    expect(s.maxRaiseTo).toBe(600);
    const actor = s.seats[s.currentTurn]!;
    const sock = byUser.get(actor.userId!)!;
    const errors: TableErrorPayload[] = [];
    sock.on('server:tableError', (p) => errors.push(p));

    sock.emit('client:playerAction', { tableId, action: 'RAISE', amount: 601, turnSeq: s.turnSeq });
    await waitFor(async () => errors.length > 0, 3_000, 'refusal');
    expect(errors[0]).toMatchObject({ tableId, code: 'RAISE_ABOVE_POT_LIMIT' });
    // An all-in shove far over the pot is refused the same way.
    await sleep(300);
    sock.emit('client:playerAction', { tableId, action: 'RAISE', amount: actor.committedThisStreet + actor.stack, turnSeq: s.turnSeq });
    await waitFor(async () => errors.length > 1, 3_000, 'second refusal');
    expect(errors[1]!.code).toBe('RAISE_ABOVE_POT_LIMIT');

    const same = await resync(clients[0]!, tableId);
    expect(same).toMatchObject({ currentTurn: s.currentTurn, pot: s.pot, currentBet: s.currentBet, handNumber: s.handNumber });
    expect(same.seats[actor.index]!.stack).toBe(actor.stack);

    await sleep(300);
    sock.emit('client:playerAction', { tableId, action: 'RAISE', amount: 600, turnSeq: s.turnSeq });
    const raised = await waitFor(async () => {
      const n = await resync(clients[0]!, tableId);
      return n.currentBet === 600 ? n : null;
    }, 3_000, 'pot-sized raise');
    expect(raised.pot).toBe(800);
    expect(errors).toHaveLength(2);
  });
});

describe('sit-out / sit-in', () => {
  it('seats are "in" by default; a sitting-out seat gets no cards, posts no blind and is never given the turn', async () => {
    const { tableId, users, clients, byUser } = await seated(3, { actionTime: 5 });
    const [a, b, c] = users as [User, User, User];
    // Hand 1 started heads-up (a, b) the moment b sat; c joined mid-hand and is
    // in by default — waiting only for this hand to end.
    const h1 = await resync(clients[0]!, tableId);
    expect(h1.handNumber).toBe(1);
    for (const seat of h1.seats.filter((x) => x.userId)) expect(seat.sittingOutNextHand).toBeFalsy();
    byUser.get(h1.seats[h1.currentTurn]!.userId!)!.emit('client:playerAction', { tableId, action: 'FOLD', turnSeq: h1.turnSeq });

    // Hand 2: all three are dealt in without anyone asking.
    const h2 = await waitForHand(clients[2]!, tableId, 2);
    expect(h2.seats.filter((x) => x.status === 'ACTIVE').map((x) => x.userId).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(h2.seats.find((x) => x.userId === c.id)!.holeCards).toHaveLength(2);

    // c sits out during hand 2 (takes effect from the next hand), then the hand is folded out.
    clients[2]!.emit('client:sitOut', { tableId });
    for (let i = 0; i < 2; i++) {
      const s = await resync(clients[0]!, tableId);
      if (!s.handInProgress) break;
      byUser.get(s.seats[s.currentTurn]!.userId!)!.emit('client:playerAction', { tableId, action: 'FOLD', turnSeq: s.turnSeq });
      await sleep(350);
    }
    const stackC = (await resync(clients[2]!, tableId)).seats.find((x) => x.userId === c.id)!.stack;

    // Hand 3 is heads-up between a and b: c has no cards, no blind, no turn.
    const h3 = await waitForHand(clients[2]!, tableId, 3);
    const seatC = h3.seats.find((x) => x.userId === c.id)!;
    expect(seatC).toMatchObject({ status: 'SITTING_OUT', holeCards: [], committedThisHand: 0, stack: stackC });
    expect(sum(h3.seats.filter((x) => x.userId !== c.id).map((x) => x.committedThisHand))).toBe(300);
    expect(h3.dealerButtonPosition).not.toBe(seatC.index);
    const turns = new Set<number>();
    for (let i = 0; i < 40; i++) {
      const s = await resync(clients[0]!, tableId);
      if (!s.handInProgress || s.handNumber !== 3) break;
      if (s.currentTurn >= 0) {
        turns.add(s.currentTurn);
        const seat = s.seats[s.currentTurn]!;
        byUser.get(seat.userId!)!.emit('client:playerAction', {
          tableId,
          action: s.currentBet - seat.committedThisStreet > 0 ? 'CALL' : 'CHECK',
          turnSeq: s.turnSeq,
        });
      }
      await sleep(300);
    }
    expect(turns.has(seatC.index)).toBe(false);
    expect(turns.size).toBe(2);
    expect((await resync(clients[2]!, tableId)).seats.find((x) => x.userId === c.id)!.stack).toBe(stackC);

    // c sits back in. It sat out on the hand it was due the small blind, so
    // (missed-blind rule, E1 + dead button, E3) it is dealt in again when the
    // big blind reaches it — the hand after next at the latest.
    clients[2]!.emit('client:sitIn', { tableId });
    let back = await waitForHand(clients[2]!, tableId, 4);
    if (back.seats.find((x) => x.userId === c.id)!.status !== 'ACTIVE') {
      byUser.get(back.seats[back.currentTurn]!.userId!)!.emit('client:playerAction', {
        tableId,
        action: 'FOLD',
        turnSeq: back.turnSeq,
      });
      back = await waitForHand(clients[2]!, tableId, 5);
      expect(back.seats.find((x) => x.userId === c.id)!.committedThisHand).toBe(200); // the big blind
    }
    expect(back.seats.find((x) => x.userId === c.id)).toMatchObject({ status: 'ACTIVE' });
    expect(back.seats.find((x) => x.userId === c.id)!.holeCards).toHaveLength(2);
  }, 60_000);
});

describe('a disconnected player never stalls the table', () => {
  it('their turn is auto-folded by the clock, later hands are dealt without them, chips stay put', async () => {
    process.env.DISCONNECT_GRACE_MS = '0';
    const { tableId, users, clients, byUser } = await seated(3, { actionTime: 5 });
    const h1 = await resync(clients[0]!, tableId);
    byUser.get(h1.seats[h1.currentTurn]!.userId!)!.emit('client:playerAction', { tableId, action: 'FOLD', turnSeq: h1.turnSeq });
    const h2 = await waitForHand(clients[0]!, tableId, 2);

    // The player to act (three-handed, facing the big blind) loses their connection.
    const gone = h2.seats[h2.currentTurn]!;
    const goneStart = gone.stack + gone.committedThisHand;
    const observer = clients[users.findIndex((u) => u.id !== gone.userId)]!;
    const timeouts: ActionTimeoutPayload[] = [];
    observer.on('server:actionTimeout', (p) => timeouts.push(p));
    const droppedAt = Date.now();
    byUser.get(gone.userId!)!.disconnect();

    await waitFor(async () => timeouts.length > 0, 9_000, 'auto action for the dropped player');
    expect(timeouts[0]).toMatchObject({ userId: gone.userId, seatIndex: gone.index, autoAction: 'FOLD' });
    expect(Date.now() - droppedAt).toBeLessThan(7_000);
    // The hand went on to the next player instead of waiting for them.
    const after = await resync(observer, tableId);
    expect(after.seats[gone.index]).toMatchObject({ status: 'FOLDED', disconnected: true, sittingOutNextHand: true });
    if (after.handInProgress) expect(after.currentTurn).not.toBe(gone.index);

    // Finish the hand; the next one is dealt heads-up without the dropped player.
    for (let i = 0; i < 40; i++) {
      const s = await resync(observer, tableId);
      if (!s.handInProgress) break;
      const seat = s.currentTurn >= 0 ? s.seats[s.currentTurn] : null;
      if (seat?.userId && seat.userId !== gone.userId) {
        byUser.get(seat.userId)!.emit('client:playerAction', {
          tableId,
          action: s.currentBet - seat.committedThisStreet > 0 ? 'CALL' : 'CHECK',
          turnSeq: s.turnSeq,
        });
      }
      await sleep(300);
    }
    const h3 = await waitForHand(observer, tableId, 3);
    expect(h3.seats[gone.index]).toMatchObject({ userId: gone.userId, status: 'SITTING_OUT', holeCards: [] });
    expect(h3.seats.filter((x) => x.status === 'ACTIVE' || x.status === 'ALL_IN')).toHaveLength(2);
    // Seat and chips kept (minus nothing: they folded before putting anything in), wallet untouched.
    expect(h3.seats[gone.index]!.stack).toBe(goneStart - gone.committedThisHand);
    expect(await walletCents(clubId, gone.userId!)).toBe(WALLET - BUY_IN);
  }, 60_000);
});

describe('standing up while all-in', () => {
  it('is deferred to the end of the hand: the leaver keeps their share of the pot and is cashed out with the winnings', async () => {
    const { tableId, users, clients, byUser } = await seated(2);
    const results: HandResultPayload[] = [];
    const spectatorUser = await makeUser(tag, `spec${round}`);
    await addMember(clubId, spectatorUser, { chipsCents: 0 });
    const spectator = await h.client(spectatorUser);
    await new Promise<SeatAck>((resolve) => spectator.emit('client:joinTable', { tableId, buyIn: 0 }, resolve));
    spectator.on('server:handResult', (p) => results.push(p));

    // Shove + call: both all-in, the board is still to come.
    const s = await resync(spectator, tableId);
    const first = s.seats[s.currentTurn]!;
    byUser.get(first.userId!)!.emit('client:playerAction', { tableId, action: 'RAISE', amount: first.committedThisStreet + first.stack, turnSeq: s.turnSeq });
    await waitFor(async () => (await resync(spectator, tableId)).currentTurn !== s.currentTurn, 3_000, 'shove');
    const afterShove = await resync(spectator, tableId);
    const second = afterShove.seats.find((x) => x.userId && x.userId !== first.userId)!;
    byUser.get(second.userId!)!.emit('client:playerAction', { tableId, action: 'CALL', turnSeq: afterShove.turnSeq });
    const parked = await waitFor(async () => {
      const n = await resync(spectator, tableId);
      return n.awaitingAdvance ? n : null;
    }, 3_000, 'all-in runout');
    expect(parked.seats.filter((x) => x.status === 'ALL_IN')).toHaveLength(2);
    expect(parked.pot).toBe(2 * BUY_IN);

    // Both leave during the runout. Nobody is paid yet, nobody forfeits.
    for (const c of clients) c.emit('client:standUp', { tableId });
    await sleep(400);
    const still = await resync(spectator, tableId);
    expect(still.handInProgress).toBe(true);
    expect(still.seats.filter((x) => x.status === 'ALL_IN')).toHaveLength(2);
    expect(still.pot).toBe(2 * BUY_IN);
    for (const u of users) expect(await walletCents(clubId, u.id)).toBe(WALLET - BUY_IN);

    // The hand is settled as a real showdown between the two of them…
    const result = await waitFor(async () => results[0] ?? null, 10_000, 'hand result');
    expect(result.result?.uncontested).toBe(false);
    expect(result.totalPot).toBe(2 * BUY_IN);
    const finalStack = new Map(result.state.seats.filter((x) => x.userId).map((x) => [x.userId!, x.stack]));
    expect(sum([...finalStack.values()])).toBe(2 * BUY_IN);
    // …then both are stood up and each wallet gets exactly what they ended with.
    await waitFor(async () => (await resync(spectator, tableId)).seats.every((x) => x.userId === null), 5_000, 'seats vacated');
    await waitFor(
      async () => sum(await Promise.all(users.map((u) => walletCents(clubId, u.id)))) === 2 * WALLET,
      5_000,
      'cash-outs',
    );
    for (const u of users) {
      expect(await walletCents(clubId, u.id)).toBe(WALLET - BUY_IN + finalStack.get(u.id)!);
    }
    // The winner (who had already left the table) was credited the pot.
    const winnerId = result.winners[0]!.userId!;
    expect(await walletCents(clubId, winnerId)).toBeGreaterThanOrEqual(WALLET);
    if (result.winners.length === 1) expect(await walletCents(clubId, winnerId)).toBe(WALLET + BUY_IN);
    // No next hand is dealt to the departed players.
    await sleep(600);
    expect((await resync(spectator, tableId)).handInProgress).toBe(false);
  }, 40_000);
});

describe('standing up after betting more than anyone can call', () => {
  it('cashes out what the engine says the leaver ends with; every chip is accounted for', async () => {
    // Does this engine hand a leaving bettor back the uncoverable part of their bet?
    const probe = new PokerTable({ smallBlind: 100, bigBlind: 200 });
    probe.sitDown('x', 0, 10_000);
    probe.sitDown('y', 1, 4_000);
    const engineReturnsFinalStack = typeof (probe.standUp('x') as unknown) === 'number';

    round += 1;
    const tableId = await makeTable(clubId, { buyInMin: 40, buyInMax: 100 });
    const big = await makeUser(tag, `big${round}`);
    const short = await makeUser(tag, `short${round}`);
    for (const u of [big, short]) await addMember(clubId, u, { chipsCents: WALLET });
    const cBig = await h.client(big);
    const cShort = await h.client(short);
    expect(await sitDown(cBig, tableId, 0, 10_000)).toMatchObject({ ok: true });
    expect(await sitDown(cShort, tableId, 1, 4_000)).toMatchObject({ ok: true });
    const TOTAL = 2 * WALLET;

    // Get the action onto the big stack, who bets 90.00 — 50.00 more than the short stack owns.
    let s = await resync(cBig, tableId);
    if (s.seats[s.currentTurn]!.userId !== big.id) {
      cShort.emit('client:playerAction', { tableId, action: 'CALL', turnSeq: s.turnSeq });
      s = await waitFor(async () => {
        const n = await resync(cBig, tableId);
        return n.seats[n.currentTurn]?.userId === big.id ? n : null;
      }, 3_000, "big stack's turn");
    }
    cBig.emit('client:playerAction', { tableId, action: 'RAISE', amount: 9_000, turnSeq: s.turnSeq });
    const bet = await waitFor(async () => {
      const n = await resync(cShort, tableId);
      return n.currentBet === 9_000 ? n : null;
    }, 3_000, 'big bet');
    const bigSeat = bet.seats.find((x) => x.userId === big.id)!;
    expect(bigSeat.stack).toBe(1_000);

    // …then leaves the table before the short stack answers.
    cBig.emit('client:standUp', { tableId });
    await waitFor(async () => (await walletCents(clubId, big.id)) > WALLET - 10_000, 5_000, 'big stack cashed out');
    await waitFor(async () => !(await resync(cShort, tableId)).handInProgress, 5_000, 'hand over');
    const end = await resync(cShort, tableId);
    const shortStack = end.seats.find((x) => x.userId === short.id)!.stack;
    const bigWallet = await walletCents(clubId, big.id);

    // Conservation, whatever the engine's rule: wallets + the one stack left = everything.
    expect(bigWallet + (await walletCents(clubId, short.id)) + shortStack).toBe(TOTAL);
    if (engineReturnsFinalStack) {
      // 10.00 behind + the 50.00 nobody could cover; they lose only the 40.00 that was at risk.
      expect(bigWallet).toBe(WALLET - 10_000 + 6_000);
      expect(shortStack).toBe(8_000);
    } else {
      // Older engine: only the stack left behind comes back.
      expect(bigWallet).toBe(WALLET - 10_000 + 1_000);
    }
    // The ledger agrees with the wallet, and the journal holds exactly the remaining stack.
    const rows = await ledgerRows(clubId, big.id);
    expect(sum(rows.map((r) => Number(r.amountCents)))).toBe(bigWallet - WALLET);
    await waitFor(async () => {
      const j = await stakeRows(tableId);
      return j.length === 1 && j[0]!.userId === short.id && j[0]!.stackCents === shortStack && j[0]!.inPotCents === 0;
    }, 5_000, 'journal = the remaining stack');
  });
});

describe('a hand is settled exactly once', () => {
  it('a buy-in that commits while the hand ends does not produce a second hand result / rake row', async () => {
    const { tableId, clients, byUser } = await seated(2, { fee: 5, feeCap: 0 });
    const results: HandResultPayload[] = [];
    clients[0]!.on('server:handResult', (p) => results.push(p));

    // Raise + call so the pot sees a flop (raked), then a third player starts
    // sitting down — their buy-in is held open until the hand is over.
    let s = await resync(clients[0]!, tableId);
    byUser.get(s.seats[s.currentTurn]!.userId!)!.emit('client:playerAction', { tableId, action: 'CALL', turnSeq: s.turnSeq });
    await waitFor(async () => (await resync(clients[0]!, tableId)).currentTurn !== s.currentTurn, 3_000, 'call');
    s = await resync(clients[0]!, tableId);
    byUser.get(s.seats[s.currentTurn]!.userId!)!.emit('client:playerAction', { tableId, action: 'CHECK', turnSeq: s.turnSeq });
    await waitFor(async () => (await resync(clients[0]!, tableId)).phase === 'FLOP', 3_000, 'flop');

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = BankrollService.debitBuyInAndSeat;
    vi.spyOn(BankrollService, 'debitBuyInAndSeat').mockImplementation(async (...args) => {
      await gate;
      return real(...args);
    });
    const late = await makeUser(tag, `late${round}`);
    await addMember(clubId, late, { chipsCents: WALLET });
    const cLate = await h.client(late);
    const sitting = sitDown(cLate, tableId, 2, BUY_IN);
    await sleep(200);

    // The hand ends (fold on the flop) while that buy-in is still in flight.
    await sleep(300); // per-socket action throttle
    await waitFor(async () => {
      const n = await resync(clients[0]!, tableId);
      if (!n.handInProgress) return true;
      byUser.get(n.seats[n.currentTurn]!.userId!)!.emit('client:playerAction', { tableId, action: 'FOLD', turnSeq: n.turnSeq });
      await sleep(300);
      return false;
    }, 5_000, 'hand folded');
    await waitFor(async () => results.length > 0, 3_000, 'hand result');
    release();
    expect(await sitting).toMatchObject({ ok: true, seatIndex: 2 });
    vi.restoreAllMocks();
    await sleep(1_000);

    expect(results.map((r) => r.handNumber)).toEqual([1]);
    const rake = await prisma.ledger.findMany({ where: { tableId } });
    expect(rake.map((r) => [r.handNumber, Number(r.rakeGeneratedCents)])).toEqual([[1, 20]]);
    // The next hand still comes, once, with all three dealt in.
    const h2 = await waitForHand(clients[0]!, tableId, 2);
    expect(h2.seats.filter((x) => x.status === 'ACTIVE')).toHaveLength(3);
  }, 30_000);
});
