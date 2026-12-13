/**
 * Audit S2 — agents cannot mint chips.
 *
 * `POST /api/clubs/:clubId/members/:userId/chips` (`ChipService.adjustMemberChips`):
 *   • OWNER: one-sided load / deduction on any other member (the only minter).
 *   • AGENT / SUPER_AGENT / MASTER: may only send chips **out of their own
 *     wallet** to a player in their own (recursive) downline — zero-sum,
 *     atomic, never a deduction, never an ADJUSTMENT.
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
const tag = newTag('chp');

beforeAll(async () => {
  api = await startClubApi();
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

/**
 * owner (500.00) ─┬─ master (300.00) ── agent (100.00) ── p1 (20.00)
 *                 │                                  └── sub (AGENT) ── p2
 *                 └─ agent2 (100.00) ── p3 (50.00)
 * loner (PLAYER, no referrer, 70.00)
 */
async function world(name: string) {
  const u: Record<string, User> = {};
  for (const n of ['owner', 'master', 'agent', 'sub', 'agent2', 'p1', 'p2', 'p3', 'loner', 'outsider']) {
    u[n] = await makeUser(tag, `${name}-${n}`);
  }
  const club = await makeClub(tag, u.owner!);
  await prisma.clubMember.update({ where: { id: club.ownerMemberId }, data: { chipsCents: 50_000n } });
  const master = await addMember(club.id, u.master!, {
    role: ClubRole.MASTER,
    referrerId: club.ownerMemberId,
    chipsCents: 30_000,
  });
  const agent = await addMember(club.id, u.agent!, { role: ClubRole.AGENT, referrerId: master, chipsCents: 10_000 });
  const sub = await addMember(club.id, u.sub!, { role: ClubRole.AGENT, referrerId: agent });
  const agent2 = await addMember(club.id, u.agent2!, {
    role: ClubRole.AGENT,
    referrerId: club.ownerMemberId,
    chipsCents: 10_000,
  });
  await addMember(club.id, u.p1!, { referrerId: agent, chipsCents: 2_000 });
  await addMember(club.id, u.p2!, { referrerId: sub });
  await addMember(club.id, u.p3!, { referrerId: agent2, chipsCents: 5_000 });
  await addMember(club.id, u.loner!, { chipsCents: 7_000 });
  return { clubId: club.id, u, total: await clubWalletTotal(club.id) };
}

const chips = (clubId: string, actor: User, target: User, body: unknown) =>
  api.call('POST', `/${clubId}/members/${target.id}/chips`, actor, body);

describe('agent chip load = a transfer out of the agent\'s own wallet', () => {
  it('debits the agent and credits the downline player by the same cents, with one ledger row each', async () => {
    const { clubId, u, total } = await world('send');
    const r = await chips(clubId, u.agent!, u.p1!, { amountCents: 2_550, memo: 'cash at the door' });
    expect(r.status).toBe(200);
    expect(r.body.member).toMatchObject({ userId: u.p1!.id, chipsCents: 4_550, chips: 45.5 });
    expect(r.body.transaction).toMatchObject({
      userId: u.p1!.id,
      type: 'AGENT_DEPOSIT',
      amountCents: 2_550,
      actorId: u.agent!.id,
    });
    expect(await walletCents(clubId, u.p1!.id)).toBe(4_550);
    expect(await walletCents(clubId, u.agent!.id)).toBe(10_000 - 2_550);
    expect(await clubWalletTotal(clubId)).toBe(total); // nothing was created

    const rows = await ledgerRows(clubId);
    expect(rows).toHaveLength(2);
    const debit = rows.find((x) => x.userId === u.agent!.id)!;
    const credit = rows.find((x) => x.userId === u.p1!.id)!;
    expect(debit).toMatchObject({ type: 'TRANSFER', amountCents: -2_550n });
    expect(credit).toMatchObject({ type: 'AGENT_DEPOSIT', amountCents: 2_550n });
    expect(debit.amountCents + credit.amountCents).toBe(0n);
    // The two rows are correlated and keep the operator's note.
    const id = /^agent_send:([0-9a-f-]{36}):to:/.exec(debit.memo ?? '')?.[1];
    expect(id).toBeTruthy();
    expect(debit.memo).toBe(`agent_send:${id}:to:${u.p1!.id} cash at the door`);
    expect(credit.memo).toBe(`agent_send:${id}:from:${u.agent!.id} cash at the door`);
  });

  it('reaches the whole recursive downline (MASTER → a sub-agent\'s player) and an explicit AGENT_DEPOSIT type', async () => {
    const { clubId, u, total } = await world('deep');
    const r = await chips(clubId, u.master!, u.p2!, { amount: '12.34', type: 'AGENT_DEPOSIT' });
    expect(r.status).toBe(200);
    expect(await walletCents(clubId, u.p2!.id)).toBe(1_234);
    expect(await walletCents(clubId, u.master!.id)).toBe(30_000 - 1_234);
    expect(await clubWalletTotal(clubId)).toBe(total);
  });

  it('more than the agent holds ⇒ 400 and nothing moves (no partial debit, no ledger row)', async () => {
    const { clubId, u, total } = await world('poor');
    const r = await chips(clubId, u.agent!, u.p1!, { amountCents: 10_001 });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/insufficient chips in your wallet/);
    expect(await walletCents(clubId, u.agent!.id)).toBe(10_000);
    expect(await walletCents(clubId, u.p1!.id)).toBe(2_000);
    expect(await ledgerRows(clubId)).toEqual([]);
    expect(await clubWalletTotal(clubId)).toBe(total);
    // Exactly the whole wallet is fine.
    expect((await chips(clubId, u.agent!, u.p1!, { amountCents: 10_000 })).status).toBe(200);
    expect(await walletCents(clubId, u.agent!.id)).toBe(0);
  });

  it('ten parallel 30.00 sends from a 100.00 wallet: exactly three succeed, never negative, zero-sum', async () => {
    const { clubId, u, total } = await world('race');
    const results = await Promise.all(
      Array.from({ length: 10 }, () => chips(clubId, u.agent!, u.p1!, { amountCents: 3_000 })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 400)).toHaveLength(7);
    expect(await walletCents(clubId, u.agent!.id)).toBe(1_000);
    expect(await walletCents(clubId, u.p1!.id)).toBe(2_000 + 9_000);
    expect(await clubWalletTotal(clubId)).toBe(total);
    const rows = await ledgerRows(clubId);
    expect(rows).toHaveLength(6);
    expect(rows.reduce((sum, x) => sum + x.amountCents, 0n)).toBe(0n);
  });
});

