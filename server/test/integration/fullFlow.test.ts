/**
 * The whole table flow over real sockets, with the money checked after every
 * step:
 *
 *   join → buy-in → hand to showdown → no-flop-no-drop → rake cap →
 *   disconnect / reconnect mid-hand → action timeouts → rebuy + auto-rebuy →
 *   leave the screen (seat kept) → stand up (cash out)
 *
 * Invariants asserted throughout:
 *   • chip conservation — Σ wallets + Σ stacks + pot + (rake − commissions)
 *     never changes. (Rake leaves the players; the part of it paid to agents
 *     comes back as wallet chips, so the house holds `rake − commissions`.)
 *   • every wallet equals its starting balance + Σ of its ledger rows.
 */
import type { User } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_BUST_GRACE_MS } from '../../src/controllers/TableController';
import { prisma } from '../../src/lib/prisma';
import type {
  ActionPromptPayload,
  ActionTimeoutPayload,
  AutoRebuyAck,
  HandResultPayload,
  RebuyAck,
  SeatAck,
  SeatUpdatePayload,
  TableErrorPayload,
  TableStateUpdatePayload,
} from '../../src/socket/events';
import {
  addMember,
  clubLedgerTotal,
  clubRakeTotal,
  clubWalletTotal,
  ledgerRows,
  makeClub,
  makeTable,
  makeUser,
  newTag,
  sleep,
  stakeRows,
  startTableSockets,
  type SocketHarness,
  type TableClient,
  waitFor,
  walletCents,
} from './helpers';

const tag = newTag('ff');
let h: SocketHarness;
let clubId: string;
let tableId: string;
const u: Record<string, User> = {};
let ca: TableClient;
let cb: TableClient;
let byUser: Map<string, TableClient>;

const WALLET = 100_000;
const BUY_IN = 6_000;
/** Every chip that exists in this club (only a and b hold any). */
const TOTAL = 2 * WALLET;
const ACTION_TIME_SEC = 5;

const prompts: ActionPromptPayload[] = [];
const results: HandResultPayload[] = [];
const timeouts: ActionTimeoutPayload[] = [];
const errors: TableErrorPayload[] = [];
/** handNumber -> when its first in-progress state reached client b. */
const dealtAt = new Map<number, number>();
/** handNumber -> when its `server:handResult` reached client b. */
const resultAt = new Map<number, number>();

beforeAll(async () => {
  h = await startTableSockets();
  for (const n of ['owner', 'agent', 'a', 'b']) u[n] = await makeUser(tag, n);
  const club = await makeClub(tag, u.owner!);
  clubId = club.id;
  // a plays under an agent (50% rake share) so commissions are part of the flow.
  const agentMemberId = await addMember(clubId, u.agent!, { role: 'AGENT', revenueShare: 50, referrerId: club.ownerMemberId });
  await addMember(clubId, u.a!, { chipsCents: WALLET, referrerId: agentMemberId });
  await addMember(clubId, u.b!, { chipsCents: WALLET });
  // NLH 1/2, 5% rake capped at 1.00 per hand, 5s to act, buy-in 40–100 chips.
  tableId = await makeTable(clubId, { fee: 5, feeCap: 1, actionTime: ACTION_TIME_SEC, buyInMin: 40, buyInMax: 100 });
  ca = await h.client(u.a!);
  cb = await h.client(u.b!);
  byUser = new Map([[u.a!.id, ca], [u.b!.id, cb]]);
  // b's socket stays connected for the whole file — it is the recorder.
  cb.on('server:actionPrompt', (p) => prompts.push(p));
  cb.on('server:actionTimeout', (p) => timeouts.push(p));
  cb.on('server:handResult', (p) => {
    results.push(p);
    resultAt.set(p.handNumber, Date.now());
  });
  cb.on('server:tableStateUpdate', (s) => {
    if (s.handInProgress && !dealtAt.has(s.handNumber)) dealtAt.set(s.handNumber, Date.now());
  });
  cb.on('server:tableError', (p) => errors.push(p));
  // In the room from the start (as a spectator) so it can resync at any time.
  expect(await join(cb, 0)).toMatchObject({ ok: true, seatIndex: null });
});

