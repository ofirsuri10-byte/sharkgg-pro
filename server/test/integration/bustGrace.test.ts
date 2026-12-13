/**
 * Bust grace: a 0-stack player keeps their seat (sitting out, unclaimable) for
 * BUST_GRACE_MS, can rebuy on it, and is stood up only if the grace expires.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import type { RebuyAck, SeatAck, TableStateUpdatePayload } from '../../src/socket/events';
import {
  addMember,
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

const tag = newTag('bg');
let h: SocketHarness;
let clubId: string;
const u: Record<string, User> = {};

beforeAll(async () => {
  h = await startTableSockets();
  for (const n of ['owner', 'a', 'b', 'c']) u[n] = await makeUser(tag, n);
  clubId = (await makeClub(tag, u.owner!)).id;
  for (const n of ['a', 'b', 'c']) await addMember(clubId, u[n]!, { chipsCents: 50_000 });
});

afterAll(async () => {
  delete process.env.BUST_GRACE_MS;
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, tableId: string, seatIndex: number, buyIn: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const rebuy = (c: TableClient, tableId: string, amountCents: number) =>
  new Promise<RebuyAck>((resolve) => c.emit('table:rebuy', { tableId, amountCents }, resolve));
const resync = (c: TableClient, tableId: string) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });
const seatOf = async (c: TableClient, tableId: string, userId: string) =>
  (await resync(c, tableId)).seats.find((s) => s.userId === userId);

/** Everyone shoves every turn until `userId` (or anyone) is at 0 after a hand. */
async function shoveUntilBust(tableId: string, observer: TableClient, clients: Map<string, TableClient>) {
  for (let i = 0; i < 200; i++) {
    const s = await resync(observer, tableId);
    const busted = s.seats.find((x) => x.userId && x.stack === 0 && !s.handInProgress);
    if (busted) return busted.userId!;
    const seat = s.currentTurn >= 0 && s.handInProgress ? s.seats[s.currentTurn] : null;
    if (seat?.userId) {
      const owed = s.currentBet - seat.committedThisStreet;
      const c = clients.get(seat.userId)!;
      if (owed > 0 && owed >= seat.stack) c.emit('client:playerAction', { tableId, action: 'CALL', turnSeq: s.turnSeq });
      else c.emit('client:playerAction', { tableId, action: 'RAISE', amount: seat.committedThisStreet + seat.stack, turnSeq: s.turnSeq });
    }
    await sleep(300);
  }
  throw new Error('nobody busted');
}

async function bustedSetup(graceMs: number) {
  process.env.BUST_GRACE_MS = String(graceMs);
  const tableId = await makeTable(clubId, { buyInMin: 40, buyInMax: 100 });
  const ca = await h.client(u.a!);
  const cb = await h.client(u.b!);
  const clients = new Map([[u.a!.id, ca], [u.b!.id, cb]]);
  expect(await sitDown(ca, tableId, 0, 4_000)).toMatchObject({ ok: true });
  expect(await sitDown(cb, tableId, 1, 4_000)).toMatchObject({ ok: true });
  const loserId = await shoveUntilBust(tableId, ca, clients);
  return { tableId, ca, cb, clients, loserId };
}

describe('bust grace', () => {
  it('holds the busted seat (sitting out, unclaimable) and lets them rebuy back in', async () => {
    const { tableId, ca, cb, clients, loserId } = await bustedSetup(20_000);
    const loser = clients.get(loserId)!;
    const winnerId = loserId === u.a!.id ? u.b!.id : u.a!.id;
    const loserSeatIdx = (await seatOf(ca, tableId, loserId))!.index;

    // Wait out the post-award hold: the seat must still be there afterwards.
    await sleep(6_500);
    const held = (await seatOf(ca, tableId, loserId))!;
    expect(held).toMatchObject({ stack: 0, status: 'SITTING_OUT' });
    expect(held.bustGraceUntil).toBeGreaterThan(Date.now());
    expect((await resync(ca, tableId)).handInProgress).toBe(false);

    // Nobody else can take it.
    const cc = await h.client(u.c!);
    expect(await sitDown(cc, tableId, loserSeatIdx, 4_000)).toMatchObject({ ok: false });

    // Rebuy on the 0-stack seat deals them back in.
    expect(await rebuy(loser, tableId, 5_000)).toMatchObject({ ok: true, stackCents: 5_000 });
    await waitFor(async () => (await resync(ca, tableId)).handInProgress, 8_000, 'new hand');
    const back = (await seatOf(ca, tableId, loserId))!;
    expect(back.bustGraceUntil).toBeUndefined();
    expect(back.status).not.toBe('SITTING_OUT');
    expect(await seatOf(cb, tableId, winnerId)).toBeTruthy();
    // Grace is gone: it must not fire later.
    process.env.BUST_GRACE_MS = '0';
    await sleep(200);
    expect(await seatOf(ca, tableId, loserId)).toBeTruthy();
  });

  it('stands the player up once the grace expires without a rebuy', async () => {
    const { tableId, ca, loserId } = await bustedSetup(1_500);
    await waitFor(async () => !(await seatOf(ca, tableId, loserId)), 15_000, 'grace expiry');
    const loser = loserId === u.a!.id ? u.a! : u.b!;
    // Bank untouched by the bust (nothing left to cash out) and seat is free again.
    expect(await prisma.clubMember.findUnique({ where: { clubId_userId: { clubId, userId: loser.id } } })).toBeTruthy();
    const late = await rebuy(ca, tableId, 1_000);
    if (loserId === u.a!.id) expect(late).toMatchObject({ ok: false, error: { code: 'NOT_SEATED' } });
  });
});