describe('what an agent may NOT do', () => {
  it('load a member outside their downline ⇒ 403: the owner, an upline, a peer agent, another agent\'s player, an unreferred player', async () => {
    const { clubId, u, total } = await world('scope');
    for (const target of ['owner', 'master', 'agent2', 'p3', 'loner']) {
      const r = await chips(clubId, u.agent!, u[target]!, { amountCents: 100 });
      expect(r.status, target).toBe(403);
    }
    // A sub-agent can't reach "up" to their referrer's other players either.
    expect((await chips(clubId, u.sub!, u.p1!, { amountCents: 100 })).status).toBe(403);
    expect(await ledgerRows(clubId)).toEqual([]);
    expect(await clubWalletTotal(clubId)).toBe(total);
    expect(await walletCents(clubId, u.agent!.id)).toBe(10_000);
  });

  it('deduct from anyone ⇒ 403 — cannot zero a player\'s, another agent\'s or the owner\'s balance', async () => {
    const { clubId, u, total } = await world('deduct');
    const attempts: [string, unknown][] = [
      ['p1', { amountCents: -2_000 }], // own downline
      ['p1', { amountCents: -2_000, type: 'AGENT_WITHDRAWAL' }],
      ['p3', { amountCents: -5_000 }],
      ['loner', { amountCents: -7_000 }],
      ['agent2', { amountCents: -10_000 }],
      ['master', { amountCents: -30_000 }],
      ['owner', { amountCents: -50_000 }],
    ];
    for (const [target, body] of attempts) {
      const r = await chips(clubId, u.agent!, u[target]!, body);
      expect(r.status, `${target} ${JSON.stringify(body)}`).toBe(403);
    }
    for (const [who, cents] of Object.entries({ owner: 50_000, master: 30_000, agent2: 10_000, p1: 2_000, p3: 5_000, loner: 7_000 })) {
      expect(await walletCents(clubId, u[who]!.id), who).toBe(cents);
    }
    expect(await ledgerRows(clubId)).toEqual([]);
    expect(await clubWalletTotal(clubId)).toBe(total);
  });

  it('ADJUSTMENT (either sign) ⇒ 403; their own balance ⇒ 403; a PLAYER / outsider ⇒ 403', async () => {
    const { clubId, u, total } = await world('adj');
    expect((await chips(clubId, u.agent!, u.p1!, { amountCents: 500, type: 'ADJUSTMENT' })).status).toBe(403);
    expect((await chips(clubId, u.agent!, u.p1!, { amountCents: -500, type: 'ADJUSTMENT' })).status).toBe(403);
    expect((await chips(clubId, u.agent!, u.agent!, { amountCents: 500 })).status).toBe(403);
    expect((await chips(clubId, u.master!, u.master!, { amountCents: 500 })).status).toBe(403);
    expect((await chips(clubId, u.p1!, u.p2!, { amountCents: 500 })).status).toBe(403);
    expect((await chips(clubId, u.outsider!, u.p1!, { amountCents: 500 })).status).toBe(403);
    expect((await chips(clubId, u.agent!, u.outsider!, { amountCents: 500 })).status).toBe(404);
    expect(await ledgerRows(clubId)).toEqual([]);
    expect(await clubWalletTotal(clubId)).toBe(total);
  });
});

describe('the club OWNER is the only one who creates or destroys chips here', () => {
  it('owner load mints (club total grows, owner wallet untouched); owner deduction burns, guarded against overdraw', async () => {
    const { clubId, u, total } = await world('own');
    const load = await chips(clubId, u.owner!, u.loner!, { amountCents: 1_500 });
    expect(load.status).toBe(200);
    expect(load.body.transaction).toMatchObject({ type: 'AGENT_DEPOSIT', amountCents: 1_500 });
    expect(await walletCents(clubId, u.loner!.id)).toBe(8_500);
    expect(await walletCents(clubId, u.owner!.id)).toBe(50_000);
    expect(await clubWalletTotal(clubId)).toBe(total + 1_500);

    const take = await chips(clubId, u.owner!, u.p3!, { amountCents: -5_000 });
    expect(take.status).toBe(200);
    expect(take.body.transaction).toMatchObject({ type: 'AGENT_WITHDRAWAL', amountCents: -5_000 });
    expect(await walletCents(clubId, u.p3!.id)).toBe(0);
    expect((await chips(clubId, u.owner!, u.p3!, { amountCents: -1 })).status).toBe(400);
    expect((await chips(clubId, u.owner!, u.owner!, { amountCents: 100 })).status).toBe(403);
    expect(await clubWalletTotal(clubId)).toBe(total + 1_500 - 5_000);
  });
});
