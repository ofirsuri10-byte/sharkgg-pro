/**
 * Deposit requests over the real HTTP routes:
 *   POST /api/clubs/:clubId/deposits               (any member)
 *   GET  /api/clubs/:clubId/deposits               (OWNER: all; AGENT/SUPER_AGENT/MASTER: own downline)
 *   POST /api/clubs/:clubId/deposits/:id/approve   (same scope; credits wallet + AGENT_DEPOSIT row atomically;
 *        an agent pays it out of their own wallet — only the OWNER's approval mints, audit S2)
 *   POST /api/clubs/:clubId/deposits/:id/reject
 *   GET  /api/clubs/:clubId/bankroll               (own wallet + own pending requests)
 *   GET  /api/clubs/:clubId/deposits/mine          (own last 20 requests, every status)
 */
import { ClubRole, type User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import {
  addMember,
  clubWalletTotal,
  type HttpHarness,
  ledgerRows,
  makeClub,
  makeUser,
  newTag,
  startClubApi,
  walletCents,
} from './helpers';

let api: HttpHarness;
const tag = newTag('dep');

beforeAll(async () => {
  api = await startClubApi();
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

/**
 * owner ─┬─ master ── agent ── p1
 *        │                └── sub (AGENT) ── p2
 *        └─ agent2 ── p3
 * loner (PLAYER, no referrer)
 */
async function world(name: string) {
  const u: Record<string, User> = {};
  for (const n of ['owner', 'master', 'agent', 'sub', 'agent2', 'p1', 'p2', 'p3', 'loner', 'outsider']) {
    u[n] = await makeUser(tag, `${name}-${n}`);
  }
  const club = await makeClub(tag, u.owner!);
  const master = await addMember(club.id, u.master!, { role: ClubRole.MASTER, referrerId: club.ownerMemberId });
  const agent = await addMember(club.id, u.agent!, { role: ClubRole.AGENT, referrerId: master });
  const sub = await addMember(club.id, u.sub!, { role: ClubRole.AGENT, referrerId: agent });
  const agent2 = await addMember(club.id, u.agent2!, { role: ClubRole.AGENT, referrerId: club.ownerMemberId });
  await addMember(club.id, u.p1!, { referrerId: agent });
  await addMember(club.id, u.p2!, { referrerId: sub });
  await addMember(club.id, u.p3!, { referrerId: agent2 });
  await addMember(club.id, u.loner!);
  return { clubId: club.id, u };
}

/** Put `cents` in a member's wallet (test fixture — the agent's own bankroll). */
const fund = (clubId: string, user: User, cents: number) =>
  prisma.clubMember.update({
    where: { clubId_userId: { clubId, userId: user.id } },
    data: { chipsCents: BigInt(cents) },
  });

const request = (clubId: string, user: User, body: unknown) =>
  api.call('POST', `/${clubId}/deposits`, user, body);

describe('POST /deposits — player requests a deposit', () => {
  it('201 with the request view; amount in chips or exact cents', async () => {
    const { clubId, u } = await world('req');
    const r = await request(clubId, u.p1!, { amount: '714.11' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ amountCents: 71_411, amount: 714.11, status: 'PENDING', resolvedAt: null, resolvedByUserId: null });
    expect(typeof r.body.id).toBe('string');
    expect(typeof r.body.memberId).toBe('string');
    const r2 = await request(clubId, u.p2!, { amountCents: 5 });
    expect(r2.status).toBe(201);
    expect(r2.body.amountCents).toBe(5);
  });

  it('400 on zero / negative / sub-cent / non-numeric / over the max', async () => {
    const { clubId, u } = await world('bad');
    for (const body of [{ amount: 0 }, { amount: -5 }, { amount: '1.005' }, { amount: 'ten' }, {}, { amountCents: 1.5 }, { amountCents: 10_000_000_001 }]) {
      const r = await request(clubId, u.p1!, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('409 while another request is pending; 404 for a non-member', async () => {
    const { clubId, u } = await world('dup');
    expect((await request(clubId, u.p1!, { amount: 10 })).status).toBe(201);
    expect((await request(clubId, u.p1!, { amount: 20 })).status).toBe(409);
    expect((await request(clubId, u.outsider!, { amount: 10 })).status).toBe(404);
  });

  it('GET /bankroll shows the wallet and the pending request', async () => {
    const { clubId, u } = await world('bank');
    await request(clubId, u.p1!, { amount: 12.5 });
    const r = await api.call('GET', `/${clubId}/bankroll`, u.p1!);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ clubId, chipsCents: 0, chips: 0 });
    expect(r.body.pendingDeposits).toHaveLength(1);
    expect(r.body.pendingDeposits[0]).toMatchObject({ amountCents: 1_250, status: 'PENDING' });
  });
});

describe('GET /deposits/mine — player deposit history', () => {
  it('own requests only, every status, newest first, capped at 20, same view shape', async () => {
    const { clubId, u } = await world('mine');
    await fund(clubId, u.agent!, 1_000);
    const first = (await request(clubId, u.p1!, { amount: 1 })).body;
    await api.call('POST', `/${clubId}/deposits/${first.id}/approve`, u.agent!);
    const second = (await request(clubId, u.p1!, { amount: 2 })).body;
    await api.call('POST', `/${clubId}/deposits/${second.id}/reject`, u.agent!);
    const third = (await request(clubId, u.p1!, { amount: '3.25' })).body;
    expect((await request(clubId, u.p2!, { amount: 9 })).status).toBe(201); // someone else's

    const r = await api.call('GET', `/${clubId}/deposits/mine`, u.p1!);
    expect(r.status).toBe(200);
    expect(r.body.map((d: { id: string }) => d.id)).toEqual([third.id, second.id, first.id]);
    expect(r.body.map((d: { status: string }) => d.status)).toEqual(['PENDING', 'REJECTED', 'APPROVED']);
    expect(r.body[0]).toEqual({ ...third });
    expect(r.body[0]).toMatchObject({ amountCents: 325, amount: 3.25, resolvedAt: null });
    expect(r.body[2]).toMatchObject({ amountCents: 100, resolvedByUserId: u.agent!.id, resolvedAt: expect.any(String) });

    // 25 rows on file → only the newest 20.
    const memberId = first.memberId as string;
    const base = Date.now() + 60_000;
    await prisma.depositRequest.createMany({
      data: Array.from({ length: 22 }, (_, i) => ({
        memberId,
        amountCents: 1_000 + i,
        status: 'REJECTED' as const,
        createdAt: new Date(base + i * 1_000),
      })),
    });
    const capped = (await api.call('GET', `/${clubId}/deposits/mine`, u.p1!)).body;
    expect(capped).toHaveLength(20);
    expect(capped[0].amountCents).toBe(1_021);
    expect(capped[19].amountCents).toBe(1_002);

    // A PLAYER with no requests gets []; non-members 404; no token 401.
    expect((await api.call('GET', `/${clubId}/deposits/mine`, u.loner!)).body).toEqual([]);
    expect((await api.call('GET', `/${clubId}/deposits/mine`, u.outsider!)).status).toBe(404);
    expect((await api.call('GET', `/${clubId}/deposits/mine`)).status).toBe(401);
  });
});

describe('GET /deposits — who sees what', () => {
  it('OWNER sees every pending request; agents only their (recursive) downline; PLAYER 403', async () => {
    const { clubId, u } = await world('list');
    for (const p of ['p1', 'p2', 'p3', 'loner']) {
      expect((await request(clubId, u[p]!, { amount: 1 })).status).toBe(201);
    }
    const seenBy = async (who: string) => {
      const r = await api.call('GET', `/${clubId}/deposits`, u[who]!);
      expect(r.status, who).toBe(200);
      return r.body.map((d: { member: { userId: string } }) => d.member.userId).sort();
    };
    const ids = (...names: string[]) => names.map((n) => u[n]!.id).sort();
    expect(await seenBy('owner')).toEqual(ids('p1', 'p2', 'p3', 'loner'));
    expect(await seenBy('master')).toEqual(ids('p1', 'p2')); // MASTER used to get 401
    expect(await seenBy('agent')).toEqual(ids('p1', 'p2'));
    expect(await seenBy('sub')).toEqual(ids('p2'));
    expect(await seenBy('agent2')).toEqual(ids('p3'));

    const listed = (await api.call('GET', `/${clubId}/deposits`, u.owner!)).body[0];
    expect(listed).toMatchObject({ status: 'PENDING', member: { user: { nickname: expect.any(String) } } });

    expect((await api.call('GET', `/${clubId}/deposits`, u.p1!)).status).toBe(403);
    expect((await api.call('GET', `/${clubId}/deposits`, u.outsider!)).status).toBe(404);
    expect((await api.call('GET', `/${clubId}/deposits`)).status).toBe(401);
  });
});

describe('approve / reject', () => {
  it('agent approve: paid out of the agent\'s own wallet — player credited, agent debited, club total unchanged', async () => {
    const { clubId, u } = await world('ok');
    await fund(clubId, u.agent!, 100_000);
    const totalBefore = await clubWalletTotal(clubId);
    const req = (await request(clubId, u.p1!, { amount: '714.11' })).body;
    const r = await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.agent!);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: req.id, status: 'APPROVED', amountCents: 71_411, resolvedByUserId: u.agent!.id });
    expect(r.body.resolvedAt).not.toBeNull();
    expect(await walletCents(clubId, u.p1!.id)).toBe(71_411);
    expect(await ledgerRows(clubId, u.p1!.id)).toEqual([
      { userId: u.p1!.id, type: 'AGENT_DEPOSIT', amountCents: 71_411n, memo: `deposit_request:${req.id}` },
    ]);
    // Zero-sum: the same cents left the approving agent's wallet, with its own ledger row.
    expect(await walletCents(clubId, u.agent!.id)).toBe(100_000 - 71_411);
    expect(await ledgerRows(clubId, u.agent!.id)).toEqual([
      {
        userId: u.agent!.id,
        type: 'TRANSFER',
        amountCents: -71_411n,
        memo: `deposit_request:${req.id}:to:${u.p1!.id}`,
      },
    ]);
    expect(await clubWalletTotal(clubId)).toBe(totalBefore);
    // Resolved requests drop off the pending list.
    expect((await api.call('GET', `/${clubId}/deposits`, u.owner!)).body).toEqual([]);
  });

  it('approving twice ⇒ 409, credited once', async () => {
    const { clubId, u } = await world('twice');
    const req = (await request(clubId, u.p1!, { amount: 10 })).body;
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.owner!)).status).toBe(200);
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.owner!)).status).toBe(409);
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/reject`, u.owner!)).status).toBe(409);
    expect(await walletCents(clubId, u.p1!.id)).toBe(1_000);
  });

  it('five concurrent approvals credit exactly once', async () => {
    const { clubId, u } = await world('race');
    await fund(clubId, u.master!, 10_000);
    await fund(clubId, u.agent!, 10_000);
    const totalBefore = await clubWalletTotal(clubId);
    const req = (await request(clubId, u.p1!, { amount: 25 })).body;
    const results = await Promise.all(
      ['owner', 'master', 'agent', 'owner', 'agent'].map((who) =>
        api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u[who]!),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await walletCents(clubId, u.p1!.id)).toBe(2_500);
    expect(await ledgerRows(clubId, u.p1!.id)).toHaveLength(1);
    // Chips were created only if the OWNER won the race; an agent paid for it.
    const winner = results.find((r) => r.status === 200)!.body.resolvedByUserId;
    expect(await clubWalletTotal(clubId)).toBe(totalBefore + (winner === u.owner!.id ? 2_500 : 0));
    const paidRows = (await ledgerRows(clubId)).filter((r) => r.type === 'TRANSFER');
    expect(paidRows).toHaveLength(winner === u.owner!.id ? 0 : 1);
  });

  it('OWNER approve mints: the club total grows by the deposit and no wallet is debited', async () => {
    const { clubId, u } = await world('mint');
    const totalBefore = await clubWalletTotal(clubId);
    const req = (await request(clubId, u.loner!, { amount: 40 })).body;
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.owner!)).status).toBe(200);
    expect(await walletCents(clubId, u.loner!.id)).toBe(4_000);
    expect(await clubWalletTotal(clubId)).toBe(totalBefore + 4_000);
    expect(await ledgerRows(clubId)).toEqual([
      { userId: u.loner!.id, type: 'AGENT_DEPOSIT', amountCents: 4_000n, memo: `deposit_request:${req.id}` },
    ]);
  });

  it('an agent who cannot cover the deposit ⇒ 400, nothing moves and the request stays PENDING', async () => {
    const { clubId, u } = await world('poor');
    await fund(clubId, u.agent!, 999);
    const req = (await request(clubId, u.p1!, { amount: 10 })).body;
    const r = await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.agent!);
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/insufficient chips in your wallet/);
    expect(await walletCents(clubId, u.p1!.id)).toBe(0);
    expect(await walletCents(clubId, u.agent!.id)).toBe(999);
    expect(await ledgerRows(clubId)).toEqual([]);
    const row = await prisma.depositRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(row).toMatchObject({ status: 'PENDING', resolvedAt: null, resolvedByUserId: null });
    // Still actionable: the owner (or the agent once funded) can approve it.
    await fund(clubId, u.agent!, 1_000);
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.agent!)).status).toBe(200);
    expect(await walletCents(clubId, u.agent!.id)).toBe(0);
    expect(await walletCents(clubId, u.p1!.id)).toBe(1_000);
  });

  it('an agent cannot spend the same chips twice: two parallel approvals, wallet covers one', async () => {
    const { clubId, u } = await world('double');
    await fund(clubId, u.agent!, 10_000);
    const totalBefore = await clubWalletTotal(clubId);
    const a = (await request(clubId, u.p1!, { amount: 100 })).body;
    const b = (await request(clubId, u.p2!, { amount: 100 })).body;
    const results = await Promise.all(
      [a, b].map((req) => api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.agent!)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await walletCents(clubId, u.agent!.id)).toBe(0);
    expect((await walletCents(clubId, u.p1!.id)) + (await walletCents(clubId, u.p2!.id))).toBe(10_000);
    expect(await clubWalletTotal(clubId)).toBe(totalBefore);
    expect(await prisma.depositRequest.count({ where: { id: { in: [a.id, b.id] }, status: 'PENDING' } })).toBe(1);
  });

  it('reject: no chips move, then the player may request again', async () => {
    const { clubId, u } = await world('rej');
    const req = (await request(clubId, u.p3!, { amount: 50 })).body;
    const r = await api.call('POST', `/${clubId}/deposits/${req.id}/reject`, u.agent2!);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'REJECTED', resolvedByUserId: u.agent2!.id });
    expect(await walletCents(clubId, u.p3!.id)).toBe(0);
    expect(await ledgerRows(clubId, u.p3!.id)).toEqual([]);
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.owner!)).status).toBe(409);
    expect((await request(clubId, u.p3!, { amount: 50 })).status).toBe(201);
  });

  it('an agent cannot action a request outside their downline (404), nor a PLAYER at all (403)', async () => {
    const { clubId, u } = await world('scope');
    const req = (await request(clubId, u.p3!, { amount: 5 })).body;
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.agent!)).status).toBe(404);
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/reject`, u.master!)).status).toBe(404);
    expect((await api.call('POST', `/${clubId}/deposits/${req.id}/approve`, u.p1!)).status).toBe(403);
    expect(await walletCents(clubId, u.p3!.id)).toBe(0);
  });

  it('nobody can approve their own request (no self-minting)', async () => {
    const { clubId, u } = await world('self');
    const own = (await request(clubId, u.agent!, { amount: 1_000 })).body;
    expect((await api.call('POST', `/${clubId}/deposits/${own.id}/approve`, u.agent!)).status).toBe(403);
    expect(await walletCents(clubId, u.agent!.id)).toBe(0);
    // Their own upline (MASTER) can — paying it from the MASTER's own wallet.
    await fund(clubId, u.master!, 100_000);
    expect((await api.call('POST', `/${clubId}/deposits/${own.id}/approve`, u.master!)).status).toBe(200);
    expect(await walletCents(clubId, u.agent!.id)).toBe(100_000);
    expect(await walletCents(clubId, u.master!.id)).toBe(0);
  });

  it('unknown request / request from another club ⇒ 404', async () => {
    const a = await world('xa');
    const b = await world('xb');
    const req = (await request(a.clubId, a.u.p1!, { amount: 5 })).body;
    expect((await api.call('POST', `/${b.clubId}/deposits/${req.id}/approve`, b.u.owner!)).status).toBe(404);
    expect((await api.call('POST', `/${a.clubId}/deposits/nope/approve`, a.u.owner!)).status).toBe(404);
    expect(await walletCents(a.clubId, a.u.p1!.id)).toBe(0);
  });
});
