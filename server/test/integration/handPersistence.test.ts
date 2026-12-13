/**
 * Hand history persistence (Sprint 24) through the real socket handlers:
 * a fold-win hand, then a three-way all-in with a side pot and rake, plus a
 * hand against a God Mode bot. Rows are written once, at hand end.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { mockSeatUser } from '../../src/controllers/TableController';
import { prisma } from '../../src/lib/prisma';
import type { SeatAck, TableStateUpdatePayload } from '../../src/socket/events';
import {
  addMember,
  makeClub,
  makeTable,
  makeUser,
  newTag,
  sleep,
  startTableSockets,
  type SocketHarness,
  type TableClient,
  waitFor,
} from './helpers';

const tag = newTag('hp');
let h: SocketHarness;
let clubId: string;
const u: Record<string, User> = {};

beforeAll(async () => {
  h = await startTableSockets();
  for (const n of ['owner', 'a', 'b', 'c', 'd']) u[n] = await makeUser(tag, n);
  clubId = (await makeClub(tag, u.owner!)).id;
  for (const n of ['a', 'b', 'c', 'd']) await addMember(clubId, u[n]!, { chipsCents: 100_000 });
});

afterAll(async () => {
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, tableId: string, seatIndex: number, buyIn: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const resync = (c: TableClient, tableId: string) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });

/** Drive the running hand: whoever is to act does `decide(userId)`. */
async function playOut(
  tableId: string,
  observer: TableClient,
  byUser: Map<string, TableClient>,
  decide: (userId: string) => { action: 'FOLD' | 'CHECK' | 'CALL' | 'RAISE'; amount?: number } | null,
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const s = await resync(observer, tableId);
    if (!s.handInProgress) return;
    const seat = s.currentTurn >= 0 ? s.seats[s.currentTurn] : null;
    const sock = seat?.userId ? byUser.get(seat.userId) : undefined;
    const move = seat?.userId && sock ? decide(seat.userId) : null;
    if (move) sock!.emit('client:playerAction', { tableId, turnSeq: s.turnSeq, ...move });
    await sleep(300);
  }
  throw new Error('hand never finished');
}

