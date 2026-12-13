import { ClubRole, UserRole } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { addMember, type HttpHarness, makeClub, makeUser, newTag, startClubApi } from './helpers';

let api: HttpHarness;
const tag = newTag('lvl');

beforeAll(async () => {
  api = await startClubApi();
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const levelOf = async (clubId: string) =>
  (await prisma.club.findUniqueOrThrow({ where: { id: clubId }, select: { level: true } })).level;

describe('PUT /api/clubs/:clubId/level — upgrades are never free', () => {
  it('OWNER upgrade without a payment ⇒ 402 PAYMENT_REQUIRED, level unchanged', async () => {
    const owner = await makeUser(tag, 'o1');
    const club = await makeClub(tag, owner);
    const r = await api.call('PUT', `/${club.id}/level`, owner, { level: 2 });
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ code: 'PAYMENT_REQUIRED', message: 'Payments coming soon' });
    expect(await levelOf(club.id)).toBe(1);
  });

  it('every paid tier is refused, including a jump to the top tier', async () => {
    const owner = await makeUser(tag, 'o2');
    const club = await makeClub(tag, owner);
    for (const level of [2, 3, 4, 5, 6, 7]) {
      const r = await api.call('PUT', `/${club.id}/level`, owner, { level });
      expect(r.status).toBe(402);
    }
    expect(await levelOf(club.id)).toBe(1);
  });

  it('re-selecting the current paid level (a free renewal) ⇒ 402', async () => {
    const owner = await makeUser(tag, 'o3');
    const club = await makeClub(tag, owner, { level: 3 });
    const before = await prisma.club.findUniqueOrThrow({ where: { id: club.id } });
    const r = await api.call('PUT', `/${club.id}/level`, owner, { level: 3 });
    expect(r.status).toBe(402);
    const after = await prisma.club.findUniqueOrThrow({ where: { id: club.id } });
    expect(after.currentPeriodEnd).toEqual(before.currentPeriodEnd);
  });

  it('platform ADMIN gets 402 too (no admin level path exists)', async () => {
    const owner = await makeUser(tag, 'o4');
    const admin = await makeUser(tag, 'admin4', { role: UserRole.ADMIN });
    const club = await makeClub(tag, owner);
    const r = await api.call('PUT', `/${club.id}/level`, admin, { level: 4 });
    expect(r.status).toBe(402);
    expect(await levelOf(club.id)).toBe(1);
  });

  it('authorization still comes first: a PLAYER gets 403, not a paywall', async () => {
    const owner = await makeUser(tag, 'o5');
    const player = await makeUser(tag, 'p5');
    const club = await makeClub(tag, owner);
    await addMember(club.id, player);
    expect((await api.call('PUT', `/${club.id}/level`, player, { level: 2 })).status).toBe(403);
    expect((await api.call('PUT', `/${club.id}/level`, undefined, { level: 2 })).status).toBe(401);
  });

  it('invalid level ⇒ 400', async () => {
    const owner = await makeUser(tag, 'o6');
    const club = await makeClub(tag, owner);
    for (const level of [0, 8, 2.5, 'two', null]) {
      expect((await api.call('PUT', `/${club.id}/level`, owner, { level })).status).toBe(400);
    }
  });

  it('downgrade needs no payment', async () => {
    const owner = await makeUser(tag, 'o7');
    const club = await makeClub(tag, owner, { level: 4 });
    const r = await api.call('PUT', `/${club.id}/level`, owner, { level: 2 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ clubId: club.id, previousLevel: 4, level: 2, subscriptionStatus: 'ACTIVE' });
    const free = await api.call('PUT', `/${club.id}/level`, owner, { level: 1 });
    expect(free.status).toBe(200);
    expect(await levelOf(club.id)).toBe(1);
  });

  it('downgrade below the current member count ⇒ 409 (member caps respected)', async () => {
    const owner = await makeUser(tag, 'o8');
    const club = await makeClub(tag, owner, { level: 2 }); // cap 50
    const users = await Promise.all(Array.from({ length: 25 }, (_, i) => makeUser(tag, `m8-${i}`)));
    await prisma.clubMember.createMany({ data: users.map((u) => ({ clubId: club.id, userId: u.id })) });
    // 26 members > level 1's cap of 25.
    const r = await api.call('PUT', `/${club.id}/level`, owner, { level: 1 });
    expect(r.status).toBe(409);
    expect(await levelOf(club.id)).toBe(2);
  });

  it('dev-only mock payments: ALLOW_MOCK_PAYMENTS=true allows the upgrade', async () => {
    vi.stubEnv('ALLOW_MOCK_PAYMENTS', 'true');
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('RENDER', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const owner = await makeUser(tag, 'o9');
    const club = await makeClub(tag, owner);
    const r = await api.call('PUT', `/${club.id}/level`, owner, { level: 3 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ previousLevel: 1, level: 3 });
    expect(await levelOf(club.id)).toBe(3);
  });

  it('ALLOW_MOCK_PAYMENTS=true is ignored in production', async () => {
    vi.stubEnv('ALLOW_MOCK_PAYMENTS', 'true');
    vi.stubEnv('NODE_ENV', 'production');
    const owner = await makeUser(tag, 'o10');
    const club = await makeClub(tag, owner);
    expect((await api.call('PUT', `/${club.id}/level`, owner, { level: 2 })).status).toBe(402);
  });

  it('GET /levels still lists the 7 tiers (25..5000 members)', async () => {
    const owner = await makeUser(tag, 'o11');
    const r = await api.call('GET', '/levels', owner);
    expect(r.status).toBe(200);
    expect(r.body.map((l: { maxMembers: number }) => l.maxMembers)).toEqual([25, 50, 100, 250, 500, 1000, 5000]);
    expect(r.body[0].monthlyPriceCents).toBe(0);
  });
});

describe('tier member caps', () => {
  it('the legacy join-by-code route is gone: POST /join ⇒ 404 and nobody becomes a member (audit S3)', async () => {
    const owner = await makeUser(tag, 'j-o');
    const club = await makeClub(tag, owner);
    const u = await makeUser(tag, 'j-u');
    for (const clubCode of [club.displayId, club.id]) {
      const r = await api.call('POST', '/join', u, { clubCode });
      expect(r.status).toBe(404);
    }
    expect(await prisma.clubMember.count({ where: { clubId: club.id, userId: u.id } })).toBe(0);
    // The only way in is an application the owner approves.
    const applied = await api.call('POST', `/${club.id}/members/requests`, u, {});
    expect(applied.status).toBe(201);
    expect(applied.body.status).toBe('PENDING');
    expect(await prisma.clubMember.count({ where: { clubId: club.id, userId: u.id } })).toBe(0);
    expect((await api.call('POST', `/${club.id}/members/${u.id}/approve`, owner)).status).toBe(200);
    expect(await prisma.clubMember.count({ where: { clubId: club.id, userId: u.id } })).toBe(1);
  });

  it('applying to a full auto-accept club stays PENDING; the cap counts every member', async () => {
    const owner = await makeUser(tag, 'cap-o');
    const club = await makeClub(tag, owner); // level 1: 25
    await prisma.club.update({ where: { id: club.id }, data: { autoAcceptMembers: true } });
    const users = await Promise.all(Array.from({ length: 24 }, (_, i) => makeUser(tag, `cap-${i}`)));
    await prisma.clubMember.createMany({ data: users.map((u) => ({ clubId: club.id, userId: u.id })) });
    const late = await makeUser(tag, 'cap-late');
    const r = await api.call('POST', `/${club.id}/members/requests`, late, {});
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('PENDING');
    expect(await prisma.clubMember.count({ where: { clubId: club.id } })).toBe(25);
  });

  it('concurrent auto-accepted applications at cap − 1: exactly one gets in (club row lock)', async () => {
    const owner = await makeUser(tag, 'race-o');
    const club = await makeClub(tag, owner);
    await prisma.club.update({ where: { id: club.id }, data: { autoAcceptMembers: true } });
    const users = await Promise.all(Array.from({ length: 23 }, (_, i) => makeUser(tag, `race-${i}`)));
    await prisma.clubMember.createMany({ data: users.map((u) => ({ clubId: club.id, userId: u.id })) });
    // 24 members; 6 people race for the last seat.
    const racers = await Promise.all(Array.from({ length: 6 }, (_, i) => makeUser(tag, `racer-${i}`)));
    const results = await Promise.all(
      racers.map((u) => api.call('POST', `/${club.id}/members/requests`, u, {})),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(results.filter((r) => r.body.status === 'APPROVED')).toHaveLength(1);
    expect(results.filter((r) => r.body.status === 'PENDING')).toHaveLength(5);
    expect(await prisma.clubMember.count({ where: { clubId: club.id } })).toBe(25);
  });

  it('membership approval also respects the cap', async () => {
    const owner = await makeUser(tag, 'ap-o');
    const club = await makeClub(tag, owner);
    const users = await Promise.all(Array.from({ length: 23 }, (_, i) => makeUser(tag, `ap-${i}`)));
    await prisma.clubMember.createMany({ data: users.map((u) => ({ clubId: club.id, userId: u.id })) });
    const a = await makeUser(tag, 'ap-a');
    const b = await makeUser(tag, 'ap-b');
    expect((await api.call('POST', `/${club.id}/members/requests`, a, {})).status).toBe(201);
    expect((await api.call('POST', `/${club.id}/members/requests`, b, {})).status).toBe(201);
    expect((await api.call('POST', `/${club.id}/members/${a.id}/approve`, owner)).status).toBe(200);
    expect((await api.call('POST', `/${club.id}/members/${b.id}/approve`, owner)).status).toBe(409);
    expect(await prisma.clubMember.count({ where: { clubId: club.id } })).toBe(25);
    expect(await prisma.clubMember.count({ where: { clubId: club.id, role: ClubRole.OWNER } })).toBe(1);
  });
});
