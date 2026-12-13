/**
 * Sprint 24 read side: `/api/hands` authz + hole-card redaction + cursor
 * pagination, real player stats (stub:false, paywall still 402), the
 * retention sweep, and the dev-tools production gate.
 */
import { vi } from 'vitest';

// Exercise the real paywall: entitlement bypass off for this file (read at import).
vi.hoisted(() => {
  process.env.ENTITLEMENT_BYPASS = '0';
});

import { ClubRole, UserRole, type User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { mockSeatUser } from '../../src/controllers/TableController';
import { prisma } from '../../src/lib/prisma';
import type { HandRecord } from '../../src/poker';
import { clubRouter } from '../../src/routes/club';
import { devToolsRouter } from '../../src/routes/devTools';
import { handsRouter } from '../../src/routes/hands';
import { deleteExpiredHands, persistHand } from '../../src/services/HandHistoryService';
import { ForbiddenError } from '../../src/services/errors';
import { addMember, type HttpHarness, makeClub, makeTable, makeUser, newTag, startApi } from './helpers';

const tag = newTag('ha');
let api: HttpHarness;
let clubId: string;
let tableId: string;
let otherTableId: string;
const u: Record<string, User> = {};
const handIds: string[] = []; // oldest first

const flags = (o: Partial<HandRecord['players'][number]['flags']> = {}) => ({
  vpip: false, pfr: false, threeBet: false, threeBetOpp: false, sawFlop: false, ...o,
});

/** p1 vs p2 heads-up; p2 shows down on even hands, mucks on odd ones. */
function record(i: number, endedAt: Date, table = tableId): HandRecord {
  const showdown = i % 2 === 0;
  const p1Won = i % 3 !== 0;
  const pot = 1_000 + i;
  const half = Math.floor(pot / 2);
  const net1 = p1Won ? half : -half;
  return {
    tableId: table,
    clubId,
    handNumber: i + 1,
    gameType: 'NLH',
    tableName: 'NLH 1/2',
    smallBlindCents: 100,
    bigBlindCents: 200,
    dealerSeat: 0,
    board: showdown ? ['As', 'Kd', '7c', '2h', '9s'] : [],
    potCents: pot,
    rakeCents: 0,
    startedAt: new Date(endedAt.getTime() - 30_000),
    endedAt,
    players: [
      {
        userId: u.p1!.id, nickname: u.p1!.nickname, isMock: false, seatIndex: 0,
        startStackCents: 10_000, endStackCents: 10_000 + net1,
        netCents: net1, wonCents: p1Won ? pot : 0,
        holeCards: ['Ah', 'Ac'], showedDown: showdown, wonAtShowdown: showdown && p1Won,
        flags: flags({ vpip: true, pfr: true, sawFlop: showdown }),
      },
      {
        userId: u.p2!.id, nickname: u.p2!.nickname, isMock: false, seatIndex: 1,
        startStackCents: 10_000, endStackCents: 10_000 - net1,
        netCents: -net1, wonCents: p1Won ? 0 : pot,
        holeCards: ['Qs', 'Jd'], showedDown: showdown, wonAtShowdown: showdown && !p1Won,
        flags: flags({ vpip: true, sawFlop: showdown }),
      },
    ],
    actions: [
      { seq: 0, street: 'PREFLOP', userId: u.p1!.id, seatIndex: 0, type: 'POST_SB', amountCents: 100, totalBetCents: 100, potAfterCents: 100 },
      { seq: 1, street: 'PREFLOP', userId: u.p2!.id, seatIndex: 1, type: 'POST_BB', amountCents: 200, totalBetCents: 200, potAfterCents: 300 },
    ],
    pots: [{ potIndex: 0, amountCents: pot, rakeCents: 0, eligibleUserIds: [u.p1!.id, u.p2!.id], winners: [{ userId: (p1Won ? u.p1 : u.p2)!.id, amountCents: pot }] }],
  };
}

beforeAll(async () => {
  for (const n of ['owner', 'agent', 'p1', 'p2', 'lurker', 'outsider']) u[n] = await makeUser(tag, n);
  u.admin = await makeUser(tag, 'admin', { role: UserRole.ADMIN });
  clubId = (await makeClub(tag, u.owner!)).id;
  await addMember(clubId, u.agent!, { role: ClubRole.AGENT });
  for (const n of ['p1', 'p2', 'lurker']) await addMember(clubId, u[n]!);
  tableId = await makeTable(clubId);
  otherTableId = await makeTable(clubId);
  const base = Date.now() - 60 * 60 * 1000;
  for (let i = 0; i < 25; i++) {
    handIds.push(await persistHand(record(i, new Date(base + i * 1000))));
  }
  api = await startApi([
    ['/api/hands', handsRouter],
    ['/api/clubs', clubRouter],
    ['/api', devToolsRouter],
  ]);
});

afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

describe('GET /api/hands/mine', () => {
  it('pages newest first with a cursor, no gaps or duplicates', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await api.call('GET', `/api/hands/mine?limit=10${cursor ? `&cursor=${cursor}` : ''}`, u.p1);
      expect(res.status).toBe(200);
      seen.push(...res.body.hands.map((x: { id: string }) => x.id));
      cursor = res.body.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual([...handIds].reverse());
  });

  it('summary shape: cents as numbers, my cards + net, winners', async () => {
    const res = await api.call('GET', '/api/hands/mine?limit=1', u.p2);
    const s = res.body.hands[0];
    expect(s).toMatchObject({
      id: handIds[24], tableId, tableName: 'NLH 1/2', clubId, handNumber: 25, gameType: 'NLH',
      board: ['As', 'Kd', '7c', '2h', '9s'], potCents: 1_024, rakeCents: 0,
      myNetCents: 512, myHoleCards: ['Qs', 'Jd'], // i = 24: p2 wins (24 % 3 === 0)
      winners: [{ userId: u.p2!.id, nickname: u.p2!.nickname, amountCents: 1_024 }],
    });
    expect(typeof s.startedAt).toBe('string');
    expect(res.body.nextCursor).toBe(handIds[24]);
  });

  it('empty for someone who never played; bad limit / cursor → 400; no token → 401', async () => {
    expect((await api.call('GET', '/api/hands/mine', u.lurker)).body).toEqual({ hands: [], nextCursor: null });
    expect((await api.call('GET', '/api/hands/mine?limit=0', u.p1)).status).toBe(400);
    expect((await api.call('GET', '/api/hands/mine?cursor=nope', u.p1)).status).toBe(400);
    expect((await api.call('GET', '/api/hands/mine')).status).toBe(401);
  });
});

