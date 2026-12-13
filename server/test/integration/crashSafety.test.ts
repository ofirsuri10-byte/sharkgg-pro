/**
 * Crash safety of chips sitting at live tables (Sprint 26).
 *
 * Seats and stacks live in memory; the `TableSeatStake` journal is what
 * survives the process. These tests cover the journal's lifecycle, the
 * boot-time refund of a dead process's seats (idempotent), the graceful
 * shutdown cash-out (void / finish a running hand), the durable cash-out
 * retry, and the away auto stand-up.
 */
import type { User } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  _resetLiveTables,
  pendingCashOutCount,
  retryPendingCashOuts,
  shutdownAllLiveTables,
} from '../../src/controllers/TableController';
import { prisma } from '../../src/lib/prisma';
import * as LedgerService from '../../src/services/LedgerService';
import * as SeatStakeService from '../../src/services/SeatStakeService';
import type {
  RebuyAck,
  SeatAck,
  TableClosedPayload,
  TableErrorPayload,
  TableStateUpdatePayload,
} from '../../src/socket/events';
import {
  addMember,
  clubRakeTotal,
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

const tag = newTag('cs');
let h: SocketHarness;
let clubId: string;
let owner: User;

const WALLET = 50_000;
const BUY_IN = 5_000;

beforeAll(async () => {
  h = await startTableSockets();
  // Earlier test files leave their seated players' journal rows behind (their
  // workers just exit). Start clean so recovery counts are exact.
  await prisma.tableSeatStake.deleteMany({});
  owner = await makeUser(tag, 'owner');
  clubId = (await makeClub(tag, owner)).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  // Each test starts from an empty server (also clears the shutting-down flag).
  _resetLiveTables();
  delete process.env.AWAY_STANDUP_MS;
});

afterAll(async () => {
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, tableId: string, seatIndex: number, buyIn: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const join = (c: TableClient, tableId: string) =>
  new Promise<SeatAck>((resolve) => c.emit('client:joinTable', { tableId }, resolve));
const rebuy = (c: TableClient, tableId: string, amountCents: number) =>
  new Promise<RebuyAck>((resolve) => c.emit('table:rebuy', { tableId, amountCents }, resolve));
const resync = (c: TableClient, tableId: string) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });

/** The "process died" simulation: memory gone, journal rows now belong to a dead boot. */
function crash(): void {
  _resetLiveTables();
  SeatStakeService._simulateRestartForTests();
}

let round = 0;
/** `n` fresh players (own wallets, own ledger rows) seated at a fresh table. */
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
  const byUser = new Map(users.map((u, i) => [u.id, clients[i]!]));
  return { tableId, users, clients, byUser };
}

const wallets = (users: User[]) => Promise.all(users.map((u) => walletCents(clubId, u.id)));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** The seat to act does `move` once. */
async function actOnce(
  tableId: string,
  observer: TableClient,
  byUser: Map<string, TableClient>,
  move: { action: 'FOLD' | 'CHECK' | 'CALL' | 'RAISE'; amount?: number },
): Promise<string> {
  const s = await resync(observer, tableId);
  expect(s.handInProgress).toBe(true);
  const userId = s.seats[s.currentTurn]!.userId!;
  const turnBefore = s.currentTurn;
  byUser.get(userId)!.emit('client:playerAction', { tableId, turnSeq: s.turnSeq, ...move });
  await waitFor(async () => {
    const n = await resync(observer, tableId);
    return !n.handInProgress || n.currentTurn !== turnBefore || n.phase !== s.phase || n.awaitingAdvance;
  }, 5_000, 'action applied');
  return userId;
}

/** Check / call every turn until the hand is over. */
async function checkDown(tableId: string, observer: TableClient, byUser: Map<string, TableClient>) {
  for (let i = 0; i < 100; i++) {
    const s = await resync(observer, tableId);
    if (!s.handInProgress) return s;
    const seat = s.currentTurn >= 0 ? s.seats[s.currentTurn] : null;
    if (seat?.userId) {
      const owed = s.currentBet - seat.committedThisStreet;
      byUser.get(seat.userId)!.emit('client:playerAction', { tableId, action: owed > 0 ? 'CALL' : 'CHECK', turnSeq: s.turnSeq });
    }
    await sleep(300);
  }
  throw new Error('hand never finished');
}

