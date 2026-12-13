/**
 * Main + side pots on the wire, through the real socket handlers: the live
 * `server:tableStateUpdate` breakdown during an all-in runout, and the settled
 * one (winners + shares) on `server:handResult`.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import type {
  HandResultPayload,
  SeatAck,
  TableStateUpdatePayload,
} from '../../src/socket/events';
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

const tag = newTag('pb');
let h: SocketHarness;
let clubId: string;
const u: Record<string, User> = {};

beforeAll(async () => {
  h = await startTableSockets();
  for (const n of ['owner', 'a', 'b', 'c']) u[n] = await makeUser(tag, n);
  clubId = (await makeClub(tag, u.owner!)).id;
  for (const n of ['a', 'b', 'c']) await addMember(clubId, u[n]!, { chipsCents: 100_000 });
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

async function playOut(
  tableId: string,
  observer: TableClient,
  byUser: Map<string, TableClient>,
  move: { action: 'FOLD' | 'RAISE'; amount?: number },
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const s = await resync(observer, tableId);
    if (!s.handInProgress) return;
    const seat = s.currentTurn >= 0 ? s.seats[s.currentTurn] : null;
    const sock = seat?.userId ? byUser.get(seat.userId) : undefined;
    if (sock) sock.emit('client:playerAction', { tableId, turnSeq: s.turnSeq, ...move });
    await sleep(300);
  }
  throw new Error('hand never finished');
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('pot breakdown on the socket', () => {
  it('fold win, then a three-way all-in: main + side pot live and settled, totalPot = Σ pots', async () => {
    const tableId = await makeTable(clubId, { fee: 5, feeCap: 0 });
    const ca = await h.client(u.a!);
    const cb = await h.client(u.b!);
    const cc = await h.client(u.c!);
    const byUser = new Map([[u.a!.id, ca], [u.b!.id, cb], [u.c!.id, cc]]);

    const results: HandResultPayload[] = [];
    const states: TableStateUpdatePayload[] = [];
    cc.on('server:handResult', (r) => results.push(r));
    cc.on('server:tableStateUpdate', (s) => states.push(s));

    expect(await sitDown(ca, tableId, 0, 5_000)).toMatchObject({ ok: true });
    expect(await sitDown(cb, tableId, 1, 10_000)).toMatchObject({ ok: true }); // hand #1 starts
    expect(await sitDown(cc, tableId, 2, 20_000)).toMatchObject({ ok: true }); // waits for #2

    /* Hand #1 — preflop fold win: one pot, one winner, blind excess returned. */
    await playOut(tableId, cc, byUser, { action: 'FOLD' });
    const r1 = await waitFor(async () => results.find((r) => r.handNumber === 1), 10_000, 'hand #1 result');
    expect(r1.showdown).toBeNull();
    expect(r1.pots).toHaveLength(1);
    expect(r1.pots[0]!.winners).toHaveLength(1);
    expect(r1.pots[0]!.winners![0]!.amount).toBe(r1.pots[0]!.amount);
    expect(r1.pots[0]!.eligiblePlayerIds).toEqual([r1.pots[0]!.winners![0]!.userId]);
    expect(r1.totalPot).toBe(200); // SB 1.00 + the matched 1.00 of the big blind
    expect(r1.state.uncalledBet?.amount).toBe(100);
    expect(r1.totalPot).toBe(r1.result!.potAwarded);

    /* Hand #2 — all three shove ~50 / ~100 / 200 chips. */
    await waitFor(async () => {
      const s = await resync(cc, tableId);
      return s.handNumber === 2 && s.handInProgress;
    }, 10_000, 'hand #2 deal');
    const dealt = await resync(cc, tableId);
    const stackAtDeal = dealt.seats.map((s) => s.stack + s.committedThisHand);
    await playOut(tableId, cc, byUser, { action: 'RAISE', amount: 1_000_000 });
    const r2 = await waitFor(async () => results.find((r) => r.handNumber === 2), 15_000, 'hand #2 result');

    const [a, b, c] = stackAtDeal as [number, number, number];
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(c);
    const ids = [u.a!.id, u.b!.id, u.c!.id];

    // Settled: main pot (everyone, up to the short stack) + one side pot.
    expect(r2.pots.map((p) => ({ ...p, winners: null }))).toEqual([
      { potIndex: 0, amount: 3 * a, eligibleSeatIndexes: [0, 1, 2], eligiblePlayerIds: ids, winners: null },
      { potIndex: 1, amount: 2 * (b - a), eligibleSeatIndexes: [1, 2], eligiblePlayerIds: ids.slice(1), winners: null },
    ]);
    expect(r2.totalPot).toBe(sum(r2.pots.map((p) => p.amount)));
    expect(r2.totalPot).toBe(r2.result!.potAwarded);
    expect(r2.state.pots).toEqual(r2.pots);
    expect(r2.state.totalPot).toBe(r2.totalPot);
    expect(r2.state.pot).toBe(0);
    expect(r2.state.uncalledBet).toEqual({ seatIndex: 2, amount: c - b });
    expect(r2.showdown!.uncalledReturned).toEqual(r2.state.uncalledBet);
    for (const pot of r2.pots) {
      // Shares are gross: they add up to the pot although the table rakes 5%.
      expect(sum(pot.winners!.map((w) => w.amount))).toBe(pot.amount);
      for (const w of pot.winners!) {
        expect(pot.eligibleSeatIndexes).toContain(w.seatIndex);
        expect(w.userId).toBe(ids[w.seatIndex]);
        expect(w.amount).toBe(
          r2.winners.find((x) => x.potIndex === pot.potIndex && x.seatIndex === w.seatIndex)!.amount,
        );
      }
      expect(pot).not.toHaveProperty('rake');
    }
    // …while the stacks got the net: chips at the table dropped by the rake.
    const rake = Math.floor((r2.totalPot * 5) / 100);
    expect(sum(r2.state.seats.map((s) => s.stack))).toBe(a + b + c - rake);

    // Live, during the all-in runout: same two pots, no winners yet, the
    // uncalled part of the big stack's shove already outside the pots.
    const hand2 = states.filter((s) => s.handNumber === 2);
    for (const s of hand2) {
      expect(s.totalPot).toBe(sum(s.pots.map((p) => p.amount)));
      if (s.handInProgress) {
        expect(s.totalPot + (s.uncalledBet?.amount ?? 0)).toBe(s.pot);
        expect(s.pots.every((p) => p.winners === null)).toBe(true);
      }
    }
    const runout = hand2.filter((s) => s.handInProgress && s.awaitingAdvance);
    expect(runout.length).toBeGreaterThan(0);
    for (const s of runout) {
      expect(s.pots).toEqual(r2.pots.map((p) => ({ ...p, winners: null })));
      expect(s.uncalledBet).toEqual({ seatIndex: 2, amount: c - b });
      expect(s.pot).toBe(a + b + c);
    }

    // Let the fail-soft hand-history write land before the suite disconnects.
    await waitFor(
      () => prisma.hand.findUnique({ where: { tableId_handNumber: { tableId, handNumber: 2 } } }),
      10_000,
      'hand #2 row',
    );
  }, 60_000);
});
