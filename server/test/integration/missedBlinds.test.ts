/**
 * Audit E1 over real sockets: a player who sits out while the blinds pass
 * owes them. `client:sitIn` alone does not deal them back in; with
 * `missedBlinds: 'POST'` they pay (big blind live + small blind dead), with
 * `'WAIT'` they come back on the big blind. Standing up and sitting back down
 * does not clear the debt. Chips are counted all the way.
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
  startTableSockets,
  type SocketHarness,
  type TableClient,
  waitFor,
  walletCents,
} from './helpers';

// Many hands are played: shrink the showdown / next-hand pauses (test only).
process.env.TABLE_PACING_SCALE = '0.02';

const tag = newTag('e1');
let h: SocketHarness;
let clubId: string;
let tableId: string;
const users: User[] = [];
const clients: TableClient[] = [];

const WALLET = 50_000;
const BUY_IN = 10_000;
const SB = 100;
const BB = 200;
/** The player who dodges: seat 4 of 5. */
const X = 4;

const sitDown = (c: TableClient, seatIndex: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn: BUY_IN }, resolve));
const resync = (c: TableClient) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });
/** X's own view (their hole cards are only in their own state). */
const view = () => resync(clients[X]!);

/** A hand is running and somebody is on the clock. */
const parked = (afterHand = 0) =>
  waitFor(async () => {
    const s = await view();
    return s.handInProgress && s.currentTurn >= 0 && s.handNumber > afterHand ? s : null;
  }, 15_000, `a hand after #${afterHand}`);

/** Fold the running hand out; resolves once it is over. */
async function finishHand(): Promise<void> {
  const start = await view();
  if (!start.handInProgress) return;
  await waitFor(async () => {
    const s = await view();
    if (!s.handInProgress || s.handNumber !== start.handNumber) return true;
    const seat = s.seats[s.currentTurn];
    const client = clients[users.findIndex((u) => u.id === seat?.userId)];
    if (client) client.emit('client:playerAction', { tableId, action: 'FOLD', turnSeq: s.turnSeq });
    await sleep(20);
    return false;
  }, 15_000, 'hand to end');
}

/** Finish the running hand and return the next one, parked on its first decision. */
async function nextHand(): Promise<TableStateUpdatePayload> {
  const now = await view();
  await finishHand();
  return parked(now.handNumber);
}

/** Play on until `done(state)` holds for a parked hand. */
async function playUntil(
  done: (s: TableStateUpdatePayload) => boolean,
  label: string,
  maxHands = 14,
): Promise<TableStateUpdatePayload> {
  let s = await parked();
  for (let i = 0; i < maxHands; i++) {
    if (done(s)) return s;
    s = await nextHand();
  }
  if (done(s)) return s;
  throw new Error(`never reached: ${label}`);
}

const chipsAtTable = (s: TableStateUpdatePayload): number =>
  s.seats.reduce((sum, seat) => sum + seat.stack, 0) + s.pot;

beforeAll(async () => {
  h = await startTableSockets();
  const owner = await makeUser(tag, 'owner');
  clubId = (await makeClub(tag, owner)).id;
  tableId = await makeTable(clubId, { actionTime: 60 });
  for (let i = 0; i < 5; i++) {
    const user = await makeUser(tag, `p${i}`);
    await addMember(clubId, user, { chipsCents: WALLET });
    const c = await h.client(user);
    expect(await sitDown(c, i)).toMatchObject({ ok: true });
    users.push(user);
    clients.push(c);
  }
  await parked();
});

afterAll(async () => {
  delete process.env.TABLE_PACING_SCALE;
  await h.close();
  await prisma.$disconnect();
});