describe('journal lifecycle', () => {
  it('buy-in creates the row, rebuy and hand end update it, stand-up removes it with the CASH_OUT', async () => {
    const { tableId, users, clients, byUser } = await seated(2, { buyInMin: 40, buyInMax: 100 });
    expect((await stakeRows(tableId)).map((r) => r.stackCents)).toEqual([BUY_IN, BUY_IN]);

    // Mid-hand the journal still holds the start-of-hand stacks.
    const live = await resync(clients[0]!, tableId);
    expect(live.handInProgress).toBe(true);
    expect(live.pot).toBeGreaterThan(0);
    expect(sum((await stakeRows(tableId)).map((r) => r.stackCents))).toBe(2 * BUY_IN);

    // After the hand the journal equals the settled stacks.
    const end = await checkDown(tableId, clients[0]!, byUser);
    const stacks = new Map(end.seats.filter((s) => s.userId).map((s) => [s.userId!, s.stack]));
    await waitFor(async () => {
      const rows = await stakeRows(tableId);
      return rows.every((r) => r.stackCents === stacks.get(r.userId));
    }, 5_000, 'journal synced after the hand');
    expect(sum([...stacks.values()])).toBe(2 * BUY_IN);

    // A rebuy (between hands) lands on the journal in the same transaction.
    const loser = users.find((u) => stacks.get(u.id)! < 10_000)!;
    const before = stacks.get(loser.id)!;
    const ack = await rebuy(byUser.get(loser.id)!, tableId, 1_000);
    expect(ack).toMatchObject({ ok: true, stackCents: before + 1_000 });
    expect((await stakeRows(tableId)).find((r) => r.userId === loser.id)!.stackCents).toBe(before + 1_000);

    // Stand up (the other player too, so no hand is running for the second).
    const other = users.find((u) => u.id !== loser.id)!;
    byUser.get(loser.id)!.emit('client:standUp', { tableId });
    await waitFor(async () => (await stakeRows(tableId)).every((r) => r.userId !== loser.id), 5_000, 'row removed');
    byUser.get(other.id)!.emit('client:standUp', { tableId });
    await waitFor(async () => (await stakeRows(tableId)).length === 0, 5_000, 'journal empty');
    // Every cent is back: Σ wallets is what it was before anyone sat down.
    expect(sum(await wallets(users))).toBe(2 * WALLET);
    for (const u of users) {
      const rows = await ledgerRows(clubId, u.id);
      expect(sum(rows.map((r) => Number(r.amountCents)))).toBe((await walletCents(clubId, u.id)) - WALLET);
    }
  });

  it('the journal row is the claim ticket: a seat whose row is gone is not paid a second time', async () => {
    const { tableId, users, clients } = await seated(1);
    // Another process's recovery already refunded this seat (simulated).
    await prisma.tableSeatStake.deleteMany({ where: { tableId } });
    clients[0]!.emit('client:standUp', { tableId });
    await waitFor(async () => !(await resync(clients[0]!, tableId)).seats.some((s) => s.userId), 5_000, 'stood up');
    await sleep(200);
    expect(await walletCents(clubId, users[0]!.id)).toBe(WALLET - BUY_IN);
    expect((await ledgerRows(clubId, users[0]!.id)).map((r) => r.type)).toEqual(['BUY_IN']);
  });
});