describe('hand history persistence', () => {
  it('writes every finished hand: players, actions, board, pots + side pots, rake, winners', async () => {
    const tableId = await makeTable(clubId, { fee: 5, feeCap: 0 });
    const ca = await h.client(u.a!);
    const cb = await h.client(u.b!);
    const cc = await h.client(u.c!);
    const byUser = new Map([[u.a!.id, ca], [u.b!.id, cb], [u.c!.id, cc]]);

    expect(await sitDown(ca, tableId, 0, 5_000)).toMatchObject({ ok: true });
    expect(await sitDown(cb, tableId, 1, 10_000)).toMatchObject({ ok: true }); // hand #1 starts
    expect(await sitDown(cc, tableId, 2, 20_000)).toMatchObject({ ok: true }); // waits for #2

    // Hand #1: whoever acts first folds — a preflop fold win (no flop, no drop).
    await playOut(tableId, cc, byUser, () => ({ action: 'FOLD' }));
    const hand1 = await waitFor(
      () => prisma.hand.findUnique({
        where: { tableId_handNumber: { tableId, handNumber: 1 } },
        include: { players: true, actions: { orderBy: { seq: 'asc' } }, pots: true },
      }),
      10_000,
      'hand #1 row',
    );
    expect(hand1.players).toHaveLength(2);
    expect(hand1.board).toEqual([]);
    expect(hand1.rakeCents).toBe(0n);
    expect(hand1.tableName).toBe('NLH 1/2');
    expect(hand1.smallBlindCents).toBe(100n);
    expect(hand1.bigBlindCents).toBe(200n);
    expect(hand1.actions.map((a) => a.type)).toEqual(['POST_SB', 'POST_BB', 'FOLD']);
    expect(hand1.players.reduce((s, p) => s + p.netCents, 0n)).toBe(0n);
    expect(hand1.players.every((p) => p.holeCards.length === 2 && !p.showedDown)).toBe(true);

    // Hand #2 (after the post-award hold): all three shove.
    await waitFor(async () => {
      const s = await resync(cc, tableId);
      return s.handNumber === 2 && s.handInProgress;
    }, 10_000, 'hand #2 deal');
    await playOut(tableId, cc, byUser, () => ({ action: 'RAISE', amount: 1_000_000 }));
    const hand2 = await waitFor(
      () => prisma.hand.findUnique({
        where: { tableId_handNumber: { tableId, handNumber: 2 } },
        include: { players: true, actions: { orderBy: { seq: 'asc' } }, pots: { orderBy: { potIndex: 'asc' } } },
      }),
      10_000,
      'hand #2 row',
    );

    expect(hand2.clubId).toBe(clubId);
    expect(hand2.gameType).toBe('NLH');
    expect(hand2.board).toHaveLength(5);
    expect(hand2.players).toHaveLength(3);
    const start = new Map(hand2.players.map((p) => [p.userId, Number(p.startStackCents)]));
    const [lo, mid] = [...start.values()].sort((x, y) => x - y);
    // Main pot: 3 × the short stack; side pot: 2 × (middle − short); the big
    // stack's excess is returned uncalled.
    expect(hand2.pots.map((p) => Number(p.amountCents))).toEqual([3 * lo!, 2 * (mid! - lo!)]);
    expect(hand2.pots[0]!.eligibleUserIds).toHaveLength(3);
    expect(hand2.pots[1]!.eligibleUserIds).toHaveLength(2);
    expect(hand2.pots[1]!.eligibleUserIds).not.toContain([...start].find(([, v]) => v === lo)![0]);
    expect(Number(hand2.potCents)).toBe(3 * lo! + 2 * (mid! - lo!));
    expect(Number(hand2.rakeCents)).toBeGreaterThan(0);
    expect(hand2.pots.reduce((s, p) => s + p.rakeCents, 0n)).toBe(hand2.rakeCents);
    for (const pot of hand2.pots) {
      const winners = pot.winners as { userId: string; amountCents: number }[];
      expect(winners.reduce((s, w) => s + w.amountCents, 0)).toBe(Number(pot.amountCents));
    }
    // Chips conserved to the cent: Σ net = −rake.
    expect(hand2.players.reduce((s, p) => s + p.netCents, 0n)).toBe(-hand2.rakeCents);
    expect(hand2.players.every((p) => p.showedDown && p.sawFlop && p.vpip)).toBe(true);
    expect(hand2.actions.slice(0, 2).map((a) => a.type)).toEqual(['POST_SB', 'POST_BB']);
    expect(hand2.actions.filter((a) => a.type === 'ALL_IN')).toHaveLength(3);
    // End stacks match the live table.
    const live = await resync(cc, tableId);
    for (const p of hand2.players) {
      const seat = live.seats.find((s) => s.userId === p.userId);
      expect(seat?.stack ?? 0).toBe(Number(p.endStackCents));
    }
    // Rake is still recorded on the Ledger as before.
    const rakeRows = await prisma.ledger.aggregate({ where: { tableId }, _sum: { rakeGeneratedCents: true } });
    expect(rakeRows._sum.rakeGeneratedCents).toBe(hand2.rakeCents);
  });

  it('records God Mode bots too', async () => {
    const tableId = await makeTable(clubId);
    const cd = await h.client(u.d!);
    expect(await sitDown(cd, tableId, 0, 5_000)).toMatchObject({ ok: true });
    const bot = await mockSeatUser(tableId);
    await playOut(tableId, cd, new Map([[u.d!.id, cd]]), () => ({ action: 'FOLD' }));
    const hand = await waitFor(
      () => prisma.hand.findFirst({ where: { tableId }, include: { players: true } }),
      10_000,
      'bot hand row',
    );
    const botRow = hand.players.find((p) => p.userId === bot.userId)!;
    expect(botRow).toMatchObject({ isMock: true, nickname: bot.nickname });
  });
});