describe('missed blinds over the socket (audit E1)', () => {
  it('sitting out while both blinds pass is recorded on the seat', async () => {
    clients[X]!.emit('client:sitOut', { tableId });
    const s = await playUntil(
      (st) => !!st.seats[X]!.missedBigBlind && !!st.seats[X]!.missedSmallBlind,
      'both blinds missed',
    );
    expect(s.seats[X]).toMatchObject({ sittingOutNextHand: true, stack: expect.any(Number) });
    expect(chipsAtTable(s)).toBe(5 * BUY_IN);
  });

  it('sit-in without a choice does not deal the player back in, and charges nothing', async () => {
    const before = (await view()).seats[X]!.stack;
    clients[X]!.emit('client:sitIn', { tableId });
    await waitFor(async () => !(await view()).seats[X]!.sittingOutNextHand, 3_000, 'sit-in applied');
    // The next hand has the button on seat 0: X is nowhere near the big blind.
    const s = await nextHand();
    expect(s.dealerButtonPosition).toBe(0);
    expect(s.seats[X]).toMatchObject({
      status: 'SITTING_OUT',
      holeCards: [],
      stack: before,
      missedBigBlind: true,
      missedSmallBlind: true,
    });
    expect(s.seats[X]!.missedBlindChoice).toBeUndefined();
  });

  it('a malformed choice is refused', async () => {
    const errors: TableErrorPayload[] = [];
    clients[X]!.on('server:tableError', (p) => errors.push(p));
    (clients[X] as unknown as { emit: (e: string, p: unknown) => void }).emit('client:sitIn', {
      tableId,
      missedBlinds: 'FREE',
    });
    await waitFor(async () => errors.length > 0, 3_000, 'refusal');
    expect(errors[0]).toMatchObject({ tableId, code: 'BAD_REQUEST' });
    expect((await view()).seats[X]!.missedBlindChoice).toBeUndefined();
  });

  it("'POST': dealt in at the next allowed hand, big blind live + small blind dead", async () => {
    // With the button on seat 0 the next hand is button 1, SB 2, BB 3 — seat 4
    // comes in between the blinds and the button.
    const on0 = await playUntil((st) => st.dealerButtonPosition === 0, 'button on seat 0');
    const before = on0.seats[X]!.stack;
    clients[X]!.emit('client:sitIn', { tableId, missedBlinds: 'POST' });
    await waitFor(async () => (await view()).seats[X]!.missedBlindChoice === 'POST', 3_000, 'choice stored');

    const s = await nextHand();
    expect(s.dealerButtonPosition).toBe(1);
    expect(s.seats[X]).toMatchObject({
      status: 'ACTIVE',
      stack: before - BB - SB,
      committedThisStreet: BB,
      committedThisHand: BB + SB,
      deadThisHand: SB,
      missedBigBlind: false,
      missedSmallBlind: false,
    });
    expect(s.seats[X]!.holeCards).toHaveLength(2);
    expect(s.seats[X]!.missedBlindChoice).toBeUndefined();
    expect(s.pot).toBe(SB + BB + BB + SB);
    expect(s.totalPot).toBe(s.pot);
    expect(s.currentTurn).toBe(X); // left of the big blind
    expect(chipsAtTable(s)).toBe(5 * BUY_IN);

    // Square again: the following hands are ordinary.
    const after = await nextHand();
    expect(after.seats[X]!.holeCards).toHaveLength(2);
    expect(after.seats[X]!.deadThisHand ?? 0).toBe(0);
    expect(chipsAtTable(after)).toBe(5 * BUY_IN);
  });

  it("leaving and re-joining keeps the debt; 'WAIT' comes back on the big blind", async () => {
    clients[X]!.emit('client:sitOut', { tableId });
    const owing = await playUntil((st) => !!st.seats[X]!.missedBigBlind, 'big blind missed again');
    const stack = owing.seats[X]!.stack;

    // Stand up (cashes out) and sit straight back down.
    const walletBefore = await walletCents(clubId, users[X]!.id);
    clients[X]!.emit('client:standUp', { tableId });
    await waitFor(
      async () => (await walletCents(clubId, users[X]!.id)) === walletBefore + stack,
      5_000,
      'cash-out',
    );
    expect(await sitDown(clients[X]!, X)).toMatchObject({ ok: true });
    const back = await view();
    expect(back.seats[X]).toMatchObject({ userId: users[X]!.id, missedBigBlind: true, stack: BUY_IN });

    // Not dealt in just for having sat down again.
    const next = await nextHand();
    expect(next.seats[X]!.holeCards).toEqual([]);

    clients[X]!.emit('client:sitIn', { tableId, missedBlinds: 'WAIT' });
    const dealt = await playUntil((st) => st.seats[X]!.holeCards.length > 0, 'dealt in again');
    // Came in as the big blind and paid exactly that.
    expect(dealt.seats[X]).toMatchObject({
      stack: BUY_IN - BB,
      committedThisHand: BB,
      missedBigBlind: false,
      missedSmallBlind: false,
    });
    expect(dealt.seats[X]!.deadThisHand ?? 0).toBe(0);
    expect(dealt.pot).toBe(SB + BB);
    // Every chip: what was there, minus the stack X cashed out, plus the new buy-in.
    expect(chipsAtTable(dealt)).toBe(5 * BUY_IN - stack + BUY_IN);
  });
});
