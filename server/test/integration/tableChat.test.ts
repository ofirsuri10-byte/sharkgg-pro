/**
 * `table:chat` / `table:emote` end to end: a real Socket.io server running
 * `registerTableHandlers`, real `socket.io-client` connections, a real table
 * row in the test DB.
 */
import type { AddressInfo } from 'node:net';
import { createServer, type Server as HttpServer } from 'node:http';

import type { User } from '@prisma/client';
import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  _resetLiveTables,
  registerTableHandlers,
  setIo,
} from '../../src/controllers/TableController';
import { prisma } from '../../src/lib/prisma';
import { tableMoneyFromWholeChips } from '../../src/services/TableService';
import type {
  ClientToServerEvents,
  InterServerEvents,
  SeatAck,
  ServerToClientEvents,
  SocketData,
  TableChatAck,
  TableChatMessage,
  TableEmoteBroadcast,
  TableStateUpdatePayload,
} from '../../src/socket/events';
import { CHAT_MIN_GAP_MS } from '../../src/socket/tableChat';
import { addMember, makeClub, makeUser, newTag } from './helpers';

type Client = ClientSocket<ServerToClientEvents, ClientToServerEvents>;

const tag = newTag('chat');
let http: HttpServer;
let io: Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
let url: string;
let tableId: string;
let otherTableId: string;
const u: Record<string, User> = {};
const clients: Client[] = [];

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

  for (const n of ['owner', 'alice', 'bob', 'eve']) u[n] = await makeUser(tag, n);
  const club = await makeClub(tag, u.owner!);
  await addMember(club.id, u.alice!, { chipsCents: 100_000 });
  await addMember(club.id, u.bob!);
  const mk = () =>
    prisma.table.create({
      data: {
        clubId: club.id,
        gameType: 'NLH',
        ...tableMoneyFromWholeChips({ smallBlind: 1, bigBlind: 2, buyInMin: 40, buyInMax: 800, fee: 0, feeCap: 0 }),
        maxPlayers: 6,
        actionTime: 30,
      },
    });
  tableId = (await mk()).id;
  otherTableId = (await mk()).id;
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
const sitDown = (c: Client, seatIndex: number, buyIn: number, table = tableId) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId: table, seatIndex, buyIn }, resolve));
const chat = (c: Client, text: unknown, table = tableId) =>
  new Promise<TableChatAck>((resolve) => c.emit('table:chat', { tableId: table, text: text as string }, resolve));
const emote = (c: Client, e: unknown, table = tableId) =>
  new Promise<TableChatAck>((resolve) =>
    c.emit('table:emote', { tableId: table, emote: e as TableEmoteBroadcast['emote'] }, resolve),
  );
const next = <T>(c: Client, event: 'table:chat' | 'table:emote' | 'server:tableStateUpdate') =>
  new Promise<T>((resolve) => c.once(event as never, resolve as never));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('table chat + emotes over Socket.io', () => {
  let alice: Client;
  let bob: Client;

  it('a socket that has not joined the table cannot chat', async () => {
    alice = await client(u.alice!);
    const ack = await chat(alice, 'hello?');
    expect(ack).toEqual({ ok: false, error: { code: 'NOT_AT_TABLE', message: expect.any(String) } });
  });

  it('seated player + spectator: a message reaches both with {id, userId, nickname, text, ts}', async () => {
    const seatAck = await sitDown(alice, 0, 5_000);
    expect(seatAck).toMatchObject({ ok: true, seatIndex: 0, chatHistory: [] });
    bob = await client(u.bob!);
    const spectate = await join(bob, { tableId, buyIn: 0 });
    expect(spectate).toMatchObject({ ok: true, seatIndex: null, chatHistory: [] });

    const atAlice = next<TableChatMessage>(alice, 'table:chat');
    const atBob = next<TableChatMessage>(bob, 'table:chat');
    expect(await chat(alice, '  gl hf  ')).toEqual({ ok: true });
    const [m1, m2] = await Promise.all([atAlice, atBob]);
    expect(m1).toEqual(m2);
    expect(m1).toMatchObject({ tableId, userId: u.alice!.id, nickname: u.alice!.nickname, text: 'gl hf' });
    expect(typeof m1.id).toBe('string');
    expect(typeof m1.ts).toBe('number');

    // The spectator can talk too.
    const back = next<TableChatMessage>(alice, 'table:chat');
    expect(await chat(bob, 'ty')).toEqual({ ok: true });
    expect((await back).userId).toBe(u.bob!.id);
  });

  it('rejects empty, over-long and too-fast messages (sender only, nothing broadcast)', async () => {
    await sleep(CHAT_MIN_GAP_MS);
    expect(await chat(alice, '   ')).toMatchObject({ ok: false, error: { code: 'EMPTY_MESSAGE' } });
    expect(await chat(alice, 'x'.repeat(201))).toMatchObject({ ok: false, error: { code: 'MESSAGE_TOO_LONG' } });
    expect(await chat(alice, 42)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(await chat(alice, 'one')).toEqual({ ok: true });
    expect(await chat(alice, 'two')).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
  });

  it('emotes: whitelist only, broadcast with seatIndex (null for a spectator)', async () => {
    const atBob = next<TableEmoteBroadcast>(bob, 'table:emote');
    expect(await emote(alice, 'shark')).toEqual({ ok: true });
    expect(await atBob).toMatchObject({ tableId, userId: u.alice!.id, seatIndex: 0, emote: 'shark' });

    const atAlice = next<TableEmoteBroadcast>(alice, 'table:emote');
    expect(await emote(bob, 'clap')).toEqual({ ok: true });
    expect(await atAlice).toMatchObject({ userId: u.bob!.id, seatIndex: null, emote: 'clap' });

    await sleep(CHAT_MIN_GAP_MS);
    expect(await emote(bob, 'middle_finger')).toMatchObject({ ok: false, error: { code: 'INVALID_EMOTE' } });
  });

  it('chat is per table: being in one room does not let you post to another', async () => {
    await sleep(CHAT_MIN_GAP_MS);
    expect(await chat(bob, 'wrong room', otherTableId)).toMatchObject({ ok: false, error: { code: 'NOT_AT_TABLE' } });
  });

  it('history is replayed on join (ack) and on resync (state payload)', async () => {
    const eveUser = u.eve!; // not a club member — cannot join at all
    const eve = await client(eveUser);
    expect(await join(eve, { tableId, buyIn: 0 })).toMatchObject({ ok: false, error: { code: 'NOT_CLUB_MEMBER' } });

    const bob2 = await client(u.bob!);
    const ack = await join(bob2, { tableId, buyIn: 0 });
    expect(ack.ok).toBe(true);
    const texts = (ack as { chatHistory: TableChatMessage[] }).chatHistory.map((m) => m.text);
    expect(texts).toEqual(['gl hf', 'ty', 'one']);

    const state = next<TableStateUpdatePayload>(bob2, 'server:tableStateUpdate');
    bob2.emit('client:resync', { tableId });
    const s = await state;
    expect(s.chatHistory?.map((m) => m.text)).toEqual(['gl hf', 'ty', 'one']);
    expect(s.tableId).toBe(tableId);
  });
});
