/**
 * Live lobby: club members get `server:clubTableUpdate` whenever a table's
 * seated count changes or a hand starts / ends, and
 * `GET /api/clubs/:clubId/tables` reports the same live numbers.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { clubLobbyRoom } from '../../src/controllers/TableController';
import type {
  ClubTableUpdatePayload,
  SeatAck,
  TableStateUpdatePayload,
  WatchClubAck,
} from '../../src/socket/events';
import {
  addMember,
  makeClub,
  makeTable,
  makeUser,
  newTag,
  sleep,
  startClubApi,
  startTableSockets,
  type HttpHarness,
  type SocketHarness,
  type TableClient,
  waitFor,
} from './helpers';

const tag = newTag('ll');
let h: SocketHarness;
let api: HttpHarness;
let clubId: string;
let otherClubId: string;
const u: Record<string, User> = {};

const WALLET = 50_000;
const BUY_IN = 5_000;

beforeAll(async () => {
  h = await startTableSockets();
  api = await startClubApi();
  u.owner = await makeUser(tag, 'owner');
  clubId = (await makeClub(tag, u.owner)).id;
  u.otherOwner = await makeUser(tag, 'otherOwner');
  otherClubId = (await makeClub(`${tag}x`, u.otherOwner)).id;
  for (const n of ['a', 'b', 'watcher', 'leaver']) {
    u[n] = await makeUser(tag, n);
    await addMember(clubId, u[n]!, { chipsCents: n === 'leaver' ? 0 : WALLET });
  }
  u.outsider = await makeUser(tag, 'outsider');
});

afterAll(async () => {
  await api.close();
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, tableId: string, seatIndex: number, buyIn = BUY_IN) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const watch = (c: TableClient, id: string) =>
  new Promise<WatchClubAck>((resolve) => c.emit('client:watchClub', { clubId: id }, resolve));
const resync = (c: TableClient, tableId: string) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });

/** Every lobby update `c` receives from now on, in order. */
function record(c: TableClient): ClubTableUpdatePayload[] {
  const events: ClubTableUpdatePayload[] = [];
  c.on('server:clubTableUpdate', (p) => events.push(p));
  return events;
}

/** Wait until the latest update for `tableId` matches `want`. */
function lastIs(
  events: ClubTableUpdatePayload[],
  tableId: string,
  want: Partial<ClubTableUpdatePayload>,
) {
  return waitFor(
    async () => {
      const last = events.filter((e) => e.tableId === tableId).at(-1);
      return (
        last &&
        Object.entries(want).every(([k, v]) => last[k as keyof ClubTableUpdatePayload] === v) &&
        last
      );
    },
    5_000,
    `lobby update ${JSON.stringify(want)} (got ${JSON.stringify(events.filter((e) => e.tableId === tableId))})`,
  );
}

async function restTable(user: User, tableId: string) {
  const res = await api.call('GET', `/${clubId}/tables`, user);
  expect(res.status).toBe(200);
  return (res.body as any[]).find((t) => t.id === tableId);
}