describe('crash → boot recovery', () => {
  it('mid-hand crash voids the hand: everyone gets their start-of-hand stack back, exactly once', async () => {
    const { tableId, users, clients, byUser } = await seated(2);
    await actOnce(tableId, clients[0]!, byUser, { action: 'RAISE', amount: 600 });
    const live = await resync(clients[0]!, tableId);
    expect(live.handInProgress).toBe(true);
    expect(live.pot).toBeGreaterThanOrEqual(800);
    expect(await wallets(users)).toEqual([WALLET - BUY_IN, WALLET - BUY_IN]);

    crash();
    // Nothing is paid until the next boot runs the recovery.
    expect(await wallets(users)).toEqual([WALLET - BUY_IN, WALLET - BUY_IN]);

    // Two recoveries racing (double boot) + a third afterwards: paid once.
    const [r1, r2] = await Promise.all([
      SeatStakeService.recoverStrandedStakes(),
      SeatStakeService.recoverStrandedStakes(),
    ]);
    expect(r1.refunded + r2.refunded).toBe(2);
    expect(r1.refundedCents + r2.refundedCents).toBe(2 * BUY_IN);
    const again = await SeatStakeService.recoverStrandedStakes();
    expect(again).toMatchObject({ found: 0, refunded: 0, refundedCents: 0, failed: 0 });

    expect(await wallets(users)).toEqual([WALLET, WALLET]);
    expect(await stakeRows(tableId)).toEqual([]);
    for (const u of users) {
      expect(await ledgerRows(clubId, u.id)).toEqual([
        { userId: u.id, type: 'BUY_IN', amountCents: BigInt(-BUY_IN), memo: 'table_buy_in' },
        { userId: u.id, type: 'CASH_OUT', amountCents: BigInt(BUY_IN), memo: `table_crash_refund:${tableId}` },
      ]);
    }
  });

  it('a crash between hands refunds the settled stacks (rake stays collected, nothing minted)', async () => {
    const rakeBefore = await clubRakeTotal(clubId);
    const { tableId, users, clients, byUser } = await seated(2, { fee: 5, feeCap: 0 });
    const end = await checkDown(tableId, clients[0]!, byUser);
    const stacks = users.map((u) => end.seats.find((s) => s.userId === u.id)!.stack);
    // Pot 4.00 saw a flop → 5% = 20 cents of rake.
    expect(sum(stacks)).toBe(2 * BUY_IN - 20);
    await waitFor(async () => (await clubRakeTotal(clubId)) === rakeBefore + 20, 5_000, 'rake recorded');
    await waitFor(
      async () => sum((await stakeRows(tableId)).map((r) => r.stackCents)) === 2 * BUY_IN - 20,
      5_000,
      'journal synced',
    );

    crash();
    const report = await SeatStakeService.recoverStrandedStakes();
    expect(report).toMatchObject({ found: 2, refunded: 2, refundedCents: 2 * BUY_IN - 20, failed: 0 });
    expect(await wallets(users)).toEqual(stacks.map((s) => WALLET - BUY_IN + s));
    // Conservation: Σ wallets + rake collected = what the players started with.
    expect(sum(await wallets(users)) + 20).toBe(2 * WALLET);
  });

  /**
   * Three players in a 3-way hand (the first hand starts heads-up the moment
   * the second player sits, so it is folded and the next one awaited).
   * Returns each player's stack at the start of that 3-way hand.
   */
  async function threeWayHand() {
    const t = await seated(3);
    await actOnce(t.tableId, t.clients[0]!, t.byUser, { action: 'FOLD' });
    const s = await waitFor(async () => {
      const n = await resync(t.clients[0]!, t.tableId);
      return n.handInProgress && n.handNumber === 2 ? n : null;
    }, 10_000, 'three-way hand');
    const start = new Map(s.seats.map((x) => [x.userId!, x.stack + x.committedThisHand]));
    expect(sum([...start.values()])).toBe(3 * BUY_IN);
    await waitFor(
      async () => (await stakeRows(t.tableId)).every((r) => r.stackCents === start.get(r.userId)),
      5_000,
      'journal = start-of-hand stacks',
    );
    // The big blind has 2.00 in and is not the one to act.
    const bb = s.seats.find((x) => x.committedThisHand === 200)!;
    expect(s.currentTurn).not.toBe(bb.index);
    return { ...t, start, bbId: bb.userId! };
  }

  it('dead money of a player who stood up mid-hand: returned if the hand is voided, gone once it is awarded', async () => {
    // --- voided by a crash ---
    {
      const { tableId, users, clients, byUser, start, bbId } = await threeWayHand();
      byUser.get(bbId)!.emit('client:standUp', { tableId });
      await waitFor(
        async () => (await stakeRows(tableId)).some((r) => r.userId === bbId && r.stackCents === 0),
        5_000,
        'dead-money row',
      );
      expect((await stakeRows(tableId)).find((r) => r.userId === bbId)).toMatchObject({
        stackCents: 0,
        inPotCents: 200,
      });
      // Cashed out what was left in front of them; the 2.00 stays in the pot.
      expect(await walletCents(clubId, bbId)).toBe(WALLET - BUY_IN + start.get(bbId)! - 200);
      const other = clients[users.findIndex((u) => u.id !== bbId)]!;
      expect((await resync(other, tableId)).handInProgress).toBe(true);

      crash();
      await SeatStakeService.recoverStrandedStakes();
      // Void: everyone is back to what they had when the hand started.
      for (const u of users) {
        expect(await walletCents(clubId, u.id)).toBe(WALLET - BUY_IN + start.get(u.id)!);
      }
      expect(sum(await wallets(users))).toBe(3 * WALLET);
    }
    // --- hand plays out: the dead money is the winner's ---
    {
      const { tableId, users, byUser, start, bbId } = await threeWayHand();
      byUser.get(bbId)!.emit('client:standUp', { tableId });
      const bbWallet = WALLET - BUY_IN + start.get(bbId)! - 200;
      await waitFor(async () => (await walletCents(clubId, bbId)) === bbWallet, 5_000, 'bb cashed out');
      const observer = byUser.get(users.find((u) => u.id !== bbId)!.id)!;
      const end = await checkDown(tableId, observer, byUser);
      const left = 3 * BUY_IN - (start.get(bbId)! - 200);
      expect(sum(end.seats.map((x) => x.stack))).toBe(left);
      await waitFor(async () => {
        const rows = await stakeRows(tableId);
        return rows.length === 2 && sum(rows.map((r) => r.stackCents + r.inPotCents)) === left;
      }, 5_000, 'dead-money row dropped, stacks synced');

      crash();
      await SeatStakeService.recoverStrandedStakes();
      expect(sum(await wallets(users))).toBe(3 * WALLET);
      expect(await walletCents(clubId, bbId)).toBe(bbWallet);
    }
  }, 60_000);
});

