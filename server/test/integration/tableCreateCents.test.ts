/**
 * POST /api/clubs/:clubId/tables with exact cents (Sprint 29): the row stores
 * cents / basis points, legacy whole-chip columns only when exact (else NULL),
 * and the lobby list returns the same exact values.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { type HttpHarness, makeClub, makeUser, newTag, startClubApi } from './helpers';

let api: HttpHarness;
const tag = newTag('tcc');

beforeAll(async () => {
  api = await startClubApi();
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

describe('create table in cents', () => {
  it('stores 0.01/0.02 with a 2.5% fee and 1-cent cap exactly', async () => {
    const owner = await makeUser(tag, 'own1');
    const club = await makeClub(tag, owner);
    const r = await api.call('POST', `/${club.id}/tables`, owner, {
      gameType: 'NLH', maxPlayers: 6, actionTime: 15,
      smallBlindCents: 1, bigBlindCents: 2, buyInMinCents: 40, buyInMaxCents: 200,
      feeBps: 250, feeCapCents: 1, anteCents: 1,
      gameMode: 'REGULAR', boards: 1, autoStartPlayers: 3, title: 'Micro 1c',
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      smallBlindCents: 1, bigBlindCents: 2, buyInMinCents: 40, buyInMaxCents: 200,
      feeBps: 250, feeCapCents: 1, anteCents: 1, smallBlind: 0.01, bigBlind: 0.02, fee: 2.5,
      autoStartPlayers: 3, title: 'Micro 1c',
    });

    const row = await prisma.table.findUniqueOrThrow({ where: { id: r.body.id } });
    expect([row.smallBlindCents, row.bigBlindCents, row.buyInMinCents, row.buyInMaxCents, row.feeCapCents, row.anteCents])
      .toEqual([1n, 2n, 40n, 200n, 1n, 1n]);
    expect(row.feeBps).toBe(250);
    // Legacy columns: NULL where no whole-chip value exists (never rounded);
    // buy-in max 200 cents is exactly 2 chips, so it is kept.
    expect([row.smallBlind, row.bigBlind, row.buyInMin, row.buyInMax, row.fee, row.feeCap]).toEqual([null, null, null, 2, null, null]);

    const list = await api.call('GET', `/${club.id}/tables`, owner);
    expect(list.status).toBe(200);
    expect(list.body[0]).toMatchObject({ id: r.body.id, smallBlindCents: 1, bigBlindCents: 2, buyInMaxCents: 200, feeBps: 250, feeCapCents: 1, anteCents: 1 });
  });

  it('whole-chip stakes also fill the legacy columns exactly', async () => {
    const owner = await makeUser(tag, 'own2');
    const club = await makeClub(tag, owner);
    const r = await api.call('POST', `/${club.id}/tables`, owner, {
      gameType: 'NLH', maxPlayers: 9, actionTime: 15,
      smallBlindCents: 100, bigBlindCents: 200, buyInMinCents: 4000, buyInMaxCents: 20_000, feeBps: 500, feeCapCents: 300,
    });
    expect(r.status).toBe(201);
    const row = await prisma.table.findUniqueOrThrow({ where: { id: r.body.id } });
    expect([row.smallBlind, row.bigBlind, row.buyInMin, row.buyInMax, row.fee, row.feeCap]).toEqual([1, 2, 40, 200, 5, 3]);
  });

  it('legacy chip input still works and is stored ×100', async () => {
    const owner = await makeUser(tag, 'own3');
    const club = await makeClub(tag, owner);
    const r = await api.call('POST', `/${club.id}/tables`, owner, {
      gameType: 'NLH', maxPlayers: 6, actionTime: 15, smallBlind: 1, bigBlind: 2, buyInMin: 100, buyInMax: 400, fee: 5,
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ smallBlindCents: 100, bigBlindCents: 200, buyInMinCents: 10_000, buyInMaxCents: 40_000, feeBps: 500 });
  });

  it('rejects an unsupported game mode and writes nothing', async () => {
    const owner = await makeUser(tag, 'own4');
    const club = await makeClub(tag, owner);
    const r = await api.call('POST', `/${club.id}/tables`, owner, {
      gameType: 'NLH', maxPlayers: 6, actionTime: 15,
      smallBlindCents: 1, bigBlindCents: 2, buyInMinCents: 40, buyInMaxCents: 200, gameMode: 'SQUID',
    });
    expect(r.status).toBe(400);
    expect(await prisma.table.count({ where: { clubId: club.id } })).toBe(0);
  });
});
