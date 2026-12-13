/**
 * Sprint 29 through the real socket handlers: Auto Start waits for the
 * configured number of players, and the table's ante is posted, logged as
 * POST_ANTE in the saved hand history, and conserved to the cent.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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

const tag = newTag('ante');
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

describe('Auto Start + ante (live table)', () => {
  it('waits for Auto Start players, then posts antes into a hand that balances to the cent', async () => {
    const tableId = await makeTable(clubId, { fee: 5, feeCap: 0 });
    // Ante 0.25 on 1/2, Auto Start 3.
    await prisma.table.update({ where: { id: tableId }, data: { anteCents: 25n, autoStartPlayers: 3 } });

    const ca = await h.client(u.a!);
    const cb = await h.client(u.b!);
    const cc = await h.client(u.c!);
    const byUser = new Map([[u.a!.id, ca], [u.b!.id, cb], [u.c!.id, cc]]);

    expect(await sitDown(ca, tableId, 0, 10_000)).toMatchObject({ ok: true });
    expect(await sitDown(cb, tableId, 1, 10_000)).toMatchObject({ ok: true });
    await sleep(600);
    // Two players seated, Auto Start is 3: no hand.
    expect((await resync(ca, tableId)).handInProgress).toBe(false);

    expect(await sitDown(cc, tableId, 2, 10_000)).toMatchObject({ ok: true });
    const first = await waitFor(async () => {
      const s = await resync(ca, tableId);
      return s.handInProgress ? s : null;
    }, 10_000, 'hand starts at 3 players');
    // 3 antes (75) + blinds (300) in the pot.
    expect(first.pot).toBe(375);

    // Everyone folds to the big blind.
    for (let i = 0; i < 50; i++) {
      const s = await resync(ca, tableId);
      if (!s.handInProgress) break;
      const seat = s.currentTurn >= 0 ? s.seats[s.currentTurn] : null;
      const sock = seat?.userId ? byUser.get(seat.userId) : undefined;
      if (sock) sock.emit('client:playerAction', { tableId, turnSeq: s.turnSeq, action: 'FOLD' });
      await sleep(250);
    }

    const hand = await waitFor(
      () => prisma.hand.findUnique({
        where: { tableId_handNumber: { tableId, handNumber: 1 } },
        include: { players: true, actions: { orderBy: { seq: 'asc' } } },
      }),
      10_000,
      'hand #1 row',
    );
    const antes = hand.actions.filter((a) => a.type === 'POST_ANTE');
    expect(antes).toHaveLength(3);
    expect(antes.map((a) => Number(a.amountCents))).toEqual([25, 25, 25]);
    // Preflop fold win: no flop, no drop. Every cent goes back to the players.
    const net = hand.players.reduce((sum, p) => sum + Number(p.netCents), 0);
    expect(net).toBe(0);
    expect(Number(hand.rakeCents)).toBe(0);
  });
});