describe('graceful shutdown', () => {
  it('hand with a decision pending is voided: start-of-hand stacks go back through CASH_OUT rows', async () => {
    const { tableId, users, clients, byUser } = await seated(2);
    await actOnce(tableId, clients[0]!, byUser, { action: 'RAISE', amount: 700 });
    const closed: TableClosedPayload[] = [];
    clients[1]!.on('server:tableClosed', (p) => closed.push(p));

    const report = await shutdownAllLiveTables();
    expect(report).toMatchObject({ handsVoided: 1, handsCompleted: 0, failures: 0 });
    expect(report.seatsCashedOut).toBeGreaterThanOrEqual(2);

    expect(await wallets(users)).toEqual([WALLET, WALLET]);
    expect(await stakeRows(tableId)).toEqual([]);
    for (const u of users) {
      expect((await ledgerRows(clubId, u.id)).map((r) => [r.type, Number(r.amountCents), r.memo])).toEqual([
        ['BUY_IN', -BUY_IN, 'table_buy_in'],
        ['CASH_OUT', BUY_IN, `table_cash_out:${tableId}`],
      ]);
    }
    await waitFor(async () => closed.length > 0, 3_000, 'tableClosed');
    expect(closed[0]).toEqual({ tableId, reason: 'SERVER_RESTART' });

    // While shutting down nobody can sit, and a later boot finds nothing to refund.
    const late = await makeUser(tag, `late${round}`);
    await addMember(clubId, late, { chipsCents: WALLET });
    const ack = await sitDown(await h.client(late), await makeTable(clubId), 0, BUY_IN);
    expect(ack).toMatchObject({ ok: false, error: { code: 'TABLE_CLOSED' } });
    expect(await walletCents(clubId, late.id)).toBe(WALLET);

    crash(); // also clears the shutting-down flag for the next tests
    expect(await SeatStakeService.recoverStrandedStakes()).toMatchObject({ found: 0, refunded: 0 });
    expect(await wallets(users)).toEqual([WALLET, WALLET]);
  });

  it('an all-in runout (no decision left) is finished and settled, not voided', async () => {
    const { tableId, users, clients, byUser } = await seated(2);
    // Shove + call: the hand is parked for the paced runout.
    await actOnce(tableId, clients[0]!, byUser, { action: 'RAISE', amount: BUY_IN });
    await actOnce(tableId, clients[0]!, byUser, { action: 'CALL' });
    const parked = await resync(clients[0]!, tableId);
    expect(parked.handInProgress).toBe(true);
    expect(parked.awaitingAdvance).toBe(true);

    const report = await shutdownAllLiveTables();
    expect(report).toMatchObject({ handsVoided: 0, handsCompleted: 1, failures: 0 });
    const after = await wallets(users);
    expect(sum(after)).toBe(2 * WALLET);
    // Somebody won the 100.00 pot (or it was chopped) — never the void result
    // by accident: the hand is in the history.
    expect(await prisma.hand.count({ where: { tableId } })).toBe(1);
    expect(await stakeRows(tableId)).toEqual([]);
    crash();
    expect(await SeatStakeService.recoverStrandedStakes()).toMatchObject({ found: 0 });
    expect(sum(await wallets(users))).toBe(2 * WALLET);
  });
});

