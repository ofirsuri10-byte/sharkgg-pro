/**
 * Wallet ⇄ seat money paths against a real database. Includes the Vitest
 * port of the wallet half of `npm run check:money` (the script still runs
 * standalone), plus ledger/wallet atomicity and concurrency.
 */
import { ClubRole, TransactionType } from '@prisma/client';
import { Server } from 'socket.io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  _resetLiveTables,
  kickFromLiveTable,
  setIo,
  sitDownViaRest,
} from '../../src/controllers/TableController';
import { prisma } from '../../src/lib/prisma';
import { tableMoneyFromWholeChips } from '../../src/services/TableService';
import { creditCashOut, debitBuyInAndSeat } from '../../src/services/BankrollService';
import { cashierTransfer } from '../../src/services/CashierService';
import { adjustMemberChips } from '../../src/services/ChipService';
import { distributeRakeCommissions } from '../../src/services/AgentCommissionService';
import { TableActionError, ValidationError } from '../../src/services/errors';
import { addMember, ledgerRows, makeClub, makeUser, newTag, walletCents } from './helpers';

const io = new Server();
const tag = newTag('wal');

beforeAll(() => setIo(io));
afterAll(async () => {
  _resetLiveTables();
  io.disconnectSockets(true);
  await prisma.$disconnect();
});

async function tableFor(clubId: string) {
  return prisma.table.create({
    data: {
      clubId,
      gameType: 'NLH',
      ...tableMoneyFromWholeChips({ smallBlind: 1, bigBlind: 2, buyInMin: 40, buyInMax: 800, fee: 5, feeCap: 0 }),
      maxPlayers: 6,
      actionTime: 30,
    },
  });
}

async function expectCode(code: string, p: Promise<unknown>): Promise<void> {
  await expect(p).rejects.toSatisfy((err: unknown) => err instanceof TableActionError && err.code === code);
}

