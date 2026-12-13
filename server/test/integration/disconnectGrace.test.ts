/**
 * Reconnect grace: when a seated player's last socket drops the seat is held
 * for DISCONNECT_GRACE_MS. During the grace they stay dealt in (cards kept,
 * turns played by the normal action clock) and any new socket of the same
 * user restores them. Only when the grace expires are they sat out — chips
 * stay at the table, nothing is cashed out, nothing is lost.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import type {
  ActionTimeoutPayload,
  SeatAck,
  SeatUpdatePayload,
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
  startTableSockets,
  type SocketHarness,
  type TableClient,
  waitFor,
  walletCents,
} from './helpers';

const tag = newTag('dg');
let h: SocketHarness;
let clubId: string;
const u: Record<string, User> = {};

const WALLET = 50_000;
const BUY_IN = 5_000;

beforeAll(async () => {
  h = await startTableSockets();
  u.owner = await makeUser(tag, 'owner');
  clubId = (await makeClub(tag, u.owner)).id;
});

afterAll(async () => {
  delete process.env.DISCONNECT_GRACE_MS;
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, tableId: string, seatIndex: number, buyIn: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const join = (c: TableClient, tableId: string) =>
  new Promise<SeatAck>((resolve) => c.emit('client:joinTable', { tableId }, resolve));
const resync = (c: TableClient, tableId: string) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });
const seatOf = (s: TableStateUpdatePayload, userId: string) => s.seats.find((x) => x.userId === userId);
/** Every cent at the table: stacks + the pot. */
const chipsOnTable = (s: TableStateUpdatePayload) => s.seats.reduce((n, x) => n + x.stack, 0) + s.pot;

/**
 * Two fresh players (so no test sees another's seats or ledger rows) on a
 * fresh heads-up table — a in seat 0, b in seat 1 — with a hand running.
 * Returns the clients keyed by user id.
 */
let round = 0;
async function headsUp(graceMs: number, actionTime = 30) {
  process.env.DISCONNECT_GRACE_MS = String(graceMs);
  round += 1;
  for (const n of ['a', 'b']) {
    u[n] = await makeUser(tag, `${n}${round}`);
    await addMember(clubId, u[n]!, { chipsCents: WALLET });
  }
  const tableId = await makeTable(clubId, { actionTime });
  const ca = await h.client(u.a!);
  const cb = await h.client(u.b!);
  expect(await sitDown(ca, tableId, 0, BUY_IN)).toMatchObject({ ok: true, seatIndex: 0 });
  expect(await sitDown(cb, tableId, 1, BUY_IN)).toMatchObject({ ok: true, seatIndex: 1 });
  const state = await resync(ca, tableId);
  expect(state.handInProgress).toBe(true);
  expect(chipsOnTable(state)).toBe(2 * BUY_IN);
  return { tableId, ca, cb, clients: new Map([[u.a!.id, ca], [u.b!.id, cb]]) };
}