describe('durable cash-out', () => {
  it('a DB outage during cash-out delays it: the journal keeps the claim and the retry pays once', async () => {
    const { tableId, users, clients } = await seated(1);
    const user = users[0]!;
    const errors: TableErrorPayload[] = [];
    clients[0]!.on('server:tableError', (p) => errors.push(p));

    const spy = vi.spyOn(SeatStakeService, 'settleStake').mockRejectedValue(new Error('db is down'));
    clients[0]!.emit('client:standUp', { tableId });
    await waitFor(async () => pendingCashOutCount() === 1, 5_000, 'cash-out pending');
    expect(spy).toHaveBeenCalledTimes(3);
    await waitFor(async () => errors.length > 0, 2_000, 'delay notice');
    expect(errors[0]!.message).toMatch(/delayed/);

    // Seat is free, wallet not yet credited, the journal still holds the stack.
    expect((await resync(clients[0]!, tableId)).seats.some((s) => s.userId === user.id)).toBe(false);
    expect(await walletCents(clubId, user.id)).toBe(WALLET - BUY_IN);
    expect(await stakeRows(tableId)).toMatchObject([{ userId: user.id, stackCents: BUY_IN }]);
    // Sitting back down at the same table waits for the pending cash-out.
    expect(await sitDown(clients[0]!, tableId, 0, BUY_IN)).toMatchObject({ ok: false });
    expect(await walletCents(clubId, user.id)).toBe(WALLET - BUY_IN);

    // Still down: the sweep keeps the job. Back up: it commits, exactly once.
    expect(await retryPendingCashOuts()).toBe(1);
    spy.mockRestore();
    expect(await retryPendingCashOuts()).toBe(0);
    expect(await retryPendingCashOuts()).toBe(0);
    expect(await walletCents(clubId, user.id)).toBe(WALLET);
    expect(await stakeRows(tableId)).toEqual([]);
    expect((await ledgerRows(clubId, user.id)).map((r) => [r.type, Number(r.amountCents)])).toEqual([
      ['BUY_IN', -BUY_IN],
      ['CASH_OUT', BUY_IN],
    ]);
  });

  it('if the process dies before the retry, boot recovery pays the stack instead', async () => {
    const { tableId, users, clients } = await seated(1);
    const user = users[0]!;
    const spy = vi.spyOn(SeatStakeService, 'settleStake').mockRejectedValue(new Error('db is down'));
    clients[0]!.emit('client:standUp', { tableId });
    await waitFor(async () => pendingCashOutCount() === 1, 5_000, 'cash-out pending');
    spy.mockRestore();

    crash();
    expect(pendingCashOutCount()).toBe(0);
    expect(await SeatStakeService.recoverStrandedStakes()).toMatchObject({ refunded: 1, refundedCents: BUY_IN });
    expect(await walletCents(clubId, user.id)).toBe(WALLET);
    expect(await stakeRows(tableId)).toEqual([]);
  });
});

