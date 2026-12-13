/**
 * POST /api/clubs/:clubId/tables — who may create a table (ClubGG rules):
 * the club OWNER and a manager (MASTER) can; SUPER_AGENT, AGENT, PLAYER and
 * non-members get 403 and no table row is written.
 */
import { ClubRole } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { addMember, type HttpHarness, makeClub, makeUser, newTag, startClubApi } from './helpers';

let api: HttpHarness;
const tag = newTag('ctp');

const CONFIG = {
  gameType: 'NLH',
  smallBlind: 1,
  bigBlind: 2,
  maxPlayers: 6,
  buyInMin: 100,
  buyInMax: 400,
  actionTime: 15,
};

beforeAll(async () => {
  api = await startClubApi();
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

const tableCount = (clubId: string) => prisma.table.count({ where: { clubId, deletedAt: null } });

describe('POST /api/clubs/:clubId/tables — permissions', () => {
  it('OWNER can create a table', async () => {
    const owner = await makeUser(tag, 'own1');
    const club = await makeClub(tag, owner);
    const r = await api.call('POST', `/${club.id}/tables`, owner, CONFIG);
    expect(r.status).toBe(201);
    expect(await tableCount(club.id)).toBe(1);
  });

  it('MASTER (manager) can create a table', async () => {
    const owner = await makeUser(tag, 'own2');
    const club = await makeClub(tag, owner);
    const manager = await makeUser(tag, 'mgr2');
    await addMember(club.id, manager, { role: ClubRole.MASTER });
    const r = await api.call('POST', `/${club.id}/tables`, manager, CONFIG);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ gameType: 'NLH' });
    expect(await tableCount(club.id)).toBe(1);
  });

  it.each([ClubRole.SUPER_AGENT, ClubRole.AGENT, ClubRole.PLAYER])('%s gets 403 and no table is created', async (role) => {
    const owner = await makeUser(tag, `own-${role}`);
    const club = await makeClub(tag, owner);
    const member = await makeUser(tag, `m-${role}`);
    await addMember(club.id, member, { role });
    const r = await api.call('POST', `/${club.id}/tables`, member, CONFIG);
    expect(r.status).toBe(403);
    expect(await tableCount(club.id)).toBe(0);
  });

  it('a non-member gets 403', async () => {
    const owner = await makeUser(tag, 'own4');
    const club = await makeClub(tag, owner);
    const stranger = await makeUser(tag, 'str4');
    const r = await api.call('POST', `/${club.id}/tables`, stranger, CONFIG);
    expect(r.status).toBe(403);
    expect(await tableCount(club.id)).toBe(0);
  });
});