describe('GET /api/hands/table/:tableId', () => {
  it('staff and ADMIN see every hand; players who played see theirs; others are refused', async () => {
    for (const who of ['owner', 'agent', 'admin', 'p1']) {
      const res = await api.call('GET', `/api/hands/table/${tableId}?limit=100`, u[who]);
      expect(res.status, who).toBe(200);
      expect(res.body.hands).toHaveLength(25);
      expect(res.body.nextCursor).toBeNull();
    }
    const staffView = (await api.call('GET', `/api/hands/table/${tableId}?limit=1`, u.agent)).body.hands[0];
    expect(staffView.myNetCents).toBeNull();
    expect(staffView.myHoleCards).toBeNull();
    // Member who never played at this table / club outsider.
    expect((await api.call('GET', `/api/hands/table/${tableId}`, u.lurker)).status).toBe(403);
    expect((await api.call('GET', `/api/hands/table/${tableId}`, u.outsider)).status).toBe(403);
    expect((await api.call('GET', `/api/hands/table/${otherTableId}`, u.p1)).status).toBe(403);
    expect((await api.call('GET', `/api/hands/table/nope`, u.p1)).status).toBe(404);
  });
});

describe('GET /api/hands/:handId — redaction', () => {
  it("own cards always; others' only if shown at showdown", async () => {
    const shown = handIds[24]!; // even ⇒ showdown
    const mucked = handIds[23]!; // odd ⇒ no showdown

    const a = (await api.call('GET', `/api/hands/${shown}`, u.p1)).body.hand;
    expect(a.players.map((p: { holeCards: string[] | null }) => p.holeCards)).toEqual([['Ah', 'Ac'], ['Qs', 'Jd']]);
    expect(a).toMatchObject({
      smallBlindCents: 100, bigBlindCents: 200, dealerSeat: 0,
      streets: { FLOP: ['As', 'Kd', '7c'], TURN: ['2h'], RIVER: ['9s'] },
      pots: [{ index: 0, amountCents: 1_024, eligibleUserIds: [u.p1!.id, u.p2!.id], winners: [{ userId: u.p2!.id, amountCents: 1_024 }] }],
    });
    expect(a.actions[1]).toEqual({
      seq: 1, street: 'PREFLOP', userId: u.p2!.id, seatIndex: 1, type: 'POST_BB',
      amountCents: 200, totalBetCents: 200, potAfterCents: 300,
    });
    expect(a.players[1]).toMatchObject({ showedDown: true, startStackCents: 10_000, endStackCents: 10_512, netCents: 512 });

    const b = (await api.call('GET', `/api/hands/${mucked}`, u.p1)).body.hand;
    expect(b.players.map((p: { holeCards: string[] | null }) => p.holeCards)).toEqual([['Ah', 'Ac'], null]);
    expect(b.streets).toEqual({ FLOP: [], TURN: [], RIVER: [] });
    const c = (await api.call('GET', `/api/hands/${mucked}`, u.p2)).body.hand;
    expect(c.players.map((p: { holeCards: string[] | null }) => p.holeCards)).toEqual([null, ['Qs', 'Jd']]);
    // Staff see the hand but no mucked cards either.
    const d = (await api.call('GET', `/api/hands/${mucked}`, u.owner)).body.hand;
    expect(d.players.map((p: { holeCards: string[] | null }) => p.holeCards)).toEqual([null, null]);
    expect(d.myHoleCards).toBeNull();
  });

  it('non-participants: member 403, outsider 404, unknown 404; ADMIN allowed', async () => {
    expect((await api.call('GET', `/api/hands/${handIds[0]}`, u.lurker)).status).toBe(403);
    expect((await api.call('GET', `/api/hands/${handIds[0]}`, u.outsider)).status).toBe(404);
    expect((await api.call('GET', `/api/hands/nope`, u.p1)).status).toBe(404);
    expect((await api.call('GET', `/api/hands/${handIds[0]}`, u.admin)).status).toBe(200);
  });
});

