/**
 * Vitest port of `npm run check:club-leave` (`src/scripts/clubLeaveCheck.ts`):
 * `POST /api/clubs/:clubId/leave` over real HTTP, plus `leaveClub` directly
 * for the live-seat rules. The script still runs standalone.
 */
import { ClubRole, MembershipRequestStatus, type User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { leaveClub } from '../../src/services/MembershipService';
import { ConflictError } from '../../src/services/errors';
import { addMember, type HttpHarness, makeClub, makeUser, newTag, startClubApi } from './helpers';

let api: HttpHarness;
const tag = newTag('clc');
const u: Record<string, User> = {};
let clubId: string;
let ownerRowId: string;
let downRowId: string;

beforeAll(async () => {
  api = await startClubApi();
  for (const n of ['owner', 'player', 'rich', 'agent', 'down', 'seated']) u[n] = await makeUser(tag, n);
  const club = await makeClub(tag, u.owner!);
  clubId = club.id;
  ownerRowId = club.ownerMemberId;
  await addMember(clubId, u.player!);
  await addMember(clubId, u.rich!, { chipsCents: 50_011 });
  await addMember(clubId, u.seated!);
  const agentRow = await addMember(clubId, u.agent!, { role: ClubRole.AGENT, referrerId: ownerRowId });
  downRowId = await addMember(clubId, u.down!, { referrerId: agentRow });
  await prisma.membershipRequest.create({
    data: { clubId, userId: u.player!.id, status: MembershipRequestStatus.PENDING },
  });
  await prisma.securityProfile.create({ data: { clubId, userId: u.player!.id, isBanned: true } });
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

const leave = (who?: User, club = clubId) => api.call('POST', `/${club}/leave`, who);

describe('club leave (ported from check:club-leave)', () => {
  it('no token → 401', async () => {
    expect((await leave()).status).toBe(401);
  });

  it('PLAYER leaves → 200; only their membership + open request removed; ban kept', async () => {
    const r = await leave(u.player!);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ clubId, userId: u.player!.id, left: true });
    expect(await prisma.clubMember.count({ where: { clubId, userId: u.player!.id } })).toBe(0);
    expect(await prisma.membershipRequest.count({ where: { clubId, userId: u.player!.id } })).toBe(0);
    const profile = await prisma.securityProfile.findUniqueOrThrow({
      where: { userId_clubId: { userId: u.player!.id, clubId } },
    });
    expect(profile.isBanned).toBe(true);
    expect((await prisma.club.findUniqueOrThrow({ where: { id: clubId } })).deletedAt).toBeNull();
    expect(await prisma.clubMember.count({ where: { clubId } })).toBe(5);
  });

  it('leaving again → 200 { left: false } (idempotent); unknown club → same', async () => {
    expect((await leave(u.player!)).body.left).toBe(false);
    const unknown = await leave(u.player!, `no-such-club-${tag}`);
    expect(unknown.status).toBe(200);
    expect(unknown.body.left).toBe(false);
  });

  it("AGENT leaves → downline re-parented to the agent's referrer", async () => {
    const r = await leave(u.agent!);
    expect(r.body.left).toBe(true);
    expect((await prisma.clubMember.findUniqueOrThrow({ where: { id: downRowId } })).referrerId).toBe(ownerRowId);
  });

  it('OWNER → 409, membership kept', async () => {
    const r = await leave(u.owner!);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('ConflictError');
    expect(r.body.message).toMatch(/transfer ownership/);
    expect(await prisma.clubMember.count({ where: { clubId, userId: u.owner!.id } })).toBe(1);
  });

  it('member holding chips → 409, balance untouched', async () => {
    const r = await leave(u.rich!);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/500\.11 chips/);
    const m = await prisma.clubMember.findUniqueOrThrow({
      where: { clubId_userId: { clubId, userId: u.rich!.id } },
    });
    expect(m.chipsCents).toBe(50_011n);
  });

  it('seated with a stack / mid-hand → 409; empty-stack seat → allowed', async () => {
    await expect(
      leaveClub(u.seated!.id, clubId, [{ tableId: 't1', stackCents: 4_000, inHand: false }]),
    ).rejects.toThrow(ConflictError);
    await expect(
      leaveClub(u.seated!.id, clubId, [{ tableId: 't1', stackCents: 0, inHand: true }]),
    ).rejects.toThrow(ConflictError);
    expect(await prisma.clubMember.count({ where: { clubId, userId: u.seated!.id } })).toBe(1);
    const ok = await leaveClub(u.seated!.id, clubId, [{ tableId: 't1', stackCents: 0, inHand: false }]);
    expect(ok.left).toBe(true);
  });

  it('there is no hard club delete: DELETE /api/clubs/:clubId → 404, club row survives', async () => {
    expect((await api.call('DELETE', `/${clubId}`, u.owner!)).status).toBe(404);
    expect((await prisma.club.findUniqueOrThrow({ where: { id: clubId } })).deletedAt).toBeNull();
  });
});
