/**
 * Rebuy / top-up (Sprint 24): REST + `table:rebuy`, the table-max cap,
 * atomic debit + REBUY ledger row, concurrency (no overdraw, no cap overshoot),
 * queued-during-hand rebuys, fail-soft `table:rebuyFailed`, and auto-rebuy.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { tablesRouter } from '../../src/routes/tables';
import type {
  AutoRebuyAck,
  RebuyAck,
  RebuyFailedPayload,
  SeatAck,
  TableStateUpdatePayload,
} from '../../src/socket/events';
import {
  addMember,
  type HttpHarness,
  ledgerRows,
  makeClub,
  makeTable,
  makeUser,
  newTag,
  sleep,
  startApi,
  startTableSockets,
  type SocketHarness,
  type TableClient,
  waitFor,
  walletCents,
} from './helpers';

const tag = newTag('rb');
let h: SocketHarness;
let api: HttpHarness;
let clubId: string;
const u: Record<string, User> = {};

/** buy-in 40–100 chips ⇒ 4,000–10,000 cents. */
const newTable = () => makeTable(clubId, { buyInMin: 40, buyInMax: 100 });

beforeAll(async () => {
  h = await startTableSockets();
  api = await startApi([['/api', tablesRouter]], '/api');
  for (const n of ['owner', 'a', 'c', 'd', 'e', 'f', 'g', 'x']) u[n] = await makeUser(tag, n);
  clubId = (await makeClub(tag, u.owner!)).id;
  await addMember(clubId, u.a!, { chipsCents: 20_000 });
  await addMember(clubId, u.c!, { chipsCents: 9_000 });
  for (const n of ['d', 'e', 'f', 'g']) await addMember(clubId, u[n]!, { chipsCents: 50_000 });
  await addMember(clubId, u.x!, { chipsCents: 50_000 });
});

afterAll(async () => {
  await api.close();
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, tableId: string, seatIndex: number, buyIn: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const rebuy = (c: TableClient, tableId: string, amountCents: unknown) =>
  new Promise<RebuyAck>((resolve) => c.emit('table:rebuy', { tableId, amountCents: amountCents as number }, resolve));
const autoRebuy = (c: TableClient, tableId: string, enabled: boolean, targetCents?: number) =>
  new Promise<AutoRebuyAck>((resolve) => c.emit('table:autoRebuy', { tableId, enabled, targetCents }, resolve));
const resync = (c: TableClient, tableId: string) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });
const stackOf = async (c: TableClient, tableId: string, userId: string) =>
  (await resync(c, tableId)).seats.find((s) => s.userId === userId)?.stack;
const rebuyRows = async (userId: string) =>
  (await ledgerRows(clubId, userId)).filter((r) => r.type === 'REBUY');

/** Play the current hand to its end: `folder` folds on every turn; everyone else checks/calls. */
async function playOut(tableId: string, observer: TableClient, byUser: Map<string, TableClient>, folder: string) {
  for (let i = 0; i < 100; i++) {
    const s = await resync(observer, tableId);
    if (!s.handInProgress) return;
    const seat = s.currentTurn >= 0 ? s.seats[s.currentTurn] : null;
    if (seat?.userId) {
      const owed = s.currentBet - seat.committedThisStreet;
      const action = seat.userId === folder ? 'FOLD' : owed > 0 ? 'CALL' : 'CHECK';
      byUser.get(seat.userId)!.emit('client:playerAction', { tableId, action, turnSeq: s.turnSeq });
    }
    await sleep(300);
  }
  throw new Error('hand never finished');
}

