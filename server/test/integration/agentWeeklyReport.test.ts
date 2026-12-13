/**
 * Audit S4 — `GET /api/clubs/:clubId/agents/:userId/settlement/weekly` used to
 * answer any logged-in user. It lists every downline player's results and
 * rake, so only that agent themself or the club OWNER may read it.
 */
import { ClubRole, type User, UserRole } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import { agentRouter } from '../../src/routes/agent';
import { addMember, type HttpHarness, makeClub, makeUser, newTag, startApi } from './helpers';

let api: HttpHarness;
const tag = newTag('awr');
const u: Record<string, User> = {};
let clubId: string;
let otherClubId: string;

const RANGE = 'startDate=2026-01-01T00:00:00.000Z&endDate=2027-01-01T00:00:00.000Z';
const weekly = (agent: User, caller?: User, club = clubId, range = RANGE) =>
  api.call('GET', `/clubs/${club}/agents/${agent.id}/settlement/weekly?${range}`, caller);

beforeAll(async () => {
  api = await startApi([['/api', agentRouter]], '/api');
  for (const n of ['owner', 'agent', 'agent2', 'player', 'outsider', 'otherOwner']) u[n] = await makeUser(tag, n);
  u.admin = await makeUser(tag, 'admin', { role: UserRole.ADMIN });

  const club = await makeClub(tag, u.owner!);
  clubId = club.id;
  const agent = await addMember(clubId, u.agent!, { role: ClubRole.AGENT, referrerId: club.ownerMemberId });
  await addMember(clubId, u.agent2!, { role: ClubRole.AGENT, referrerId: club.ownerMemberId });
  await addMember(clubId, u.player!, { referrerId: agent });
  otherClubId = (await makeClub(tag, u.otherOwner!)).id;
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

describe('weekly agent report — who may read it', () => {
  it('the agent themself ⇒ 200', async () => {
    const r = await weekly(u.agent!, u.agent!);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      totalRakeGeneratedCents: expect.any(Number),
      netPlayerBalanceChangeCents: expect.any(Number),
      players: expect.any(Array),
    });
  });

  it('the club OWNER ⇒ 200, for any agent of the club and for their own report', async () => {
    expect((await weekly(u.agent!, u.owner!)).status).toBe(200);
    expect((await weekly(u.agent2!, u.owner!)).status).toBe(200);
    expect((await weekly(u.owner!, u.owner!)).status).toBe(200);
  });

  it('anyone else ⇒ 403: another agent, the agent\'s own player, a non-member, another club\'s owner, a platform ADMIN', async () => {
    for (const caller of ['agent2', 'player', 'outsider', 'otherOwner', 'admin']) {
      const r = await weekly(u.agent!, u[caller]!);
      expect(r.status, caller).toBe(403);
      expect(r.body.players, caller).toBeUndefined();
    }
    // An agent can't read the owner's (whole-club) report either.
    expect((await weekly(u.owner!, u.agent!)).status).toBe(403);
  });

  it('no token ⇒ 401; unknown club ⇒ 404; the refusal does not reveal whether the user is an agent', async () => {
    expect((await weekly(u.agent!)).status).toBe(401);
    expect((await weekly(u.agent!, u.agent!, `${tag}-nope`)).status).toBe(404);
    // Same 403 for a real agent, a plain player and a user who isn't in the club at all.
    expect((await weekly(u.player!, u.agent2!)).status).toBe(403);
    expect((await weekly(u.outsider!, u.agent2!)).status).toBe(403);
    // Owning another club gives nothing here.
    expect((await weekly(u.otherOwner!, u.owner!, otherClubId)).status).toBe(403);
  });

  it('input validation still applies to an allowed caller', async () => {
    expect((await weekly(u.agent!, u.agent!, clubId, '')).status).toBe(400);
    expect((await weekly(u.agent!, u.agent!, clubId, 'startDate=x&endDate=y')).status).toBe(400);
  });
});