describe('player stats from hand history', () => {
  it('402 without the PLAYER_STATS entitlement (paywall unchanged)', async () => {
    const res = await api.call('GET', `/api/clubs/${clubId}/players/${u.p1!.id}/stats`, u.p2);
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ code: 'ENTITLEMENT_REQUIRED', feature: 'PLAYER_STATS' });
  });

  it('stub:false with real numbers once entitled', async () => {
    await prisma.userEntitlement.create({ data: { userId: u.p2!.id, feature: 'PLAYER_STATS' } });
    const res = await api.call('GET', `/api/clubs/${clubId}/players/${u.p1!.id}/stats`, u.p2);
    expect(res.status).toBe(200);
    // 25 hands; 13 showdowns (even i); p1 wins unless i % 3 === 0.
    const showdownWins = [...Array(25).keys()].filter((i) => i % 2 === 0 && i % 3 !== 0).length; // 8
    const net = [...Array(25).keys()].reduce((s, i) => s + (i % 3 !== 0 ? 1 : -1) * Math.floor((1_000 + i) / 2), 0);
    expect(res.body).toMatchObject({
      stub: false,
      isMock: false,
      handsPlayed: 25,
      hands: 25,
      vpip: 100,
      pfr: 100,
      threeBet: 0,
      showdownPct: 100, // every hand that saw the flop went to showdown
      wonAtShowdownPct: Math.round((showdownWins * 1000) / 13) / 10,
      netCents: net,
      biggestPotWonCents: 1_023, // i = 23
    });
    expect(typeof res.body.bbPer100).toBe('number');
  });
});

describe('retention sweep', () => {
  it('deletes only hands older than the window, with their children; ledgers untouched', async () => {
    const old = await persistHand(record(100, new Date(Date.now() - 91 * 24 * 3600 * 1000), otherTableId));
    const recent = await persistHand(record(101, new Date(Date.now() - 89 * 24 * 3600 * 1000), otherTableId));
    await prisma.transactionLedger.create({
      data: { userId: u.p1!.id, clubId, amountCents: 5n, type: 'ADJUSTMENT', memo: 'retention-test' },
    });
    const ledgerBefore = await prisma.transactionLedger.count();
    const rakeBefore = await prisma.ledger.count();

    expect(await deleteExpiredHands(90)).toBe(1);
    expect(await prisma.hand.findUnique({ where: { id: old } })).toBeNull();
    expect(await prisma.handPlayer.count({ where: { handId: old } })).toBe(0);
    expect(await prisma.handAction.count({ where: { handId: old } })).toBe(0);
    expect(await prisma.handPot.count({ where: { handId: old } })).toBe(0);
    expect(await prisma.hand.findUnique({ where: { id: recent } })).not.toBeNull();
    expect(await prisma.hand.count({ where: { tableId } })).toBe(25);
    expect(await prisma.transactionLedger.count()).toBe(ledgerBefore);
    expect(await prisma.ledger.count()).toBe(rakeBefore);
  });
});

describe('dev tools in production', () => {
  it('mock-user injection is refused for everyone, ADMIN included, when NODE_ENV=production', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      for (const who of ['admin', 'owner']) {
        const res = await api.call('POST', `/api/tables/${tableId}/mock-user`, u[who]);
        expect(res.status, who).toBe(403);
        expect(res.body.message).toMatch(/disabled in production/);
      }
      await expect(mockSeatUser(tableId)).rejects.toBeInstanceOf(ForbiddenError);
    } finally {
      process.env.NODE_ENV = prev;
    }
    process.env.RENDER = 'true';
    try {
      expect((await api.call('POST', `/api/tables/${tableId}/mock-user`, u.admin)).status).toBe(403);
    } finally {
      delete process.env.RENDER;
    }
  });
});