afterAll(async () => {
  await h.close();
  await prisma.$disconnect();
});

const sitDown = (c: TableClient, seatIndex: number, buyIn: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:sitDown', { tableId, seatIndex, buyIn }, resolve));
const join = (c: TableClient, buyIn?: number) =>
  new Promise<SeatAck>((resolve) => c.emit('client:joinTable', { tableId, buyIn }, resolve));
const rebuy = (c: TableClient, amountCents: number) =>
  new Promise<RebuyAck>((resolve) => c.emit('table:rebuy', { tableId, amountCents }, resolve));
const autoRebuy = (c: TableClient, enabled: boolean, targetCents?: number) =>
  new Promise<AutoRebuyAck>((resolve) => c.emit('table:autoRebuy', { tableId, enabled, targetCents }, resolve));
/** `turnSeq` of the last state read through `resync` — what `act` answers. */
let lastTurnSeq = -1;
const resync = (c: TableClient) =>
  new Promise<TableStateUpdatePayload>((resolve) => {
    c.once('server:tableStateUpdate', (s) => {
      lastTurnSeq = s.turnSeq;
      resolve(s);
    });
    c.emit('client:resync', { tableId });
  });
const seatOf = (s: TableStateUpdatePayload, userId: string) => s.seats.find((x) => x.userId === userId);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const act = (userId: string, action: 'FOLD' | 'CHECK' | 'CALL' | 'RAISE', amount?: number) =>
  byUser.get(userId)!.emit('client:playerAction', { tableId, action, amount, turnSeq: lastTurnSeq });

/** Chips at the table right now, per the server's own state. */
const onTable = (s: TableStateUpdatePayload) => sum(s.seats.map((x) => x.stack)) + s.pot;

/**
 * Σ wallets + Σ stacks + pot + (rake − commissions) === TOTAL. Polled briefly:
 * the rake row / journal are written just after the hand ends.
 */
async function expectConserved(label: string): Promise<void> {
  let last = '';
  await waitFor(async () => {
    const s = await resync(cb);
    const wallets = await clubWalletTotal(clubId);
    const rake = await clubRakeTotal(clubId);
    const commissions = await clubLedgerTotal(clubId, 'AGENT_COMMISSION');
    const total = wallets + onTable(s) + rake - commissions;
    last = `wallets ${wallets} + table ${onTable(s)} + rake ${rake} − commissions ${commissions} = ${total}`;
    return total === TOTAL;
  }, 6_000, `chip conservation after ${label}`).catch((err) => {
    throw new Error(`${(err as Error).message}: ${last}, expected ${TOTAL}`);
  });
}

/** Each wallet === its opening balance + Σ its TransactionLedger rows. */
async function expectLedgersMatchWallets(): Promise<void> {
  const opening: Record<string, number> = { owner: 0, agent: 0, a: WALLET, b: WALLET };
  for (const [name, start] of Object.entries(opening)) {
    const rows = await ledgerRows(clubId, u[name]!.id);
    expect(start + sum(rows.map((r) => Number(r.amountCents))), `ledger of ${name}`).toBe(
      await walletCents(clubId, u[name]!.id),
    );
  }
}

/** The journal mirrors the stacks whenever no hand is running. */
async function expectJournalMatchesStacks(): Promise<void> {
  await waitFor(async () => {
    const s = await resync(cb);
    if (s.handInProgress) return true; // mid-hand it holds start-of-hand stacks
    const rows = await stakeRows(tableId);
    return s.seats.filter((x) => x.userId).every((x) => rows.find((r) => r.userId === x.userId)?.stackCents === x.stack);
  }, 6_000, 'journal = stacks');
}

async function waitForHand(handNumber: number): Promise<TableStateUpdatePayload> {
  return waitFor(async () => {
    const s = await resync(cb);
    return s.handInProgress && s.handNumber === handNumber ? s : null;
  }, 15_000, `hand #${handNumber}`);
}

async function waitForResult(handNumber: number): Promise<HandResultPayload> {
  return waitFor(async () => results.find((r) => r.handNumber === handNumber) ?? null, 15_000, `result of hand #${handNumber}`);
}

/** Check / call every turn until the running hand is over. */
async function checkDown(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const s = await resync(cb);
    if (!s.handInProgress) return;
    const seat = s.currentTurn >= 0 ? s.seats[s.currentTurn] : null;
    if (seat?.userId) act(seat.userId, s.currentBet - seat.committedThisStreet > 0 ? 'CALL' : 'CHECK');
    await sleep(300);
  }
  throw new Error('hand never finished');
}

