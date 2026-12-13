/**
 * Audit S1 — a socket event sent with no payload (or a malformed one) used to
 * throw inside the socket.io dispatcher (`({ tableId }) => …` on `undefined`),
 * which is an uncaughtException → the server shut down, cancelled every open
 * hand and refunded the stacks. A losing player could void a hand at will.
 *
 * Every client → server event is fired here with empty and malformed payloads
 * in the middle of a live hand. Nothing may escape to the process, every
 * message is answered with a refusal, and the hand carries on untouched.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import type { SeatAck, TableErrorPayload, TableStateUpdatePayload } from '../../src/socket/events';
import {
  addMember,
  makeClub,
  makeTable,
  makeUser,
  newTag,
  sleep,
  type SocketHarness,
  startTableSockets,
  type TableClient,
  waitFor,
  walletCents,
} from './helpers';

const tag = newTag('bad');
let h: SocketHarness;
let clubId: string;
let tableId: string;
const u: Record<string, User> = {};
let alice: TableClient;
let bob: TableClient;

const WALLET = 100_000;
const BUY_IN = 20_000;

/** Anything that reaches the process instead of being answered on the socket. */
const escaped: unknown[] = [];
const onEscape = (err: unknown): void => {
  escaped.push(err);
};

/** Untyped emit — the whole point is to send what the typed client can't. */
const raw = (c: TableClient, event: string, ...args: unknown[]): void => {
  (c as unknown as { emit: (e: string, ...a: unknown[]) => void }).emit(event, ...args);
};
/** Emit with a trailing ack and wait for it (or `null` if the server never acks). */
const rawAck = (c: TableClient, event: string, ...args: unknown[]) =>
  new Promise<{ ok?: boolean; error?: { code?: string } } | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 2_000);
    raw(c, event, ...args, (res: { ok?: boolean }) => {
      clearTimeout(timer);
      resolve(res);
    });
  });

const sitDown = (c: TableClient, seatIndex: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn: BUY_IN }, resolve));
const resync = (c: TableClient) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });

/** The parts of the table that a bad message must never change. */
const fingerprint = (s: TableStateUpdatePayload) => ({
  handNumber: s.handNumber,
  handInProgress: s.handInProgress,
  phase: s.phase,
  currentTurn: s.currentTurn,
  pot: s.pot,
  currentBet: s.currentBet,
  seats: s.seats
    .filter((x) => x.userId)
    .map((x) => ({
      index: x.index,
      userId: x.userId,
      stack: x.stack,
      status: x.status,
      sittingOutNextHand: x.sittingOutNextHand,
    })),
});

/** No payload at all, then every wrong shape a client can put on the wire. */
const EMPTY_AND_MALFORMED: unknown[][] = [
  [],
  [null],
  [undefined],
  ['a string'],
  [42],
  [true],
  [[]],
  [[{ tableId: 'x' }]],
  [{}],
  [{ tableId: null }],
  [{ tableId: 123 }],
  [{ tableId: '' }],
  [{ tableId: {} }],
  [{ tableId: ['t'] }],
  [{ tableId: 'x'.repeat(5_000) }],
];

beforeAll(async () => {
  process.on('uncaughtException', onEscape);
  process.on('unhandledRejection', onEscape);

  h = await startTableSockets();
  for (const n of ['owner', 'alice', 'bob']) u[n] = await makeUser(tag, n);
  const club = await makeClub(tag, u.owner!);
  clubId = club.id;
  await addMember(clubId, u.alice!, { chipsCents: WALLET });
  await addMember(clubId, u.bob!, { chipsCents: WALLET });
  tableId = await makeTable(clubId, { actionTime: 60 });

  alice = await h.client(u.alice!);
  bob = await h.client(u.bob!);
  expect(await sitDown(alice, 0)).toMatchObject({ ok: true });
  expect(await sitDown(bob, 1)).toMatchObject({ ok: true });
  await waitFor(async () => (await resync(alice)).handInProgress, 15_000, 'a live hand');
});

afterAll(async () => {
  await h.close();
  process.off('uncaughtException', onEscape);
  process.off('unhandledRejection', onEscape);
  await prisma.$disconnect();
});