describe('disconnect grace', () => {
  it('drop + reconnect within the grace keeps the seat, the stack and the cards', async () => {
    const { tableId, ca, cb } = await headsUp(1_500);
    const mine = seatOf(await resync(ca, tableId), u.a!.id)!;
    expect(mine.holeCards).toHaveLength(2);
    const handNumber = (await resync(cb, tableId)).handNumber;

    const seatUpdates: SeatUpdatePayload[] = [];
    cb.on('server:seatUpdate', (p) => seatUpdates.push(p));

    ca.disconnect();
    const dropped = await waitFor(async () => {
      const s = seatOf(await resync(cb, tableId), u.a!.id);
      return s?.disconnected ? s : null;
    }, 3_000, 'disconnected flag');
    expect(dropped).toMatchObject({ index: 0, status: mine.status, stack: mine.stack });
    expect(dropped.disconnectGraceUntil).toBeGreaterThan(Date.now());
    expect(dropped.sittingOutNextHand).toBeFalsy();
    expect(dropped.holeCards).toEqual([]); // still private to the dropped player
    expect(seatUpdates).toEqual([{ tableId, seatIndex: 0, userId: u.a!.id, reason: 'DISCONNECTED' }]);

    // Same user, a brand-new socket ("any device").
    const ca2 = await h.client(u.a!);
    expect(await join(ca2, tableId)).toMatchObject({ ok: true, seatIndex: 0, stack: mine.stack });
    const restored = await resync(ca2, tableId);
    expect(restored.handNumber).toBe(handNumber);
    expect(restored.handInProgress).toBe(true);
    const back = seatOf(restored, u.a!.id)!;
    expect(back.holeCards).toEqual(mine.holeCards);
    expect(back).toMatchObject({ index: 0, status: mine.status, stack: mine.stack });
    expect(back.disconnected).toBeUndefined();
    expect(back.disconnectGraceUntil).toBeUndefined();
    expect(seatUpdates).toContainEqual({ tableId, seatIndex: 0, userId: u.a!.id, reason: 'RECONNECTED' });

    // The cancelled grace must never fire: well past it, still not sat out.
    await sleep(1_800);
    const later = await resync(ca2, tableId);
    const still = seatOf(later, u.a!.id)!;
    expect(still.status).not.toBe('SITTING_OUT');
    expect(still.sittingOutNextHand).toBeFalsy();
    expect(seatUpdates.some((p) => p.reason === 'SIT_OUT')).toBe(false);
    expect(chipsOnTable(later)).toBe(2 * BUY_IN);
    expect(await walletCents(clubId, u.a!.id)).toBe(WALLET - BUY_IN);
  });

  it('a drop during your own turn times out on the normal action clock', async () => {
    const { tableId, clients } = await headsUp(60_000, 5);
    const anyClient = [...clients.values()][0]!;
    const before = await resync(anyClient, tableId);
    const actorId = before.seats[before.currentTurn]!.userId!;
    const actor = clients.get(actorId)!;
    const otherId = [...clients.keys()].find((id) => id !== actorId)!;
    const other = clients.get(otherId)!;
    const committed = seatOf(before, actorId)!.committedThisHand;

    const timeout = new Promise<ActionTimeoutPayload>((resolve) => other.once('server:actionTimeout', resolve));
    const droppedAt = Date.now();
    actor.disconnect();

    // No instant fold: shortly after the drop it is still their turn, same hand.
    await sleep(500);
    const mid = await resync(other, tableId);
    expect(mid.handNumber).toBe(before.handNumber);
    expect(mid.handInProgress).toBe(true);
    expect(mid.seats[mid.currentTurn]!.userId).toBe(actorId);
    expect(seatOf(mid, actorId)).toMatchObject({ disconnected: true, status: 'ACTIVE' });

    // Preflop, facing the big blind ⇒ the clock auto-FOLDs (it would CHECK if free).
    expect(await timeout).toMatchObject({ tableId, userId: actorId, autoAction: 'FOLD' });
    expect(Date.now() - droppedAt).toBeGreaterThan(3_500); // the full clock, not cut short

    const after = await resync(other, tableId);
    const seat = seatOf(after, actorId)!;
    // Only the blind they had already posted is gone; the seat is still theirs.
    expect(seat.stack).toBe(BUY_IN - committed);
    expect(seat.disconnected).toBe(true);
    expect(seat.sittingOutNextHand).toBeFalsy();
    expect(chipsOnTable(after)).toBe(2 * BUY_IN);

    // Still inside the grace ⇒ dealt into the next hand as well.
    const next = await waitFor(async () => {
      const s = await resync(other, tableId);
      return s.handInProgress && s.handNumber > before.handNumber ? s : null;
    }, 10_000, 'next hand');
    expect(seatOf(next, actorId)).toMatchObject({ status: 'ACTIVE', disconnected: true });
    expect(chipsOnTable(next)).toBe(2 * BUY_IN);
    expect(await walletCents(clubId, actorId)).toBe(WALLET - BUY_IN);
  }, 40_000);

  it('grace expiry sits the player out with their chips still at the table — no chip loss', async () => {
    const { tableId, ca, cb } = await headsUp(600);
    const seatUpdates: SeatUpdatePayload[] = [];
    cb.on('server:seatUpdate', (p) => seatUpdates.push(p));
    const stackBefore = seatOf(await resync(cb, tableId), u.a!.id)!.stack;

    ca.disconnect();
    const out = await waitFor(async () => {
      const s = await resync(cb, tableId);
      return seatOf(s, u.a!.id)?.sittingOutNextHand ? s : null;
    }, 5_000, 'sit-out after grace');
    const seat = seatOf(out, u.a!.id)!;
    // Sat out, not stood up: seat + stack stay, nothing went back to the wallet.
    expect(seat).toMatchObject({ index: 0, stack: stackBefore, disconnected: true });
    expect(seat.disconnectGraceUntil).toBeUndefined();
    expect(seatUpdates.map((p) => p.reason)).toEqual(['DISCONNECTED', 'SIT_OUT']);
    expect(chipsOnTable(out)).toBe(2 * BUY_IN);
    expect(await walletCents(clubId, u.a!.id)).toBe(WALLET - BUY_IN);
    expect((await ledgerRows(clubId, u.a!.id)).filter((r) => r.type === 'CASH_OUT')).toEqual([]);
    // The hand they were in was not killed by the expiry.
    expect(out.handInProgress).toBe(true);

    // Coming back after the grace: same seat, sat back in.
    const ca2 = await h.client(u.a!);
    expect(await join(ca2, tableId)).toMatchObject({ ok: true, seatIndex: 0 });
    const back = seatOf(await resync(ca2, tableId), u.a!.id)!;
    expect(back.sittingOutNextHand).toBeFalsy();
    expect(back.disconnected).toBeUndefined();
    expect(seatUpdates.at(-1)).toMatchObject({ userId: u.a!.id, reason: 'SIT_IN' });

    // Cash everyone out: every cent bought in comes back (fee-less table).
    ca2.emit('client:standUp', { tableId });
    await waitFor(async () => !seatOf(await resync(cb, tableId), u.a!.id), 5_000, 'a stood up');
    cb.emit('client:standUp', { tableId });
    await waitFor(
      async () => (await walletCents(clubId, u.a!.id)) + (await walletCents(clubId, u.b!.id)) === 2 * WALLET,
      5_000,
      'all chips back in the wallets',
    );
  });

  it('DISCONNECT_GRACE_MS=0 sits the player out at once (seat and stack still kept)', async () => {
    const { tableId, ca, cb } = await headsUp(0);
    ca.disconnect();
    const out = await waitFor(async () => {
      const s = await resync(cb, tableId);
      return seatOf(s, u.a!.id)?.sittingOutNextHand ? s : null;
    }, 3_000, 'immediate sit-out');
    expect(seatOf(out, u.a!.id)).toMatchObject({ index: 0, disconnected: true });
    expect(chipsOnTable(out)).toBe(2 * BUY_IN);
    expect(await walletCents(clubId, u.a!.id)).toBe(WALLET - BUY_IN);
  });
});