const rakeRows = () =>
  prisma.ledger.findMany({ where: { tableId }, orderBy: { timestamp: 'asc' } }).then((rows) =>
    rows.map((r) => ({ handNumber: r.handNumber, rake: Number(r.rakeGeneratedCents), userId: r.userId })),
  );

describe('full table flow — wallet, ledger and chip conservation at every step', () => {
  it('1. join as a spectator moves nothing; a buy-in debits exactly and the seat is dealt in by default', async () => {
    expect(await join(ca, 0)).toMatchObject({ ok: true, seatIndex: null, stack: null });
    expect(await walletCents(clubId, u.a!.id)).toBe(WALLET);
    expect(await ledgerRows(clubId, u.a!.id)).toEqual([]);

    const ackA = await sitDown(ca, 0, BUY_IN);
    expect(ackA).toMatchObject({ ok: true, seatIndex: 0, stack: BUY_IN, balanceCents: WALLET - BUY_IN });
    // Alone at the table: seated "in" (never sitting out by default), no hand yet.
    const alone = await resync(ca);
    expect(alone.handInProgress).toBe(false);
    expect(seatOf(alone, u.a!.id)).toMatchObject({ status: 'ACTIVE', stack: BUY_IN });
    expect(seatOf(alone, u.a!.id)!.sittingOutNextHand).toBeFalsy();
    await expectConserved('first buy-in');

    const ackB = await sitDown(cb, 1, BUY_IN);
    expect(ackB).toMatchObject({ ok: true, seatIndex: 1, stack: BUY_IN, balanceCents: WALLET - BUY_IN });
    const s = await resync(ca);
    expect(s.handInProgress).toBe(true);
    expect(s.handNumber).toBe(1);
    for (const name of ['a', 'b']) {
      expect(seatOf(s, u[name]!.id)!.status).toBe('ACTIVE');
      expect(seatOf(s, u[name]!.id)!.sittingOutNextHand).toBeFalsy();
      expect(await walletCents(clubId, u[name]!.id)).toBe(WALLET - BUY_IN);
      expect((await ledgerRows(clubId, u[name]!.id)).map((r) => [r.type, Number(r.amountCents)])).toEqual([
        ['BUY_IN', -BUY_IN],
      ]);
    }
    // Own hole cards only.
    expect(seatOf(s, u.a!.id)!.holeCards).toHaveLength(2);
    expect(seatOf(s, u.b!.id)!.holeCards).toHaveLength(0);
    expect(onTable(s)).toBe(2 * BUY_IN);
    await expectConserved('both buy-ins');
    await expectLedgersMatchWallets();
  });

  it('2. a hand played to showdown: raked 5% after a flop, hands revealed, state held ≥ 3.5s before the next deal', async () => {
    await checkDown();
    const result = await waitForResult(1);
    // Limped pot: 2.00 + 2.00 = 4.00 → 5% = 20 cents (under the 1.00 cap).
    expect(result.result?.uncontested).toBe(false);
    expect(result.showdown).not.toBeNull();
    expect(result.totalPot).toBe(400);
    expect(sum(result.state.seats.map((x) => x.stack))).toBe(2 * BUY_IN - 20);
    // Contested showdown: both hands are face up in what each client received.
    for (const seat of result.state.seats.filter((x) => x.userId)) expect(seat.holeCards).toHaveLength(2);

    await waitFor(async () => (await rakeRows()).length === 1, 5_000, 'rake row');
    expect((await rakeRows())[0]).toMatchObject({ handNumber: 1, rake: 20 });
    // The agent's cut exists only if their player (a) won the pot; never more than the rake.
    const commissions = await clubLedgerTotal(clubId, 'AGENT_COMMISSION');
    const winnerIds = result.winners.map((w) => w.userId);
    if (winnerIds[0] === u.a!.id) expect(commissions).toBeGreaterThan(0);
    else expect(commissions).toBe(0);
    expect(commissions).toBeLessThanOrEqual(20);
    expect(await walletCents(clubId, u.agent!.id)).toBe(commissions);

    // The showdown stays on screen: still the settled hand 3.5s after the result…
    const mid = await resync(ca);
    expect(mid.handInProgress).toBe(false);
    expect(mid.phase).toBe('SHOWDOWN');
    expect(seatOf(mid, u.b!.id)!.holeCards).toHaveLength(2); // a still sees b's shown hand
    await waitForHand(2);
    // …and the next hand is dealt no sooner than that.
    expect(dealtAt.get(2)! - resultAt.get(1)!).toBeGreaterThanOrEqual(3_500);

    await expectConserved('showdown hand');
    await expectLedgersMatchWallets();
    await expectJournalMatchesStacks();
  }, 40_000);

  it('3. no flop, no drop: a pot won before the flop is never raked', async () => {
    const s = await waitForHand(2);
    const before = sum(s.seats.map((x) => x.stack)) + s.pot;
    act(s.seats[s.currentTurn]!.userId!, 'FOLD');
    const result = await waitForResult(2);
    expect(result.result?.uncontested).toBe(true);
    expect(sum(result.state.seats.map((x) => x.stack))).toBe(before);
    await sleep(500);
    expect((await rakeRows()).map((r) => r.handNumber)).toEqual([1]);
    await expectConserved('preflop fold');
    await expectJournalMatchesStacks();
  }, 30_000);

  it('4. rake cap: a big pot pays the 1.00 cap, not 5%', async () => {
    const s = await waitForHand(3);
    const before = sum(s.seats.map((x) => x.stack)) + s.pot;
    act(s.seats[s.currentTurn]!.userId!, 'RAISE', 2_000);
    await sleep(350);
    await checkDown();
    const result = await waitForResult(3);
    expect(result.totalPot).toBe(4_000); // 5% would be 2.00
    expect(sum(result.state.seats.map((x) => x.stack))).toBe(before - 100);
    await waitFor(async () => (await rakeRows()).length === 2, 5_000, 'rake row');
    expect((await rakeRows())[1]).toMatchObject({ handNumber: 3, rake: 100 });
    expect(await clubLedgerTotal(clubId, 'AGENT_COMMISSION')).toBeLessThanOrEqual(await clubRakeTotal(clubId));
    await expectConserved('capped rake hand');
    await expectLedgersMatchWallets();
  }, 40_000);

  it('5. disconnect + reconnect mid-hand: same seat, same cards, same turn, same clock', async () => {
    const s = await waitForHand(4);
    const actorId = s.seats[s.currentTurn]!.userId!;
    // a is the one who drops; make sure it is a's turn (heads-up: act once if not).
    if (actorId !== u.a!.id) {
      act(actorId, 'CALL');
      await waitFor(async () => (await resync(cb)).seats[(await resync(cb)).currentTurn]?.userId === u.a!.id, 3_000, "a's turn");
    }
    const before = await resync(ca);
    const mine = seatOf(before, u.a!.id)!;
    expect(before.seats[before.currentTurn]!.userId).toBe(u.a!.id);
    expect(mine.holeCards).toHaveLength(2);
    const prompt = await waitFor(async () => {
      const last = prompts[prompts.length - 1];
      return last && last.userId === u.a!.id && last.deadline > Date.now() ? last : null;
    }, 2_000, "a's action prompt");
    expect(prompt).toMatchObject({ seatIndex: mine.index, userId: u.a!.id, totalMs: ACTION_TIME_SEC * 1000 });
    expect(prompt.deadline - Date.now()).toBeGreaterThan(0);
    expect(prompt.deadline - Date.now()).toBeLessThanOrEqual(ACTION_TIME_SEC * 1000);

    const seatUpdates: SeatUpdatePayload[] = [];
    cb.on('server:seatUpdate', (p) => seatUpdates.push(p));
    ca.disconnect();
    await waitFor(async () => seatOf(await resync(cb), u.a!.id)?.disconnected === true, 3_000, 'disconnected flag');
    // Nothing moved: seat, stack, wallet.
    expect(seatOf(await resync(cb), u.a!.id)).toMatchObject({ index: mine.index, stack: mine.stack, status: 'ACTIVE' });
    expect(await walletCents(clubId, u.a!.id)).toBe(WALLET - BUY_IN);
    await expectConserved('disconnect');

    // Back on a brand-new socket (app killed and reopened).
    ca = await h.client(u.a!);
    byUser.set(u.a!.id, ca);
    const rePrompts: ActionPromptPayload[] = [];
    ca.on('server:actionPrompt', (p) => rePrompts.push(p));
    const ack = await join(ca);
    expect(ack).toMatchObject({ ok: true, seatIndex: mine.index, stack: mine.stack });
    const after = await resync(ca);
    expect(after.handNumber).toBe(before.handNumber);
    expect(after.currentTurn).toBe(before.currentTurn);
    expect(seatOf(after, u.a!.id)!.holeCards).toEqual(mine.holeCards);
    expect(seatOf(after, u.a!.id)!.disconnected).toBeFalsy();
    expect(seatUpdates.map((p) => p.reason)).toEqual(['DISCONNECTED', 'RECONNECTED']);
    cb.off('server:seatUpdate');
    // The running clock is re-sent to the returning socket — original deadline, not a fresh one.
    await waitFor(async () => rePrompts.length > 0, 2_000, 're-sent action prompt');
    for (const p of rePrompts) {
      expect(p).toEqual({ ...prompt, toCall: p.toCall });
      expect(p.deadline).toBe(prompt.deadline);
    }
    // And the turn is really theirs: the action is accepted from the new socket.
    const owed = after.currentBet - seatOf(after, u.a!.id)!.committedThisStreet;
    act(u.a!.id, owed > 0 ? 'CALL' : 'CHECK');
    await waitFor(async () => {
      const n = await resync(cb);
      return n.currentTurn !== before.currentTurn || n.phase !== before.phase || !n.handInProgress;
    }, 3_000, 'action from the new socket');
    await checkDown();
    await waitForResult(4);
    await expectConserved('reconnect hand');
    await expectLedgersMatchWallets();
  }, 40_000);

  it('6. action clock: facing a bet → auto-fold; nothing to call → auto-check', async () => {
    // Hand 5: the small blind owes 1.00 and never acts.
    const s = await waitForHand(5);
    const sbId = s.seats[s.currentTurn]!.userId!;
    const sbPrompt = await waitFor(
      async () => prompts.find((p) => p.userId === sbId && p.deadline > Date.now() && p.toCall === 100) ?? null,
      3_000,
      'prompt',
    );
    const seen = timeouts.length;
    await waitFor(async () => timeouts.length > seen, ACTION_TIME_SEC * 1000 + 3_000, 'auto-fold');
    expect(timeouts[seen]).toMatchObject({ tableId, userId: sbId, autoAction: 'FOLD' });
    // Fired at the advertised deadline (not early, not much later).
    expect(Date.now()).toBeGreaterThanOrEqual(sbPrompt.deadline - 50);
    expect(Date.now() - sbPrompt.deadline).toBeLessThan(1_500);
    expect((await waitForResult(5)).result?.uncontested).toBe(true);
    await expectConserved('auto-fold');

    // Hand 6: the small blind completes; the big blind owes nothing and never acts.
    const s6 = await waitForHand(6);
    const sb6 = s6.seats[s6.currentTurn]!.userId!;
    act(sb6, 'CALL');
    const seen6 = timeouts.length;
    await waitFor(async () => timeouts.length > seen6, ACTION_TIME_SEC * 1000 + 3_000, 'auto-check');
    expect(timeouts[seen6]!.autoAction).toBe('CHECK');
    expect(timeouts[seen6]!.userId).not.toBe(sb6);
    // The hand moved on to the flop instead of stalling.
    expect((await resync(cb)).phase).toBe('FLOP');
    await checkDown();
    await waitForResult(6);
    await expectConserved('auto-check hand');
    await expectLedgersMatchWallets();
  }, 60_000);

  it('7. rebuy (queued mid-hand, applied at hand end) and auto-rebuy after a bust', async () => {
    const s = await waitForHand(7);
    const walletA = await walletCents(clubId, u.a!.id);
    // Asked while dealt in → queued, nothing moves yet.
    expect(await rebuy(ca, 500)).toEqual({ ok: true, queued: true });
    expect(await walletCents(clubId, u.a!.id)).toBe(walletA);
    await expectConserved('queued rebuy');
    act(s.seats[s.currentTurn]!.userId!, 'FOLD');
    const r7 = await waitForResult(7);
    const stackA7 = seatOf(r7.state, u.a!.id)!.stack;
    await waitFor(async () => (await walletCents(clubId, u.a!.id)) === walletA - 500, 5_000, 'queued rebuy applied');
    expect(seatOf(await resync(ca), u.a!.id)!.stack).toBe(stackA7 + 500);
    expect((await ledgerRows(clubId, u.a!.id)).filter((r) => r.type === 'REBUY').map((r) => Number(r.amountCents))).toEqual([-500]);
    await expectConserved('queued rebuy applied');
    await expectJournalMatchesStacks();

    // Both turn auto-rebuy on (top up to 50.00), then get it all in until someone busts.
    expect(await autoRebuy(ca, true, 5_000)).toEqual({ ok: true });
    expect(await autoRebuy(cb, true, 5_000)).toEqual({ ok: true });
    // Private to each seat.
    expect(seatOf(await resync(ca), u.a!.id)!.autoRebuy).toBe(true);
    expect(seatOf(await resync(ca), u.b!.id)!.autoRebuy).toBeUndefined();

    // All-in every hand until a loser falls below the table minimum (or busts):
    // that seat is topped back up to the target before the next deal.
    const autoRows = async (name: string) =>
      (await ledgerRows(clubId, u[name]!.id)).filter((r) => r.memo === `table_auto_rebuy:${tableId}`);
    let topped: { name: string; stackAfterHand: number } | null = null;
    for (let handNumber = 8; handNumber < 16 && !topped; handNumber++) {
      const st = await waitForHand(handNumber);
      const first = st.seats[st.currentTurn]!;
      act(first.userId!, 'RAISE', first.committedThisStreet + first.stack);
      await sleep(350);
      const second = await resync(cb);
      if (second.handInProgress && second.currentTurn >= 0) act(second.seats[second.currentTurn]!.userId!, 'CALL');
      const res = await waitForResult(handNumber);
      await expectConserved(`all-in hand #${handNumber}`);
      for (const name of ['a', 'b']) {
        const stack = seatOf(res.state, u[name]!.id)!.stack;
        if (stack < 4_000) topped = { name, stackAfterHand: stack };
      }
    }
    expect(topped, 'a stack fell below the table minimum within a few all-ins').not.toBeNull();
    const { name, stackAfterHand } = topped!;
    await waitFor(async () => seatOf(await resync(cb), u[name]!.id)?.stack === 5_000, 6_000, 'auto-rebuy');
    expect((await autoRows(name)).map((r) => [r.type, Number(r.amountCents)])).toEqual([
      ['REBUY', -(5_000 - stackAfterHand)],
    ]);
    await expectConserved('auto-rebuy');
    await expectLedgersMatchWallets();
    await expectJournalMatchesStacks();
    expect(await autoRebuy(ca, false)).toEqual({ ok: true });
    expect(await autoRebuy(cb, false)).toEqual({ ok: true });
  }, 120_000);

  it('8. leaving the screen or dropping keeps the seat; only an explicit stand-up cashes out', async () => {
    // Get to a quiet moment: fold the running hand (if any) and use the hold after it.
    const now = await resync(cb);
    if (now.handInProgress && now.currentTurn >= 0) act(now.seats[now.currentTurn]!.userId!, 'FOLD');
    await waitFor(async () => !(await resync(cb)).handInProgress, 10_000, 'between hands');
    await expectJournalMatchesStacks();
    const walletA = await walletCents(clubId, u.a!.id);
    const walletB = await walletCents(clubId, u.b!.id);
    const stackA = seatOf(await resync(cb), u.a!.id)!.stack;

    // a leaves the table screen: seat + stack kept (sitting out), wallet untouched.
    ca.emit('client:leaveTable', { tableId });
    await waitFor(async () => seatOf(await resync(cb), u.a!.id)?.sittingOutNextHand === true, 3_000, 'a sitting out');
    expect(seatOf(await resync(cb), u.a!.id)).toMatchObject({ stack: stackA });
    expect(await walletCents(clubId, u.a!.id)).toBe(walletA);
    // a's whole socket closes too — still seated, still not cashed out.
    ca.disconnect();
    await sleep(400);
    expect(seatOf(await resync(cb), u.a!.id)).toMatchObject({ stack: stackA });
    expect(await walletCents(clubId, u.a!.id)).toBe(walletA);
    expect((await ledgerRows(clubId, u.a!.id)).filter((r) => r.type === 'CASH_OUT')).toEqual([]);
    // With a sitting out no hand is dealt to them (b just waits).
    await sleep(5_500);
    const waiting = await resync(cb);
    expect(waiting.handInProgress).toBe(false);
    expect(seatOf(waiting, u.a!.id)!.stack).toBe(stackA);
    await expectConserved('a away');

    // a comes back and stands up explicitly → exact stack to the wallet, one CASH_OUT row.
    ca = await h.client(u.a!);
    byUser.set(u.a!.id, ca);
    // (Rejoining sits a back in, so a hand is dealt at once — the ack's stack may already be minus a blind.)
    const back = await join(ca);
    expect(back).toMatchObject({ ok: true, seatIndex: 0 });
    expect(back.ok && back.stack! + 200).toBeGreaterThanOrEqual(stackA);
    // Coming back sits them in again, so a hand starts; a folds/forfeits by standing up between hands instead:
    const s = await resync(cb);
    if (s.handInProgress && s.currentTurn >= 0) act(s.seats[s.currentTurn]!.userId!, 'FOLD');
    await waitFor(async () => !(await resync(cb)).handInProgress, 10_000, 'between hands');
    const endA = seatOf(await resync(cb), u.a!.id)!.stack;
    const endB = seatOf(await resync(cb), u.b!.id)!.stack;
    ca.emit('client:standUp', { tableId });
    await waitFor(async () => (await walletCents(clubId, u.a!.id)) === walletA + endA, 5_000, 'a cashed out');
    expect((await ledgerRows(clubId, u.a!.id)).filter((r) => r.type === 'CASH_OUT').map((r) => [Number(r.amountCents), r.memo])).toEqual([
      [endA, `table_cash_out:${tableId}`],
    ]);
    await expectConserved('a stood up');
    cb.emit('client:standUp', { tableId });
    await waitFor(async () => (await walletCents(clubId, u.b!.id)) === walletB + endB, 5_000, 'b cashed out');

    // Table empty: every chip is in a wallet or was taken as rake.
    const final = await resync(cb);
    expect(final.seats.every((x) => x.userId === null)).toBe(true);
    expect(await stakeRows(tableId)).toEqual([]);
    const rake = await clubRakeTotal(clubId);
    const commissions = await clubLedgerTotal(clubId, 'AGENT_COMMISSION');
    expect(rake).toBeGreaterThanOrEqual(120);
    expect((await clubWalletTotal(clubId)) + rake - commissions).toBe(TOTAL);
    expect(await walletCents(clubId, u.agent!.id)).toBe(commissions);
    await expectLedgersMatchWallets();
    // Nothing unexpected was refused along the way.
    expect(errors.filter((e) => e.code && e.code !== 'BAD_REQUEST')).toEqual([]);
  }, 60_000);
});

describe('constants the brief pins down', () => {
  it('a busted player keeps the seat for 30s by default', () => {
    expect(DEFAULT_BUST_GRACE_MS).toBe(30_000);
  });
});
