/**
 * Nightly money reconciliation (Sprint 29): wallets vs the chip ledger, chip
 * conservation of every saved hand, and Club Data's fee (hand history) vs the
 * rake ledger — exact to the cent, through real play on the socket handlers.
 */
import { TransactionType, type User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import {
  logReconciliation,
  msUntilNextUtcHour,
  reconcileMoney,
} from '../../src/services/ReconciliationService';
import type { SeatAck, TableStateUpdatePayload } from '../../src/socket/events';
import {
  makeClub,
  makeTable,
  makeUser,
  newTag,
  sleep,
  startTableSockets,
  type SocketHarness,
  type TableClient,
  waitFor,
} from './helpers';

const tag = newTag('rec');
let h: SocketHarness;
let clubId: string;
const u: Record<string, User> = {};
const WALLET = 100_000;

beforeAll(async () => {
  h = await startTableSockets();
  for (const n of ['owner', 'a', 'b', 'c', 'd']) u[n] = await makeUser(tag, n);
  clubId = (await makeClub(tag, u.owner!)).id;
  // Wallets funded the real way: balance + the ledger row that explains it.
  for (const n of ['a', 'b', 'c', 'd']) {
    await prisma.clubMember.create({ data: { clubId, userId: u[n]!.id, chipsCents: BigInt(WALLET) } });
    await prisma.transactionLedger.create({
      data: { clubId, userId: u[n]!.id, amountCents: BigInt(WALLET), type: TransactionType.COUNTER_MINT, memo: 'test mint' },
    });
  }
});

afterAll(async () => {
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

/** Plays `hands` hands where everyone calls/checks down (raked, ≥ flop). */
async function playHands(tableId: string, byUser: Map<string, TableClient>, hands: number): Promise<void> {
  const observer = [...byUser.values()][0]!;
  let target = 0;
  await waitFor(async () => {
    const s = await resync(observer, tableId);
    if (s.handNumber > target && !s.handInProgress) target = s.handNumber;
    if (target >= hands) return true;
    const seat = s.currentTurn >= 0 ? s.seats[s.currentTurn] : null;
    const sock = seat?.userId ? byUser.get(seat.userId) : undefined;
    if (s.handInProgress && sock) {
      const owed = s.currentBet - (seat!.committedThisStreet ?? 0);
      sock.emit('client:playerAction', { tableId, turnSeq: s.turnSeq, action: owed > 0 ? 'CALL' : 'CHECK' });
    }
    await sleep(120);
    return false;
  }, 60_000, `${hands} hands played`);
}

describe('money reconciliation', () => {
  it('real play with rake, then cash-out: wallets, hands and fees all balance to the cent', async () => {
    const tableId = await makeTable(clubId, { fee: 5, feeCap: 0 });
    const ca = await h.client(u.a!);
    const cb = await h.client(u.b!);
    const cc = await h.client(u.c!);
    const byUser = new Map([[u.a!.id, ca], [u.b!.id, cb], [u.c!.id, cc]]);
    expect(await sitDown(ca, tableId, 0, 10_000)).toMatchObject({ ok: true });
    expect(await sitDown(cb, tableId, 1, 10_000)).toMatchObject({ ok: true });
    expect(await sitDown(cc, tableId, 2, 10_000)).toMatchObject({ ok: true });
    await playHands(tableId, byUser, 3);
    for (const c of [ca, cb, cc]) c.emit('client:standUp', { tableId });
    await waitFor(async () => (await prisma.tableSeatStake.count({ where: { tableId } })) === 0, 10_000, 'all cashed out');
    await sleep(500);

    const report = await reconcileMoney({ clubId });
    expect(report.handsChecked).toBeGreaterThanOrEqual(3);
    expect(report.walletMismatches).toEqual([]);
    expect(report.handMismatches).toEqual([]);
    expect(report.rakeMismatches).toEqual([]);
    expect(report.ok).toBe(true);
    // The fee really was taken (so the fee check compared non-zero amounts).
    const rake = await prisma.hand.aggregate({ where: { tableId }, _sum: { rakeCents: true } });
    expect(Number(rake._sum.rakeCents)).toBeGreaterThan(0);
  }, 90_000);

  it('flags a 1-cent wallet difference, a hand that does not conserve, and a missing fee row', async () => {
    const member = await prisma.clubMember.findUniqueOrThrow({ where: { clubId_userId: { clubId, userId: u.a!.id } } });
    await prisma.clubMember.update({ where: { id: member.id }, data: { chipsCents: { increment: 1n } } });

    const hand = await prisma.hand.findFirstOrThrow({
      where: { clubId, rakeCents: { gt: 0n } },
      include: { players: true },
      orderBy: { handNumber: 'asc' },
    });
    const p0 = hand.players[0]!;
    await prisma.handPlayer.update({ where: { id: p0.id }, data: { netCents: { increment: 1n } } });
    await prisma.ledger.deleteMany({ where: { tableId: hand.tableId, handNumber: hand.handNumber } });

    const report = await reconcileMoney({ clubId });
    expect(report.ok).toBe(false);
    expect(report.walletMismatches).toEqual([
      expect.objectContaining({ userId: u.a!.id, diffCents: 1n }),
    ]);
    expect(report.handMismatches).toEqual([
      expect.objectContaining({ handId: hand.id, rakeCents: hand.rakeCents }),
    ]);
    expect(report.handMismatches[0]!.netSumCents + hand.rakeCents).toBe(1n);
    expect(report.rakeMismatches).toEqual([
      expect.objectContaining({ tableId: hand.tableId, handNumber: hand.handNumber, handRakeCents: hand.rakeCents, ledgerRakeCents: 0n }),
    ]);

    // Every difference is logged as a MISMATCH line.
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logReconciliation(report);
    const lines = err.mock.calls.map((c) => String(c[0]));
    err.mockRestore();
    expect(lines.filter((l) => l.includes('MISMATCH'))).toHaveLength(4);
    expect(lines.some((l) => l.includes('diff=1 '))).toBe(true);

    // Undo the tampering: balanced again.
    await prisma.clubMember.update({ where: { id: member.id }, data: { chipsCents: { decrement: 1n } } });
    await prisma.handPlayer.update({ where: { id: p0.id }, data: { netCents: { decrement: 1n } } });
    expect((await reconcileMoney({ clubId })).rakeMismatches).toHaveLength(1);
    expect((await reconcileMoney({ clubId })).walletMismatches).toEqual([]);
  });

  it('a member who left the club with a ledger that does not net to 0 is flagged', async () => {
    const orphan = await makeUser(tag, 'orphan');
    await prisma.transactionLedger.create({
      data: { clubId, userId: orphan.id, amountCents: 5n, type: TransactionType.ADJUSTMENT, memo: 'test' },
    });
    const report = await reconcileMoney({ clubId });
    expect(report.walletMismatches).toEqual([
      expect.objectContaining({ userId: orphan.id, walletCents: null, ledgerCents: 5n, diffCents: -5n }),
    ]);
    await prisma.transactionLedger.deleteMany({ where: { clubId, userId: orphan.id } });
  });

  it('hand history stays exact when the last two players leave back to back', async () => {
    const tableId = await makeTable(clubId);
    const cc = await h.client(u.c!);
    const cd = await h.client(u.d!);
    expect(await sitDown(cc, tableId, 0, 5_000)).toMatchObject({ ok: true });
    expect(await sitDown(cd, tableId, 1, 5_000)).toMatchObject({ ok: true });
    await waitFor(async () => (await resync(cc, tableId)).handInProgress, 5_000, 'hand running');
    // c leaves mid-hand (the hand ends: d wins), d leaves straight after.
    cc.emit('client:standUp', { tableId });
    cd.emit('client:standUp', { tableId });
    const hand = await waitFor(
      () => prisma.hand.findUnique({ where: { tableId_handNumber: { tableId, handNumber: 1 } }, include: { players: true } }),
      10_000,
      'hand #1 row',
    );
    const net = hand.players.reduce((s, p) => s + p.netCents, 0n);
    expect(net + hand.rakeCents).toBe(0n);
    const d = hand.players.find((p) => p.userId === u.d!.id)!;
    expect(d.endStackCents).toBeGreaterThan(0n);
    expect(d.netCents).toBeGreaterThan(0n);
  });

  it('schedules the nightly run at the next 01:00 UTC', () => {
    expect(msUntilNextUtcHour(1, new Date('2026-12-13T00:30:00Z'))).toBe(30 * 60_000);
    expect(msUntilNextUtcHour(1, new Date('2026-12-13T01:00:00Z'))).toBe(24 * 3_600_000);
    expect(msUntilNextUtcHour(1, new Date('2026-12-13T22:00:00Z'))).toBe(3 * 3_600_000);
  });
});