describe('end-of-hand rake write', () => {
  const tableRake = async (tableId: string) =>
    (await prisma.ledger.findMany({ where: { tableId } })).map((r) => ({
      handNumber: r.handNumber,
      rake: Number(r.rakeGeneratedCents),
    }));

  it('a transient failure is retried: the rake lands exactly once, stamped with its hand number', async () => {
    const { tableId, clients, byUser } = await seated(2, { fee: 5, feeCap: 0 });
    const real = LedgerService.recordPlayerSession;
    const spy = vi
      .spyOn(LedgerService, 'recordPlayerSession')
      .mockRejectedValueOnce(new Error('db blip'))
      .mockImplementation(real);
    await checkDown(tableId, clients[0]!, byUser);
    await waitFor(async () => (await tableRake(tableId)).length === 1, 6_000, 'rake row after retry');
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
    await sleep(800);
    expect(await tableRake(tableId)).toEqual([{ handNumber: 1, rake: 20 }]);
    expect(sum((await stakeRows(tableId)).map((r) => r.stackCents))).toBe(2 * BUY_IN - 20);
  });

  it('a rake write that keeps failing never breaks play or the journal (no unhandled rejection)', async () => {
    const { tableId, clients, byUser } = await seated(2, { fee: 5, feeCap: 0 });
    vi.spyOn(LedgerService, 'recordPlayerSession').mockRejectedValue(new Error('ledger is broken'));
    const end = await checkDown(tableId, clients[0]!, byUser);
    const stacks = sum(end.seats.map((x) => x.stack));
    expect(stacks).toBe(2 * BUY_IN - 20);
    // The players' journal is still brought up to date on its own.
    await waitFor(
      async () => sum((await stakeRows(tableId)).map((r) => r.stackCents)) === stacks,
      8_000,
      'journal synced without the rake row',
    );
    expect(await tableRake(tableId)).toEqual([]);
    // And the table keeps dealing.
    await waitFor(async () => (await resync(clients[0]!, tableId)).handNumber === 2, 10_000, 'next hand');
  }, 40_000);
});

describe('away auto stand-up', () => {
  it('a seat left behind is stood up and cashed out after AWAY_STANDUP_MS; coming back cancels it', async () => {
    process.env.AWAY_STANDUP_MS = '600';
    const { tableId, users, clients } = await seated(1);
    const user = users[0]!;

    // Leave and come straight back: the countdown is cancelled.
    clients[0]!.emit('client:leaveTable', { tableId });
    await sleep(150);
    expect(await join(clients[0]!, tableId)).toMatchObject({ ok: true, seatIndex: 0, stack: BUY_IN });
    await sleep(800);
    expect((await resync(clients[0]!, tableId)).seats[0]).toMatchObject({ userId: user.id, stack: BUY_IN });
    expect(await walletCents(clubId, user.id)).toBe(WALLET - BUY_IN);

    // Leave for good: seat kept at first, then freed and the stack returned.
    clients[0]!.emit('client:leaveTable', { tableId });
    await sleep(200);
    expect(await walletCents(clubId, user.id)).toBe(WALLET - BUY_IN);
    await waitFor(async () => (await walletCents(clubId, user.id)) === WALLET, 5_000, 'away cash-out');
    expect(await stakeRows(tableId)).toEqual([]);
    expect((await ledgerRows(clubId, user.id)).map((r) => [r.type, Number(r.amountCents), r.memo])).toEqual([
      ['BUY_IN', -BUY_IN, 'table_buy_in'],
      ['CASH_OUT', BUY_IN, `table_cash_out:${tableId}`],
    ]);
  });
});
