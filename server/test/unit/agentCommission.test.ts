import { ClubRole } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { distributeRakeCommissions } from '../../src/services/AgentCommissionService';
import type { Db } from '../../src/services/TransactionLedgerService';
import { seededRandom } from '../helpers/cards';

interface FakeMember {
  id: string;
  userId: string;
  role: ClubRole;
  revenueShare: number;
  referrerId: string | null;
  chipsCents: bigint;
}

/** Just enough of a Prisma client for the waterfall: member lookups, credits, ledger rows. */
function fakeDb(members: FakeMember[]) {
  const byId = new Map(members.map((m) => [m.id, m]));
  const ledger: { userId: string; amountCents: number; type: string }[] = [];
  const db = {
    clubMember: {
      findUnique: async ({ where }: { where: { id?: string; clubId_userId?: { userId: string } } }) =>
        where.id
          ? (byId.get(where.id) ?? null)
          : (members.find((m) => m.userId === where.clubId_userId!.userId) ?? null),
      update: async ({ where, data }: { where: { id: string }; data: { chipsCents: { increment: number } } }) => {
        const m = byId.get(where.id)!;
        m.chipsCents += BigInt(data.chipsCents.increment);
        return m;
      },
    },
    transactionLedger: {
      create: async ({ data }: { data: { userId: string; amountCents: number; type: string } }) => {
        ledger.push({ userId: data.userId, amountCents: data.amountCents, type: data.type });
        return data;
      },
    },
  };
  return { db: db as unknown as Db, ledger, byId };
}

function member(id: string, role: ClubRole, revenueShare: number, referrerId: string | null): FakeMember {
  return { id, userId: `u-${id}`, role, revenueShare, referrerId, chipsCents: 0n };
}

describe('AgentCommissionService — waterfall never exceeds the rake', () => {
  it('each ancestor takes its share of what is still unclaimed', async () => {
    const { db, ledger } = fakeDb([
      member('owner', ClubRole.OWNER, 0, null),
      member('master', ClubRole.MASTER, 50, 'owner'),
      member('agent', ClubRole.AGENT, 30, 'master'),
      member('player', ClubRole.PLAYER, 0, 'agent'),
    ]);
    const r = await distributeRakeCommissions(db, 'club', 'u-player', 1_001);
    // agent: 30% of 10.01 = 3.003 → 3.00; master: 50% of 7.01 = 3.505 → 3.50.
    expect(r.payouts.map((p) => [p.userId, p.commission])).toEqual([
      ['u-agent', 300],
      ['u-master', 350],
    ]);
    expect(r.totalDistributed).toBe(650);
    expect(r.remaining).toBe(351);
    expect(ledger.every((l) => l.type === 'AGENT_COMMISSION' && l.amountCents > 0)).toBe(true);
  });

  it('100% shares all the way up still pay out exactly the rake, never more', async () => {
    const { db } = fakeDb([
      member('a3', ClubRole.MASTER, 100, null),
      member('a2', ClubRole.SUPER_AGENT, 100, 'a3'),
      member('a1', ClubRole.AGENT, 100, 'a2'),
      member('p', ClubRole.PLAYER, 0, 'a1'),
    ]);
    const r = await distributeRakeCommissions(db, 'club', 'u-p', 777);
    expect(r.totalDistributed).toBe(777);
    expect(r.payouts).toHaveLength(1); // a1 took it all; nothing left for the rest
    expect(r.remaining).toBe(0);
  });

  it('PLAYER-role referrers and 0% agents are skipped', async () => {
    const { db } = fakeDb([
      member('agent', ClubRole.AGENT, 40, null),
      member('zero', ClubRole.AGENT, 0, 'agent'),
      member('friend', ClubRole.PLAYER, 90, 'zero'),
      member('p', ClubRole.PLAYER, 0, 'friend'),
    ]);
    const r = await distributeRakeCommissions(db, 'club', 'u-p', 1_000);
    expect(r.payouts.map((x) => x.userId)).toEqual(['u-agent']);
    expect(r.totalDistributed).toBe(400);
  });

  it('no referrer / zero rake / unknown winner ⇒ nothing paid', async () => {
    const { db, ledger } = fakeDb([member('p', ClubRole.PLAYER, 0, null)]);
    expect((await distributeRakeCommissions(db, 'club', 'u-p', 500)).totalDistributed).toBe(0);
    expect((await distributeRakeCommissions(db, 'club', 'u-nobody', 500)).totalDistributed).toBe(0);
    expect((await distributeRakeCommissions(db, 'club', 'u-p', 0)).totalDistributed).toBe(0);
    expect(ledger).toHaveLength(0);
  });

  it('rejects non-integer / negative rake', async () => {
    const { db } = fakeDb([]);
    await expect(distributeRakeCommissions(db, 'club', 'u-p', 1.5)).rejects.toThrow();
    await expect(distributeRakeCommissions(db, 'club', 'u-p', -1)).rejects.toThrow();
  });

  it('a referral cycle (bad data) terminates and still never exceeds the rake', async () => {
    const { db } = fakeDb([
      member('x', ClubRole.AGENT, 10, 'y'),
      member('y', ClubRole.AGENT, 10, 'x'),
      member('p', ClubRole.PLAYER, 0, 'x'),
    ]);
    const r = await distributeRakeCommissions(db, 'club', 'u-p', 100_000);
    expect(r.totalDistributed).toBeLessThanOrEqual(100_000);
    expect(r.totalDistributed + r.remaining).toBe(100_000);
  });

  it('fuzz: random chains/shares/rakes — Σ commissions ≤ rake, credits = ledger rows', async () => {
    const rand = seededRandom(7);
    const roles = [ClubRole.PLAYER, ClubRole.AGENT, ClubRole.SUPER_AGENT, ClubRole.MASTER, ClubRole.OWNER];
    for (let i = 0; i < 300; i++) {
      const depth = 1 + Math.floor(rand() * 8);
      const members: FakeMember[] = [];
      for (let d = 0; d < depth; d++) {
        members.push(
          member(`m${d}`, roles[Math.floor(rand() * roles.length)]!, Math.floor(rand() * 101), d === 0 ? null : `m${d - 1}`),
        );
      }
      members.push(member('w', ClubRole.PLAYER, 0, `m${depth - 1}`));
      const { db, ledger, byId } = fakeDb(members);
      const rake = Math.floor(rand() * 1_000_000);
      const r = await distributeRakeCommissions(db, 'club', 'u-w', rake);
      expect(r.totalDistributed).toBeLessThanOrEqual(rake);
      expect(r.totalDistributed + r.remaining).toBe(rake);
      expect(ledger.reduce((s, l) => s + l.amountCents, 0)).toBe(r.totalDistributed);
      const credited = [...byId.values()].reduce((s, m) => s + m.chipsCents, 0n);
      expect(credited).toBe(BigInt(r.totalDistributed));
    }
  });
});
