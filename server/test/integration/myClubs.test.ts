/**
 * GET /api/clubs/mine — the home-screen club carousel. Each card shows the
 * caller's own chip balance in that club, so the summary carries `chipsCents`
 * (integer cents, the caller's ClubMember row, never another member's).
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { addMember, type HttpHarness, makeClub, makeUser, newTag, startClubApi } from './helpers';

let api: HttpHarness;
const tag = newTag('mine');
const u: Record<string, User> = {};
let clubA: string;
let clubB: string;

beforeAll(async () => {
  api = await startClubApi();
  for (const n of ['owner', 'player', 'other']) u[n] = await makeUser(tag, n);
  clubA = (await makeClub(tag, u.owner!)).id;
  clubB = (await makeClub(tag, u.other!)).id;
  await addMember(clubA, u.player!, { chipsCents: 12_345 });
  await addMember(clubA, u.other!, { chipsCents: 99_900 });
  await addMember(clubB, u.player!, { chipsCents: 1 });
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

describe('GET /api/clubs/mine chipsCents', () => {
  it("returns the caller's own balance per club, as integer cents", async () => {
    const r = await api.call('GET', '/mine', u.player!);
    expect(r.status).toBe(200);
    const byId = Object.fromEntries((r.body as { clubId: string; chipsCents: number }[]).map((c) => [c.clubId, c]));
    expect(byId[clubA]!.chipsCents).toBe(12_345);
    expect(byId[clubB]!.chipsCents).toBe(1);
    expect(Number.isInteger(byId[clubA]!.chipsCents)).toBe(true);
  });

  it('a member with no chips gets 0, not another member balance', async () => {
    const r = await api.call('GET', '/mine', u.owner!);
    const a = (r.body as { clubId: string; chipsCents: number; memberCount: number }[]).find((c) => c.clubId === clubA)!;
    expect(a.chipsCents).toBe(0);
    expect(a.memberCount).toBe(3);
  });
});
