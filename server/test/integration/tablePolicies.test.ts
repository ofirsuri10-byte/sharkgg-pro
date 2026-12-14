/**
 * Sprint 04: the Create Table API persists Advanced Options / Table Policies
 * (and returns them on GET), and the live table enforces the Game
 * Restrictions it supports: IP (one player per address) and Chatting.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import type { SeatAck, TableChatAck } from '../../src/socket/events';
import {
  addMember,
  type HttpHarness,
  makeClub,
  makeTable,
  makeUser,
  newTag,
  type SocketHarness,
  startClubApi,
  startTableSockets,
  walletCents,
} from './helpers';

const tag = newTag('tpol');
let api: HttpHarness;
let sockets: SocketHarness;

beforeAll(async () => {
  api = await startClubApi();
  sockets = await startTableSockets();
});
afterAll(async () => {
  await sockets.close();
  await api.close();
  await prisma.$disconnect();
});

const PLO_BODY = {
  gameType: 'PLO5', maxPlayers: 6, actionTime: 15,
  smallBlindCents: 1, bigBlindCents: 2, buyInMinCents: 40, buyInMaxCents: 200, feeBps: 300,
};

describe('create table with policies', () => {
  it('persists every value and returns it on create and in the lobby list', async () => {
    const owner = await makeUser(tag, 'own1');
    const club = await makeClub(tag, owner);
    const r = await api.call('POST', `/${club.id}/tables`, owner, {
      ...PLO_BODY, pinned: true, isPrivate: true, minVpip: 30, restrictions: ['IP', 'CHATTING'],
      hiLo: false, evCashout: false, recurring: false, noTurnNoShow: false, buyInAuth: false,
      callTimeMinutes: null, noRatholeHours: null,
    });
    expect(r.status).toBe(201);
    const expected = {
      gameType: 'PLO5', isPrivate: true, restrictions: ['IP', 'CHATTING'], hiLo: false, evCashout: false,
      recurring: false, noTurnNoShow: false, buyInAuth: false, callTimeMinutes: null, noRatholeHours: null,
    };
    expect(r.body).toMatchObject(expected);

    const row = await prisma.table.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(row).toMatchObject({ ...expected, pinned: true, minVpip: 30 });

    const list = await api.call('GET', `/${club.id}/tables`, owner);
    expect(list.status).toBe(200);
    expect(list.body.find((t: { id: string }) => t.id === r.body.id)).toMatchObject({ ...expected, pinned: true, minVpip: 30 });
  });

  it('PLO 6 Cards is created 5-max', async () => {
    const owner = await makeUser(tag, 'own2');
    const club = await makeClub(tag, owner);
    const r = await api.call('POST', `/${club.id}/tables`, owner, { ...PLO_BODY, gameType: 'PLO6', maxPlayers: 5 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ gameType: 'PLO6', maxPlayers: 5 });
  });

  it('refuses an option the engine does not play and writes nothing', async () => {
    const owner = await makeUser(tag, 'own3');
    const club = await makeClub(tag, owner);
    for (const extra of [{ hiLo: true }, { buyInAuth: true }, { noRatholeHours: 2 }, { restrictions: ['GPS'] }]) {
      const r = await api.call('POST', `/${club.id}/tables`, owner, { ...PLO_BODY, ...extra });
      expect(r.status).toBe(400);
      expect(String(r.body.message)).toMatch(/not supported yet/);
    }
    expect(await prisma.table.count({ where: { clubId: club.id } })).toBe(0);
  });
});

describe('Game Restriction enforcement', () => {
  const sit = (c: Awaited<ReturnType<SocketHarness['client']>>, tableId: string, seatIndex: number) =>
    new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn: 4_000 }, resolve));

  let n = 0;
  async function setup(restrictions: string[]) {
    n += 1;
    const owner = await makeUser(tag, `o${n}`);
    const club = await makeClub(tag, owner);
    const alice = await makeUser(tag, `a${n}`);
    const bob = await makeUser(tag, `b${n}`);
    await addMember(club.id, alice, { chipsCents: 100_000 });
    await addMember(club.id, bob, { chipsCents: 100_000 });
    const tableId = await makeTable(club.id);
    await prisma.table.update({ where: { id: tableId }, data: { restrictions } });
    return { club, alice, bob, tableId };
  }

  it('IP: a second player from the same address is refused, and no money moves', async () => {
    const { club, alice, bob, tableId } = await setup(['IP']);
    const a = await sockets.client(alice);
    const b = await sockets.client(bob);
    expect(await sit(a, tableId, 0)).toMatchObject({ ok: true });
    const refused = await sit(b, tableId, 1);
    expect(refused).toMatchObject({ ok: false, error: { code: 'SAME_IP' } });
    expect(await walletCents(club.id, bob.id)).toBe(100_000);
  });

  it('without the IP restriction both local players sit', async () => {
    const { alice, bob, tableId } = await setup([]);
    const a = await sockets.client(alice);
    const b = await sockets.client(bob);
    expect(await sit(a, tableId, 0)).toMatchObject({ ok: true });
    expect(await sit(b, tableId, 1)).toMatchObject({ ok: true });
  });

  it('Chatting: chat is refused at the table, allowed elsewhere', async () => {
    const chat = (c: Awaited<ReturnType<SocketHarness['client']>>, tableId: string) =>
      new Promise<TableChatAck>((resolve) => c.emit('table:chat', { tableId, text: 'hi' }, resolve));
    const off = await setup(['CHATTING']);
    const a = await sockets.client(off.alice);
    expect(await sit(a, off.tableId, 0)).toMatchObject({ ok: true });
    expect(await chat(a, off.tableId)).toMatchObject({ ok: false, error: { code: 'CHAT_DISABLED' } });

    const on = await setup([]);
    const b = await sockets.client(on.bob);
    expect(await sit(b, on.tableId, 0)).toMatchObject({ ok: true });
    expect(await chat(b, on.tableId)).toMatchObject({ ok: true });
  });
});