describe('rebuy between hands', () => {
  it('validates, caps at the table max, and debits + credits + writes REBUY atomically', async () => {
    const tableId = await newTable();
    const ca = await h.client(u.a!);
    expect(await sitDown(ca, tableId, 0, 5_000)).toMatchObject({ ok: true, balanceCents: 15_000 });

    const bad = await api.call('POST', `/tables/${tableId}/rebuy`, u.a, { amountCents: 0 });
    expect(bad).toMatchObject({ status: 400, body: { code: 'BAD_AMOUNT' } });
    expect((await api.call('POST', `/tables/${tableId}/rebuy`, u.a, { amountCents: 1.5 })).body.code).toBe('BAD_AMOUNT');
    expect((await api.call('POST', `/tables/${tableId}/rebuy`, u.a, {})).body.code).toBe('BAD_AMOUNT');
    expect(await api.call('POST', `/tables/${tableId}/rebuy`, u.a, { amountCents: 5_001 })).toMatchObject({
      status: 409,
      body: { code: 'ABOVE_TABLE_MAX' },
    });
    expect(await api.call('POST', `/tables/${tableId}/rebuy`, u.x, { amountCents: 100 })).toMatchObject({
      status: 409,
      body: { code: 'NOT_SEATED' },
    });
    expect((await api.call('POST', `/tables/${tableId}/rebuy`, undefined, { amountCents: 100 })).status).toBe(401);
    expect(await rebuyRows(u.a!.id)).toEqual([]);
    expect(await walletCents(clubId, u.a!.id)).toBe(15_000);

    const ok = await api.call('POST', `/tables/${tableId}/rebuy`, u.a, { amountCents: 3_000 });
    expect(ok).toEqual({ status: 200, body: { ok: true, stackCents: 8_000, balanceCents: 12_000 } });
    expect(await rebuy(ca, tableId, 2_000)).toEqual({ ok: true, stackCents: 10_000, balanceCents: 10_000 });
    expect(await rebuy(ca, tableId, 1)).toMatchObject({ ok: false, error: { code: 'ABOVE_TABLE_MAX' } });
    expect(await stackOf(ca, tableId, u.a!.id)).toBe(10_000);
    expect(await walletCents(clubId, u.a!.id)).toBe(10_000);
    expect(await rebuyRows(u.a!.id)).toEqual([
      { userId: u.a!.id, type: 'REBUY', amountCents: -3_000n, memo: `table_rebuy:${tableId}` },
      { userId: u.a!.id, type: 'REBUY', amountCents: -2_000n, memo: `table_rebuy:${tableId}` },
    ]);
  });

  it('parallel rebuys can neither overdraw the wallet nor overshoot the table max', async () => {
    const tableId = await newTable();
    const cc = await h.client(u.c!);
    expect(await sitDown(cc, tableId, 0, 4_000)).toMatchObject({ ok: true, balanceCents: 5_000 });

    // Wallet 5,000 covers only one of two 3,000 rebuys (each fits under the max).
    const r1 = await Promise.all([
      api.call('POST', `/tables/${tableId}/rebuy`, u.c, { amountCents: 3_000 }),
      api.call('POST', `/tables/${tableId}/rebuy`, u.c, { amountCents: 3_000 }),
    ]);
    expect(r1.map((r) => r.status).sort()).toEqual([200, 402]);
    expect(r1.find((r) => r.status === 402)!.body.code).toBe('INSUFFICIENT_FUNDS');
    expect(await walletCents(clubId, u.c!.id)).toBe(2_000);
    expect(await stackOf(cc, tableId, u.c!.id)).toBe(7_000);
    expect(await rebuyRows(u.c!.id)).toHaveLength(1);

    // Plenty of funds now; stack 7,000 — each 2,000 fits alone, only one fits together.
    await prisma.clubMember.update({
      where: { clubId_userId: { clubId, userId: u.c!.id } },
      data: { chipsCents: 50_000n },
    });
    const r2 = await Promise.all([
      api.call('POST', `/tables/${tableId}/rebuy`, u.c, { amountCents: 2_000 }),
      rebuy(cc, tableId, 2_000),
      api.call('POST', `/tables/${tableId}/rebuy`, u.c, { amountCents: 2_000 }),
    ]);
    const oks = [r2[0]!.status === 200, r2[1]!.ok, r2[2]!.status === 200].filter(Boolean);
    expect(oks).toHaveLength(1);
    expect(await stackOf(cc, tableId, u.c!.id)).toBe(9_000);
    expect(await walletCents(clubId, u.c!.id)).toBe(48_000);
    expect(await rebuyRows(u.c!.id)).toHaveLength(2);
  });
});

