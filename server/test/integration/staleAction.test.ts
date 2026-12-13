/**
 * Audit E2 over real sockets: `client:playerAction` must name the decision it
 * answers (`turnSeq`, sent in every state and action prompt).
 *   • a duplicate CALL after the opponent's all-in is refused (`STALE_ACTION`);
 *   • a missing / malformed number is refused (`BAD_REQUEST`), a wrong one is
 *     `STALE_ACTION` — nothing moves, the server stays up;
 *   • the right number is accepted, also after a resync and a reconnect.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma';
import type {
  ActionPromptPayload,
  SeatAck,
  TableErrorPayload,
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

const tag = newTag('stale');
let h: SocketHarness;
let clubId: string;

const WALLET = 50_000;
const BUY_IN = 10_000;

beforeAll(async () => {
  h = await startTableSockets();
  const owner = await makeUser(tag, 'owner');
  clubId = (await makeClub(tag, owner)).id;
});

afterAll(async () => {
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, tableId: string, seatIndex: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn: BUY_IN }, resolve));
const resync = (c: TableClient, tableId: string) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', resolve);
    c.emit('client:resync', { tableId });
  });
/** Send anything, bypassing the typed contract. */
const raw = (c: TableClient, payload: Record<string, unknown>) =>
  (c as unknown as { emit: (e: string, p: unknown) => void }).emit('client:playerAction', payload);

let round = 0;
/** Two players seated heads-up with hand #1 running. */
async function headsUp() {
  round += 1;
  const tableId = await makeTable(clubId, { actionTime: 60 });
  const users: User[] = [];
  const clients: TableClient[] = [];
  for (let i = 0; i < 2; i++) {
    const user = await makeUser(tag, `p${round}x${i}`);
    await addMember(clubId, user, { chipsCents: WALLET });
    const c = await h.client(user);
    expect(await sitDown(c, tableId, i)).toMatchObject({ ok: true });
    users.push(user);
    clients.push(c);
  }
  const byUser = new Map(users.map((u, i) => [u.id, clients[i]!]));
  const state = await waitFor(async () => {
    const s = await resync(clients[0]!, tableId);
    return s.handInProgress && s.currentTurn >= 0 ? s : null;
  }, 15_000, 'first hand');
  return { tableId, users, clients, byUser, state };
}

const errorsOf = (c: TableClient): TableErrorPayload[] => {
  const errors: TableErrorPayload[] = [];
  c.on('server:tableError', (p) => errors.push(p));
  return errors;
};

const turnOf = async (c: TableClient, tableId: string, userId: string) =>
  waitFor(async () => {
    const s = await resync(c, tableId);
    return s.handInProgress && s.seats[s.currentTurn]?.userId === userId ? s : null;
  }, 5_000, `turn of ${userId}`);