describe('live lobby', () => {
  it('pushes seat and hand changes to club watchers; REST reports the same counts', async () => {
    const tableId = await makeTable(clubId);
    const watcher = await h.client(u.watcher!);
    const events = record(watcher);

    // Nobody has opened the table yet: REST says empty + idle, snapshot is empty.
    expect(await restTable(u.watcher!, tableId)).toMatchObject({
      seatedCount: 0,
      maxSeats: 6,
      handRunning: false,
    });
    const ack = await watch(watcher, clubId);
    expect(ack).toMatchObject({ ok: true, clubId });
    expect(ack.ok && ack.tables.some((t) => t.tableId === tableId)).toBe(false);

    const ca = await h.client(u.a!);
    const cb = await h.client(u.b!);

    // First player sits: 1/6, no hand.
    expect(await sitDown(ca, tableId, 0)).toMatchObject({ ok: true });
    expect(await lastIs(events, tableId, { seatedCount: 1, handRunning: false })).toEqual({
      clubId,
      tableId,
      seatedCount: 1,
      maxSeats: 6,
      handRunning: false,
    });
    expect(await restTable(u.watcher!, tableId)).toMatchObject({
      seatedCount: 1,
      maxSeats: 6,
      handRunning: false,
    });

    // Second player sits: 2/6 and the hand starts.
    expect(await sitDown(cb, tableId, 1)).toMatchObject({ ok: true });
    await lastIs(events, tableId, { seatedCount: 2, handRunning: true });
    expect(await restTable(u.owner!, tableId)).toMatchObject({
      seatedCount: 2,
      maxSeats: 6,
      handRunning: true,
    });

    // A late watcher gets the current numbers in the ack.
    const late = await h.client(u.owner!);
    const lateAck = await watch(late, clubId);
    expect(lateAck.ok && lateAck.tables.find((t) => t.tableId === tableId)).toEqual({
      clubId,
      tableId,
      seatedCount: 2,
      maxSeats: 6,
      handRunning: true,
    });

    // A plain action that neither ends the hand nor moves a seat is not a lobby event.
    const before = events.length;
    const state = await resync(ca, tableId);
    const actor = state.seats[state.currentTurn]!.userId === u.a!.id ? ca : cb;
    actor.emit('client:playerAction', { tableId, action: 'CALL', turnSeq: state.turnSeq });
    await waitFor(async () => (await resync(ca, tableId)).currentTurn !== state.currentTurn, 5_000, 'turn to pass');
    expect(events.length).toBe(before);

    // The hand ends (fold): handRunning flips to false, both still seated.
    const s2 = await resync(ca, tableId);
    expect(s2.handInProgress).toBe(true);
    const folder = s2.seats[s2.currentTurn]!.userId === u.a!.id ? ca : cb;
    folder.emit('client:playerAction', { tableId, action: 'FOLD', turnSeq: s2.turnSeq });
    await lastIs(events, tableId, { seatedCount: 2, handRunning: false });
    expect(await restTable(u.watcher!, tableId)).toMatchObject({ seatedCount: 2, handRunning: false });

    // Standing up frees the seats.
    ca.emit('client:standUp', { tableId });
    await lastIs(events, tableId, { seatedCount: 1, handRunning: false });
    cb.emit('client:standUp', { tableId });
    await lastIs(events, tableId, { seatedCount: 0, handRunning: false });
    expect(await restTable(u.watcher!, tableId)).toMatchObject({ seatedCount: 0, handRunning: false });

    // Only real changes were sent: no two consecutive identical updates.
    const mine = events.filter((e) => e.tableId === tableId);
    for (let i = 1; i < mine.length; i++) expect(mine[i]).not.toEqual(mine[i - 1]);
  });

  it('subscribes a member to their clubs at connect, without an explicit watch', async () => {
    const tableId = await makeTable(clubId);
    const watcher = await h.client(u.watcher!);
    const events = record(watcher);
    await waitFor(
      async () => h.io.sockets.adapter.rooms.get(clubLobbyRoom(clubId))?.has(watcher.id!),
      5_000,
      'auto-subscribe',
    );

    const ca = await h.client(u.a!);
    expect(await sitDown(ca, tableId, 2)).toMatchObject({ ok: true });
    await lastIs(events, tableId, { seatedCount: 1, maxSeats: 6, handRunning: false });
    ca.emit('client:standUp', { tableId });
    await lastIs(events, tableId, { seatedCount: 0 });
  });

  it('refuses non-members and never sends them another club\'s updates', async () => {
    const tableId = await makeTable(clubId);
    const outsider = await h.client(u.outsider!);
    const otherOwner = await h.client(u.otherOwner!);
    const outsiderEvents = record(outsider);
    const otherEvents = record(otherOwner);

    expect(await watch(outsider, clubId)).toMatchObject({
      ok: false,
      error: { code: 'NOT_CLUB_MEMBER' },
    });
    expect(await watch(outsider, '')).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    // A member of a different club watches only their own.
    expect(await watch(otherOwner, otherClubId)).toMatchObject({ ok: true, tables: [] });

    const member = await h.client(u.watcher!);
    const memberEvents = record(member);
    expect(await watch(member, clubId)).toMatchObject({ ok: true });

    const ca = await h.client(u.a!);
    expect(await sitDown(ca, tableId, 0)).toMatchObject({ ok: true });
    await lastIs(memberEvents, tableId, { seatedCount: 1 });
    await sleep(150);
    expect(outsiderEvents).toEqual([]);
    expect(otherEvents).toEqual([]);

    ca.emit('client:standUp', { tableId });
    await lastIs(memberEvents, tableId, { seatedCount: 0 });
  });

  it('stops the feed on unwatch and when the member leaves the club', async () => {
    const tableId = await makeTable(clubId);
    const leaver = await h.client(u.leaver!);
    const leaverEvents = record(leaver);
    const unwatcher = await h.client(u.b!);
    const unwatcherEvents = record(unwatcher);
    const member = await h.client(u.watcher!);
    const memberEvents = record(member);
    for (const c of [leaver, unwatcher, member]) expect(await watch(c, clubId)).toMatchObject({ ok: true });

    const ca = await h.client(u.a!);
    expect(await sitDown(ca, tableId, 0)).toMatchObject({ ok: true });
    await lastIs(leaverEvents, tableId, { seatedCount: 1 });
    await lastIs(unwatcherEvents, tableId, { seatedCount: 1 });

    unwatcher.emit('client:unwatchClub', { clubId });
    const left = await api.call('POST', `/${clubId}/leave`, u.leaver!);
    expect(left.status).toBe(200);
    await waitFor(
      async () => {
        const room = h.io.sockets.adapter.rooms.get(clubLobbyRoom(clubId));
        return !room?.has(leaver.id!) && !room?.has(unwatcher.id!);
      },
      5_000,
      'sockets to leave the lobby room',
    );

    ca.emit('client:standUp', { tableId });
    await lastIs(memberEvents, tableId, { seatedCount: 0 });
    await sleep(150);
    expect(leaverEvents.filter((e) => e.tableId === tableId).at(-1)).toMatchObject({ seatedCount: 1 });
    expect(unwatcherEvents.filter((e) => e.tableId === tableId).at(-1)).toMatchObject({ seatedCount: 1 });
    // And the ex-member can't re-subscribe.
    expect(await watch(leaver, clubId)).toMatchObject({ ok: false, error: { code: 'NOT_CLUB_MEMBER' } });
  });
});
