/**
 * One user, two sockets in the same table room (second tab / a reconnect that
 * beat the old transport's close). Closing one must not touch the seat at
 * all. When the *last* socket closes the seat is still kept: the player is
 * flagged disconnected and a reconnect grace starts (see
 * `disconnectGrace.test.ts`) — nobody is stood up, sat out or cashed out.
 */
import type { AddressInfo } from 'node:net';
import { createServer, type Server as HttpServer } from 'node:http';

import type { User } from '@prisma/client';
import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  _resetLiveTables,
  getUserInPlayCents,
  registerTableHandlers,
  setIo,
} from '../../src/controllers/TableController';
import { prisma } from '../../src/lib/prisma';
import { tableMoneyFromWholeChips } from '../../src/services/TableService';
import type {
  ClientToServerEvents,
  InterServerEvents,
  SeatAck,
  SeatUpdatePayload,
  ServerToClientEvents,
  SocketData,
  TableStateUpdatePayload,
} from '../../src/socket/events';
import { addMember, makeClub, makeUser, newTag, walletCents } from './helpers';

type Client = ClientSocket<ServerToClientEvents, ClientToServerEvents>;

const tag = newTag('dc');
let http: HttpServer;
let io: Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
let url: string;
let clubId: string;
let tableId: string;
const u: Record<string, User> = {};
const clients: Client[] = [];

const WALLET = 100_000;
const BUY_IN = 5_000;

beforeAll(async () => {
  http = createServer();
  io = new Server(http);
  setIo(io);
  // Test auth: trust the handshake's user id (the real JWT check lives in index.ts).
  io.use((socket, next) => {
    const { userId, nickname } = socket.handshake.auth as { userId: string; nickname: string };
    socket.data.userId = userId;
    socket.data.nickname = nickname;
    next();
  });
  io.on('connection', (socket) => registerTableHandlers(io, socket));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  for (const n of ['owner', 'shook', 'bob']) u[n] = await makeUser(tag, n);
  const club = await makeClub(tag, u.owner!);
  clubId = club.id;
  await addMember(club.id, u.shook!, { chipsCents: WALLET });
  await addMember(club.id, u.bob!, { chipsCents: WALLET });
  tableId = (
    await prisma.table.create({
      data: {
        clubId: club.id,
        gameType: 'NLH',
        ...tableMoneyFromWholeChips({ smallBlind: 1, bigBlind: 2, buyInMin: 40, buyInMax: 800, fee: 0, feeCap: 0 }),
        maxPlayers: 6,
        actionTime: 30,
      },
    })
  ).id;
});

afterAll(async () => {
  for (const c of clients) c.disconnect();
  _resetLiveTables();
  io.close();
  await new Promise((resolve) => http.close(resolve));
  await prisma.$disconnect();
});

async function client(user: User): Promise<Client> {
  const c: Client = connect(url, {
    auth: { userId: user.id, nickname: user.nickname },
    transports: ['websocket'],
    forceNew: true,
  });
  clients.push(c);
  await new Promise<void>((resolve, reject) => {
    c.once('connect', () => resolve());
    c.once('connect_error', reject);
  });
  return c;
}

const join = (c: Client, payload: { tableId: string; buyIn?: number }) =>
  new Promise<SeatAck>((resolve) => c.emit('client:joinTable', payload, resolve));
const sitDown = (c: Client, seatIndex: number, buyIn: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const resync = (c: Client) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('disconnect with another socket of the same user still at the table', () => {
  it('keeps the seat and the hand; the last socket closing starts the reconnect grace (seat, stack and deal kept)', async () => {
    const shook1 = await client(u.shook!);
    const bob = await client(u.bob!);
    expect(await sitDown(shook1, 0, BUY_IN)).toMatchObject({ ok: true, seatIndex: 0 });
    expect(await sitDown(bob, 1, BUY_IN)).toMatchObject({ ok: true, seatIndex: 1 });
    const shook2 = await client(u.shook!);
    expect(await join(shook2, { tableId, buyIn: 0 })).toMatchObject({ ok: true });

    const before = await resync(bob);
    expect(before.handInProgress).toBe(true);
    const handNumber = before.handNumber;

    const seatUpdates: SeatUpdatePayload[] = [];
    bob.on('server:seatUpdate', (p) => seatUpdates.push(p));

    // Transport close of the first socket — the second is still in the room.
    shook1.disconnect();
    await sleep(150);

    const after = await resync(shook2);
    const seat = after.seats.find((s) => s.userId === u.shook!.id);
    expect(seat, 'seat must survive').toBeDefined();
    expect(seat!.index).toBe(0);
    expect(after.handInProgress).toBe(true);
    expect(after.handNumber).toBe(handNumber); // hand was not awarded
    expect(getUserInPlayCents(u.shook!.id)).toBeGreaterThan(0);
    expect(seatUpdates).toEqual([]);
    expect(await walletCents(clubId, u.shook!.id)).toBe(WALLET - BUY_IN);

    // Now the last socket goes — the seat is KEPT and the reconnect grace
    // (default 60s) starts: flagged disconnected, still in the hand, not sat
    // out, not cashed out.
    const inPlay = getUserInPlayCents(u.shook!.id);
    shook2.disconnect();
    await sleep(300);
    expect(seatUpdates).toEqual([{ tableId, seatIndex: 0, userId: u.shook!.id, reason: 'DISCONNECTED' }]);
    expect(getUserInPlayCents(u.shook!.id)).toBe(inPlay);
    const state = await resync(bob);
    const kept = state.seats.find((s) => s.userId === u.shook!.id);
    expect(kept).toMatchObject({ index: 0, disconnected: true });
    expect(kept!.disconnectGraceUntil).toBeGreaterThan(Date.now());
    expect(kept!.status).not.toBe('SITTING_OUT');
    expect(kept!.sittingOutNextHand).toBeFalsy();
    expect(state.handInProgress).toBe(true);
    expect(state.handNumber).toBe(handNumber); // still the same hand — not folded/awarded
    expect(await walletCents(clubId, u.shook!.id)).toBe(WALLET - BUY_IN);

    // Rejoining within the grace restores the same seat; explicit standUp cashes out.
    const shook3 = await client(u.shook!);
    expect(await join(shook3, { tableId })).toMatchObject({ ok: true, seatIndex: 0 });
    expect(seatUpdates).toContainEqual({ tableId, seatIndex: 0, userId: u.shook!.id, reason: 'RECONNECTED' });
    const back = (await resync(bob)).seats.find((s) => s.userId === u.shook!.id);
    expect(back!.disconnected).toBeUndefined();
    expect(back!.disconnectGraceUntil).toBeUndefined();
    shook3.emit('client:standUp', { tableId });
    await sleep(300);
    expect(getUserInPlayCents(u.shook!.id)).toBe(0);
    const wallet = await walletCents(clubId, u.shook!.id);
    expect(wallet).toBeGreaterThan(WALLET - BUY_IN);
    expect(wallet).toBeLessThanOrEqual(WALLET);
  });

  it('client:leaveTable keeps the seat and stack', async () => {
    const shook = await client(u.shook!);
    const bob = await client(u.bob!);
    await join(shook, { tableId });
    await join(bob, { tableId });
    const inPlayBefore = getUserInPlayCents(u.bob!.id);
    expect(inPlayBefore).toBeGreaterThan(0);
    bob.emit('client:leaveTable', { tableId });
    await sleep(200);
    expect(getUserInPlayCents(u.bob!.id)).toBe(inPlayBefore);
    const state = await resync(shook);
    expect(state.seats.some((s) => s.userId === u.bob!.id)).toBe(true);
  });
});