describe('stale player actions over the socket (audit E2)', () => {
  it('a duplicate CALL after the opponent goes all-in is refused; the hero keeps their stack and their turn', async () => {
    const { tableId, byUser, clients, state } = await headsUp();
    const hero = state.seats[state.currentTurn]!;
    const villain = state.seats.find((s) => s.userId && s.userId !== hero.userId)!;
    const heroSock = byUser.get(hero.userId!)!;
    const villainSock = byUser.get(villain.userId!)!;
    const errors = errorsOf(heroSock);
    const owed = state.currentBet - hero.committedThisStreet;
    expect(owed).toBeGreaterThan(0);

    // Hero calls the small bet — accepted.
    const call = { tableId, action: 'CALL' as const, turnSeq: state.turnSeq };
    heroSock.emit('client:playerAction', call);
    const villainTurn = await turnOf(clients[0]!, tableId, villain.userId!);
    expect(villainTurn.turnSeq).toBeGreaterThan(state.turnSeq);
    expect(villainTurn.seats[hero.index]!.stack).toBe(hero.stack - owed);

    // Villain shoves.
    villainSock.emit('client:playerAction', {
      tableId,
      action: 'RAISE',
      amount: villain.committedThisStreet + villain.stack,
      turnSeq: villainTurn.turnSeq,
    });
    const facingShove = await turnOf(clients[0]!, tableId, hero.userId!);
    expect(facingShove.currentBet).toBe(villain.committedThisStreet + villain.stack);

    // The very same CALL is sent again (double tap / delayed packet).
    await sleep(300); // per-socket action pacing
    heroSock.emit('client:playerAction', call);
    await waitFor(async () => errors.length > 0, 3_000, 'stale refusal');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ tableId, code: 'STALE_ACTION' });

    const after = await resync(clients[0]!, tableId);
    expect(after.turnSeq).toBe(facingShove.turnSeq);
    expect(after.currentTurn).toBe(hero.index);
    expect(after.pot).toBe(facingShove.pot);
    expect(after.seats[hero.index]!.stack).toBe(hero.stack - owed); // not all-in

    // The same action with the current number is accepted.
    await sleep(300);
    heroSock.emit('client:playerAction', { tableId, action: 'CALL', turnSeq: after.turnSeq });
    const called = await waitFor(async () => {
      const s = await resync(clients[0]!, tableId);
      return s.currentTurn !== hero.index || !s.handInProgress ? s : null;
    }, 5_000, 'call of the shove');
    expect(called.handNumber).toBe(state.handNumber);
    expect(errors).toHaveLength(1);
  });

  it('a missing or malformed number is BAD_REQUEST, a wrong one is STALE_ACTION — the turn does not move', async () => {
    const { tableId, byUser, clients, state } = await headsUp();
    const hero = state.seats[state.currentTurn]!;
    const sock = byUser.get(hero.userId!)!;
    const errors = errorsOf(sock);

    const malformed: Record<string, unknown>[] = [
      { tableId, action: 'CALL' },
      { tableId, action: 'CALL', turnSeq: null },
      { tableId, action: 'CALL', turnSeq: String(state.turnSeq) },
      { tableId, action: 'CALL', turnSeq: state.turnSeq + 0.5 },
      { tableId, action: 'CALL', turnSeq: -1 },
      { tableId, action: 'CALL', turnSeq: {} },
      { tableId, action: 'CALL', turnSeq: [state.turnSeq] },
    ];
    for (const payload of malformed) raw(sock, payload);
    await waitFor(async () => errors.length >= malformed.length, 5_000, 'malformed refusals');
    for (const e of errors) expect(e).toMatchObject({ tableId, code: 'BAD_REQUEST' });

    errors.length = 0;
    for (const wrong of [state.turnSeq - 1, state.turnSeq + 1, state.turnSeq + 1_000]) {
      await sleep(300);
      raw(sock, { tableId, action: 'CALL', turnSeq: wrong });
    }
    await waitFor(async () => errors.length >= 3, 5_000, 'stale refusals');
    for (const e of errors) expect(e).toMatchObject({ tableId, code: 'STALE_ACTION' });

    const same = await resync(clients[0]!, tableId);
    expect(same).toMatchObject({
      turnSeq: state.turnSeq,
      currentTurn: state.currentTurn,
      pot: state.pot,
      handNumber: state.handNumber,
    });
    expect(same.seats[hero.index]!.stack).toBe(hero.stack);
  });

  it('resync and reconnect hand back the current number, and the player can act on it', async () => {
    const { tableId, users, byUser, clients, state } = await headsUp();
    const hero = state.seats[state.currentTurn]!;
    const heroUser = users.find((u) => u.id === hero.userId)!;
    const oldSock = byUser.get(hero.userId!)!;
    const observer = clients.find((c) => c !== oldSock)!;

    // Resync: same decision, same number, and the re-sent prompt agrees.
    const prompts: ActionPromptPayload[] = [];
    oldSock.on('server:actionPrompt', (p) => prompts.push(p));
    const again = await resync(oldSock, tableId);
    expect(again.turnSeq).toBe(state.turnSeq);
    await waitFor(async () => prompts.length > 0, 3_000, 're-sent prompt');
    expect(prompts[0]).toMatchObject({ tableId, seatIndex: hero.index, turnSeq: state.turnSeq });

    // Reconnect on a brand-new socket: the seat is held, the decision is the same one.
    oldSock.disconnect();
    await sleep(200);
    const fresh = await h.client(heroUser);
    const freshPrompts: ActionPromptPayload[] = [];
    const freshErrors = errorsOf(fresh);
    fresh.on('server:actionPrompt', (p) => freshPrompts.push(p));
    const joined = new Promise<TableStateUpdatePayload>((resolve) => fresh.once('server:tableStateUpdate', resolve));
    await new Promise<SeatAck>((resolve) => fresh.emit('client:joinTable', { tableId, buyIn: 0 }, resolve));
    const rejoined = await joined;
    expect(rejoined.currentTurn).toBe(hero.index);
    expect(rejoined.turnSeq).toBe(state.turnSeq);
    await waitFor(async () => freshPrompts.length > 0, 3_000, 'prompt after reconnect');
    expect(freshPrompts[0]!.turnSeq).toBe(state.turnSeq);

    fresh.emit('client:playerAction', { tableId, action: 'CALL', turnSeq: rejoined.turnSeq });
    const moved = await waitFor(async () => {
      const s = await resync(observer, tableId);
      return s.currentTurn !== hero.index ? s : null;
    }, 5_000, 'action after reconnect');
    expect(moved.handNumber).toBe(state.handNumber);
    expect(moved.turnSeq).toBe(state.turnSeq + 1);
    expect(freshErrors).toEqual([]);
  });
});