describe('rebuy during a hand', () => {
  it('is queued, applied at hand end; a queued rebuy that can no longer be paid fails soft', async () => {
    const tableId = await newTable();
    const cd = await h.client(u.d!);
    const ce = await h.client(u.e!);
    const byUser = new Map([[u.d!.id, cd], [u.e!.id, ce]]);
    expect(await sitDown(cd, tableId, 0, 5_000)).toMatchObject({ ok: true });
    expect(await sitDown(ce, tableId, 1, 5_000)).toMatchObject({ ok: true });
    expect((await resync(cd, tableId)).handInProgress).toBe(true);

    expect(await rebuy(cd, tableId, 2_000)).toEqual({ ok: true, queued: true });
    expect(await api.call('POST', `/tables/${tableId}/rebuy`, u.e, { amountCents: 2_000 })).toEqual({
      status: 200,
      body: { ok: true, queued: true },
    });
    // Still in the hand: nothing moved yet. Cap is still checked up front.
    expect(await rebuy(cd, tableId, 9_000)).toMatchObject({ ok: false, error: { code: 'ABOVE_TABLE_MAX' } });
    expect(await walletCents(clubId, u.d!.id)).toBe(45_000);
    // E's funds disappear before the hand ends.
    await prisma.clubMember.update({
      where: { clubId_userId: { clubId, userId: u.e!.id } },
      data: { chipsCents: 0n },
    });
    const failures: RebuyFailedPayload[] = [];
    ce.on('table:rebuyFailed', (p) => failures.push(p));

    await playOut(tableId, cd, byUser, u.d!.id);
    const hand = await waitFor(
      () => prisma.hand.findFirst({ where: { tableId }, include: { players: true } }),
      10_000,
      'hand row',
    );
    const dEnd = Number(hand.players.find((p) => p.userId === u.d!.id)!.endStackCents);
    await waitFor(async () => (await walletCents(clubId, u.d!.id)) === 43_000, 5_000, 'queued rebuy');
    expect(await stackOf(cd, tableId, u.d!.id)).toBe(dEnd + 2_000);
    expect(await rebuyRows(u.d!.id)).toHaveLength(1);

    await waitFor(async () => failures.length > 0, 5_000, 'rebuyFailed');
    expect(failures[0]).toMatchObject({ tableId, reason: 'INSUFFICIENT_FUNDS', kind: 'QUEUED' });
    expect(await rebuyRows(u.e!.id)).toEqual([]);
    expect(await walletCents(clubId, u.e!.id)).toBe(0);
  });
});

describe('auto-rebuy', () => {
  it('tops a short stack back up to the target after a hand; private to the seat; cleared on stand-up', async () => {
    const tableId = await newTable();
    const cf = await h.client(u.f!);
    const cg = await h.client(u.g!);
    const byUser = new Map([[u.f!.id, cf], [u.g!.id, cg]]);
    expect(await sitDown(cf, tableId, 0, 4_000)).toMatchObject({ ok: true }); // exactly the min

    expect(await autoRebuy(cf, tableId, true, 10_001)).toMatchObject({ ok: false, error: { code: 'ABOVE_TABLE_MAX' } });
    expect(await autoRebuy(cf, tableId, true, -5)).toMatchObject({ ok: false, error: { code: 'BAD_AMOUNT' } });
    expect(await autoRebuy(cg, tableId, true)).toMatchObject({ ok: false, error: { code: 'NOT_SEATED' } });
    expect(await autoRebuy(cf, tableId, true, 6_000)).toEqual({ ok: true });

    expect(await sitDown(cg, tableId, 1, 10_000)).toMatchObject({ ok: true }); // hand starts
    const own = (await resync(cf, tableId)).seats.find((s) => s.userId === u.f!.id)!;
    expect(own.autoRebuy).toBe(true);
    const seenByG = (await resync(cg, tableId)).seats.find((s) => s.userId === u.f!.id)!;
    expect(seenByG.autoRebuy).toBeUndefined();
    expect((await resync(cg, tableId)).seats.find((s) => s.userId === u.g!.id)!.autoRebuy).toBe(false);

    // F folds and loses a blind → below the 4,000 min → topped up to 6,000.
    await playOut(tableId, cf, byUser, u.f!.id);
    await waitFor(async () => (await rebuyRows(u.f!.id)).length === 1, 5_000, 'auto rebuy');
    const [row] = await rebuyRows(u.f!.id);
    expect(row!.memo).toBe(`table_auto_rebuy:${tableId}`);
    const topUp = -Number(row!.amountCents);
    expect([2_100, 2_200]).toContain(topUp); // lost the SB or the BB
    expect(await stackOf(cf, tableId, u.f!.id)).toBe(6_000);
    expect(await walletCents(clubId, u.f!.id)).toBe(46_000 - topUp);
    // G (no auto-rebuy) is untouched.
    expect(await rebuyRows(u.g!.id)).toEqual([]);

    // Stand up clears it.
    cf.emit('client:standUp', { tableId });
    await sleep(300);
    expect(await sitDown(cf, tableId, 0, 4_000)).toMatchObject({ ok: true });
    expect((await resync(cf, tableId)).seats.find((s) => s.userId === u.f!.id)!.autoRebuy).toBe(false);
  });
});