describe('buy-in / cash-out in exact cents (ported from check:money)', () => {
  let clubId: string;
  let tableId: string;
  const u: Record<string, Awaited<ReturnType<typeof makeUser>>> = {};
  const sit = (userId: string, seat: number | null, cents: number | null, club = clubId, table = tableId) =>
    sitDownViaRest(club, table, userId, 'tester', seat, cents);

  beforeAll(async () => {
    for (const n of ['owner', 'a', 'b', 'd', 'poor', 'outsider']) u[n] = await makeUser(tag, n);
    const club = await makeClub(tag, u.owner!);
    clubId = club.id;
    await addMember(clubId, u.a!, { chipsCents: 100_000 });
    await addMember(clubId, u.b!, { chipsCents: 10_000 });
    await addMember(clubId, u.d!, { chipsCents: 10_000 });
    await addMember(clubId, u.poor!, { chipsCents: 1_000 });
    tableId = (await tableFor(clubId)).id;
  });

  it('714.11 buy-in debits exactly 71411 cents with one BUY_IN row', async () => {
    const r = await sit(u.a!.id, 0, 71_411);
    expect(r).toMatchObject({ seatIndex: 0, stackCents: 71_411, balanceCents: 28_589 });
    expect(await walletCents(clubId, u.a!.id)).toBe(28_589);
    expect(await ledgerRows(clubId, u.a!.id)).toMatchObject([{ type: 'BUY_IN', amountCents: -71_411n }]);
  });

  it('every refusal has its code and moves nothing (no debit / row / seat)', async () => {
    await expectCode('ALREADY_SEATED', sit(u.a!.id, 2, 5_000));
    await expectCode('SEAT_TAKEN', sit(u.b!.id, 0, 5_000));
    await expectCode('INVALID_SEAT', sit(u.b!.id, 6, 5_000));
    await expectCode('BELOW_MIN_BUYIN', sit(u.b!.id, 1, 3_999));
    await expectCode('ABOVE_MAX_BUYIN', sit(u.b!.id, 1, 80_001));
    await expectCode('INVALID_BUY_IN', sit(u.b!.id, 1, null));
    await expectCode('INSUFFICIENT_BALANCE', sit(u.poor!.id, 1, 5_000));
    await expectCode('NOT_CLUB_MEMBER', sit(u.outsider!.id, 1, 5_000));
    await expectCode('TABLE_NOT_FOUND', sit(u.b!.id, 1, 5_000, clubId, `${tag}-nope`));
    await expectCode('TABLE_NOT_FOUND', sit(u.b!.id, 1, 5_000, `${tag}-other-club`));
    expect(await walletCents(clubId, u.b!.id)).toBe(10_000);
    expect(await walletCents(clubId, u.poor!.id)).toBe(1_000);
    expect(await walletCents(clubId, u.a!.id)).toBe(28_589);
    expect(await ledgerRows(clubId, u.b!.id)).toEqual([]);
    expect(await ledgerRows(clubId, u.poor!.id)).toEqual([]);
  });

  it('cash-out credits the exact 714.11 back — no dropped cents', async () => {
    const kicked = await kickFromLiveTable(clubId, tableId, u.a!.id);
    expect(kicked.stack).toBe(71_411);
    expect(await walletCents(clubId, u.a!.id)).toBe(100_000);
    expect(await ledgerRows(clubId, u.a!.id)).toMatchObject([
      { type: 'BUY_IN', amountCents: -71_411n },
      { type: 'CASH_OUT', amountCents: 71_411n },
    ]);
  });

  it('race: two players → one seat — one wins, the loser is untouched', async () => {
    const results = await Promise.allSettled([sit(u.b!.id, 3, 10_000), sit(u.d!.id, 3, 10_000)]);
    const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(lost).toHaveLength(1);
    expect((lost[0]!.reason as TableActionError).code).toBe('SEAT_TAKEN');
    const balances = [await walletCents(clubId, u.b!.id), await walletCents(clubId, u.d!.id)].sort();
    expect(balances).toEqual([0, 10_000]);
    const winner = results[0]!.status === 'fulfilled' ? u.b! : u.d!;
    await kickFromLiveTable(clubId, tableId, winner.id);
    expect(await walletCents(clubId, winner.id)).toBe(10_000);
  });

  it('race: one player → two seats at once — one claim, one debit', async () => {
    const results = await Promise.allSettled([sit(u.b!.id, 1, 10_000), sit(u.b!.id, 2, 10_000)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((lost.reason as TableActionError).code).toBe('ALREADY_SEATED');
    expect(await walletCents(clubId, u.b!.id)).toBe(0);
    await kickFromLiveTable(clubId, tableId, u.b!.id);
    expect(await walletCents(clubId, u.b!.id)).toBe(10_000);
  });

  it('creditCashOut credits a single cent exactly; no-op without a membership', async () => {
    expect(await creditCashOut(u.poor!.id, clubId, 1)).toBe(true);
    expect(await walletCents(clubId, u.poor!.id)).toBe(1_001);
    expect(await creditCashOut(u.outsider!.id, clubId, 5)).toBe(false);
    expect(await ledgerRows(clubId, u.outsider!.id)).toEqual([]);
    await expect(creditCashOut(u.poor!.id, clubId, 1.5)).rejects.toThrow(ValidationError);
  });
});

describe('ledger + wallet atomicity — a failed operation leaves no partial rows', () => {
  it('buy-in: if claiming the seat throws, the debit and the BUY_IN row roll back', async () => {
    const owner = await makeUser(tag, 'at-o');
    const p = await makeUser(tag, 'at-p');
    const club = await makeClub(tag, owner);
    await addMember(club.id, p, { chipsCents: 50_000 });
    await expect(
      debitBuyInAndSeat(p.id, club.id, 20_000, () => {
        throw new TableActionError('SEAT_TAKEN', 'seat taken');
      }),
    ).rejects.toThrow(TableActionError);
    expect(await walletCents(club.id, p.id)).toBe(50_000);
    expect(await ledgerRows(club.id, p.id)).toEqual([]);
  });

  it('commission waterfall rolls back with its enclosing transaction (no orphan credits)', async () => {
    const owner = await makeUser(tag, 'cm-o');
    const agent = await makeUser(tag, 'cm-a');
    const p = await makeUser(tag, 'cm-p');
    const club = await makeClub(tag, owner);
    const agentRow = await addMember(club.id, agent, { role: ClubRole.AGENT, revenueShare: 40 });
    await addMember(club.id, p, { referrerId: agentRow });
    await expect(
      prisma.$transaction(async (tx) => {
        const r = await distributeRakeCommissions(tx, club.id, p.id, 1_000);
        expect(r.totalDistributed).toBe(400);
        throw new Error('ledger write failed after the commission');
      }),
    ).rejects.toThrow(/ledger write failed/);
    expect(await walletCents(club.id, agent.id)).toBe(0);
    expect(await ledgerRows(club.id)).toEqual([]);
  });

  it('commission waterfall against the DB: Σ AGENT_COMMISSION rows ≤ rake, credits match rows', async () => {
    const owner = await makeUser(tag, 'cw-o');
    const master = await makeUser(tag, 'cw-m');
    const sa = await makeUser(tag, 'cw-s');
    const agent = await makeUser(tag, 'cw-a');
    const p = await makeUser(tag, 'cw-p');
    const club = await makeClub(tag, owner);
    const m = await addMember(club.id, master, { role: ClubRole.MASTER, revenueShare: 100, referrerId: club.ownerMemberId });
    const s = await addMember(club.id, sa, { role: ClubRole.SUPER_AGENT, revenueShare: 60, referrerId: m });
    const a = await addMember(club.id, agent, { role: ClubRole.AGENT, revenueShare: 70, referrerId: s });
    await addMember(club.id, p, { referrerId: a });
    const rake = 999;
    const r = await prisma.$transaction((tx) => distributeRakeCommissions(tx, club.id, p.id, rake));
    const rows = await ledgerRows(club.id);
    const paid = rows.reduce((sum, row) => sum + Number(row.amountCents), 0);
    expect(rows.every((row) => row.type === TransactionType.AGENT_COMMISSION)).toBe(true);
    expect(paid).toBe(r.totalDistributed);
    expect(paid).toBeLessThanOrEqual(rake);
    // 70% of 999 = 699; 60% of 300 = 180; 100% of 120 = 120 ⇒ exactly the rake.
    expect([await walletCents(club.id, agent.id), await walletCents(club.id, sa.id), await walletCents(club.id, master.id)]).toEqual([699, 180, 120]);
  });

  it('cashier transfer the payer cannot cover writes neither ledger row', async () => {
    const owner = await makeUser(tag, 'ct-o');
    const agent = await makeUser(tag, 'ct-a');
    const p = await makeUser(tag, 'ct-p');
    const club = await makeClub(tag, owner);
    const a = await addMember(club.id, agent, { role: ClubRole.AGENT, chipsCents: 500 });
    await addMember(club.id, p, { referrerId: a });
    await expect(
      cashierTransfer({ userId: agent.id }, club.id, { targetUserId: p.id, amountCents: 501, direction: 'SEND' }),
    ).rejects.toThrow(ValidationError);
    expect(await walletCents(club.id, agent.id)).toBe(500);
    expect(await ledgerRows(club.id)).toEqual([]);
  });
});

describe('concurrency — parallel debits can never drive a wallet negative', () => {
  it('two parallel buy-ins that together exceed the balance: exactly one succeeds', async () => {
    const owner = await makeUser(tag, 'cc-o');
    const p = await makeUser(tag, 'cc-p');
    const club = await makeClub(tag, owner);
    await addMember(club.id, p, { chipsCents: 10_000 });
    const results = await Promise.allSettled([
      debitBuyInAndSeat(p.id, club.id, 7_000, () => {}),
      debitBuyInAndSeat(p.id, club.id, 7_000, () => {}),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((lost.reason as TableActionError).code).toBe('INSUFFICIENT_BALANCE');
    expect(await walletCents(club.id, p.id)).toBe(3_000);
    expect(await ledgerRows(club.id, p.id)).toHaveLength(1);
  });

  it('ten parallel 30.00 withdrawals from 100.00: exactly three succeed, wallet 10.00', async () => {
    const owner = await makeUser(tag, 'cw10-o');
    const p = await makeUser(tag, 'cw10-p');
    const club = await makeClub(tag, owner);
    await addMember(club.id, p, { chipsCents: 10_000 });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        adjustMemberChips({ userId: owner.id }, club.id, p.id, { amountCents: -3_000 }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(await walletCents(club.id, p.id)).toBe(1_000);
    const rows = await ledgerRows(club.id, p.id);
    expect(rows).toHaveLength(3);
    expect(rows.reduce((s, r) => s + Number(r.amountCents), 0)).toBe(-9_000);
  });

  it('parallel cashier CLAIMs from one player cannot overdraw them (zero-sum holds)', async () => {
    const owner = await makeUser(tag, 'cc2-o');
    const agent = await makeUser(tag, 'cc2-a');
    const p = await makeUser(tag, 'cc2-p');
    const club = await makeClub(tag, owner);
    const a = await addMember(club.id, agent, { role: ClubRole.AGENT });
    await addMember(club.id, p, { referrerId: a, chipsCents: 5_000 });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        cashierTransfer({ userId: agent.id }, club.id, { targetUserId: p.id, amountCents: 2_000, direction: 'CLAIM' }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(await walletCents(club.id, p.id)).toBe(1_000);
    expect(await walletCents(club.id, agent.id)).toBe(4_000);
    const rows = await ledgerRows(club.id);
    expect(rows.reduce((s, r) => s + Number(r.amountCents), 0)).toBe(0);
  });
});