describe('empty and malformed socket payloads during a live hand', () => {
  it.each([
    'client:sitOut',
    'client:sitIn',
    'client:resync',
    'client:playerAction',
    'client:standUp',
  ])('%s — refused with BAD_REQUEST, the hand is untouched', async (event) => {
    const before = fingerprint(await resync(alice));
    expect(before.handInProgress).toBe(true);

    for (const c of [alice, bob]) {
      const errors: TableErrorPayload[] = [];
      const collect = (p: TableErrorPayload): number => errors.push(p);
      c.on('server:tableError', collect);
      for (const args of EMPTY_AND_MALFORMED) raw(c, event, ...args);
      await waitFor(async () => errors.length >= EMPTY_AND_MALFORMED.length, 5_000, `${event} refusals`);
      c.off('server:tableError', collect);
      expect(errors).toHaveLength(EMPTY_AND_MALFORMED.length);
      for (const e of errors) expect(e).toMatchObject({ code: 'BAD_REQUEST', message: 'tableId is required' });
    }

    expect(fingerprint(await resync(alice))).toEqual(before);
    expect(escaped).toEqual([]);
  });

  it('client:leaveTable / client:unwatchClub / client:ping — silently ignored, the hand is untouched', async () => {
    const before = fingerprint(await resync(alice));
    for (const event of ['client:leaveTable', 'client:unwatchClub', 'client:ping']) {
      for (const args of EMPTY_AND_MALFORMED) raw(alice, event, ...args);
    }
    await sleep(300);
    const after = await resync(alice);
    expect(fingerprint(after)).toEqual(before);
    // Still in the room and seated: a malformed leave didn't sit anyone out.
    expect(after.seats.find((s) => s.userId === u.alice!.id)).toMatchObject({ status: 'ACTIVE', sittingOutNextHand: false });
    expect(escaped).toEqual([]);
  });

  it.each([
    'client:joinTable',
    'client:sitDown',
    'client:watchClub',
    'table:chat',
    'table:emote',
    'table:rebuy',
    'table:autoRebuy',
  ])('%s — every bad payload is answered { ok: false } through the ack', async (event) => {
    const before = fingerprint(await resync(alice));
    for (const args of EMPTY_AND_MALFORMED) {
      const res = await rawAck(bob, event, ...args);
      expect(res, `${event} ${JSON.stringify(args)}`).toMatchObject({ ok: false, error: { code: expect.any(String) } });
    }
    // …and without an ack callback nothing blows up either.
    for (const args of EMPTY_AND_MALFORMED) raw(bob, event, ...args);
    await sleep(200);
    expect(fingerprint(await resync(alice))).toEqual(before);
    expect(escaped).toEqual([]);
  });

  it('client:playerAction with a real tableId but garbage action / amount is refused and the turn does not move', async () => {
    const s = await resync(alice);
    const before = fingerprint(s);
    const actor = s.seats[s.currentTurn]!;
    const sock = actor.userId === u.alice!.id ? alice : bob;
    const errors: TableErrorPayload[] = [];
    const collect = (p: TableErrorPayload): number => errors.push(p);
    sock.on('server:tableError', collect);

    const bad: Record<string, unknown>[] = [
      { tableId },
      { tableId, action: null },
      { tableId, action: 'NUKE' },
      { tableId, action: 'fold' },
      { tableId, action: 7 },
      { tableId, action: { toString: 'FOLD' } },
      { tableId, action: ['FOLD'] },
      { tableId, action: 'RAISE', amount: 'lots' },
      { tableId, action: 'RAISE', amount: '600' },
      { tableId, action: 'RAISE', amount: -600 },
      { tableId, action: 'RAISE', amount: 600.5 },
      { tableId, action: 'RAISE', amount: 1e300 },
      { tableId, action: 'RAISE', amount: {} },
      { tableId, action: 'RAISE', amount: [600] },
      { tableId, action: 'CALL', amount: true },
    ];
    for (const payload of bad) raw(sock, 'client:playerAction', payload);
    await waitFor(async () => errors.length >= bad.length, 5_000, 'action refusals');
    sock.off('server:tableError', collect);
    expect(errors).toHaveLength(bad.length);
    for (const e of errors) expect(e).toMatchObject({ tableId, code: 'BAD_REQUEST' });

    expect(fingerprint(await resync(alice))).toEqual(before);
    expect(escaped).toEqual([]);
  });

  it('after all of that the server is alive: the same hand plays on and no stack was refunded', async () => {
    const s = await resync(alice);
    expect(s.handInProgress).toBe(true);
    // Chips are still on the table, not handed back to the wallets.
    expect(await walletCents(clubId, u.alice!.id)).toBe(WALLET - BUY_IN);
    expect(await walletCents(clubId, u.bob!.id)).toBe(WALLET - BUY_IN);

    const actor = s.seats[s.currentTurn]!;
    const sock = actor.userId === u.alice!.id ? alice : bob;
    await sleep(350); // clear the per-socket action pacing
    sock.emit('client:playerAction', { tableId, action: 'CALL', turnSeq: s.turnSeq });
    const moved = await waitFor(async () => {
      const n = await resync(alice);
      return n.handNumber === s.handNumber && n.currentTurn !== s.currentTurn ? n : null;
    }, 5_000, 'a normal action to be applied');
    expect(moved.handNumber).toBe(s.handNumber);
    expect(escaped).toEqual([]);
  });
});
