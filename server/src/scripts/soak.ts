/**
 * Multi-client soak test.
 *
 *   npm --prefix server run soak -- [--bots 6] [--hands 300] [--url http://host:4000] [--pace 0.02] [--seed-wallet 100000]
 *
 * Boots the real server in this process (HTTP + Socket.io + JWT handshake,
 * exactly `index.ts`) against the **test** database, seeds a club with one NLH
 * table and one PLO table, and lets N bot socket clients play H hands with
 * random legal actions, random disconnect/reconnects, rebuys, stand-ups and
 * the odd deliberate timeout. With `--url` it connects to an already running
 * server instead (which must use the same database and JWT secret).
 *
 * It fails (exit code 1) on:
 *   • a stuck hand (watchdog: no progress on a table for 25s);
 *   • a desync: clients of one table disagreeing on a hand's number / pot /
 *     board / stacks, a client's own hole cards changing within a hand, a
 *     board that is not an extension of the previous one, a hand number going
 *     backwards, or a client's view differing from the server's hand record;
 *   • chips not conserved against the ledgers at the end;
 * and reports heap usage at start and end.
 *
 * Database: `TEST_DATABASE_URL`, else `DATABASE_URL` with the database name
 * replaced by `shark_poker_test`. Refuses any database whose name doesn't
 * contain "test". Never touches the dev database.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import dotenv from 'dotenv';
import type { User } from '@prisma/client';
import { io as connect, type Socket } from 'socket.io-client';

import type {
  ClientToServerEvents,
  HandResultPayload,
  RebuyAck,
  SeatAck,
  ServerToClientEvents,
  TableStateUpdatePayload,
} from '../socket/events';

/* ------------------------------------------------------------------ args -- */

function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}
const BOTS = Math.max(4, Number(arg('bots', process.env.SOAK_BOTS ?? '6')));
const HANDS = Math.max(1, Number(arg('hands', process.env.SOAK_HANDS ?? '300')));
const URL_ARG = arg('url', process.env.SOAK_URL ?? null);
const PACE = arg('pace', process.env.TABLE_PACING_SCALE ?? '0.02')!;
const SEED_WALLET = Number(arg('seed-wallet', '10000000')); // cents per bot
const WATCHDOG_MS = 25_000;

/* -------------------------------------------------------------- database -- */

const SERVER_DIR = path.resolve(__dirname, '..', '..');
dotenv.config({ path: path.join(SERVER_DIR, '.env') });

function resolveSoakDatabaseUrl(): string {
  const explicit = process.env.TEST_DATABASE_URL?.trim();
  let url = explicit;
  if (!url) {
    const dev = process.env.DATABASE_URL?.trim();
    if (!dev) throw new Error('soak needs TEST_DATABASE_URL, or DATABASE_URL to derive shark_poker_test from');
    const u = new URL(dev);
    u.pathname = '/shark_poker_test';
    url = u.toString();
  }
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!/test/i.test(name)) throw new Error(`refusing to soak database "${name}" — its name must contain "test"`);
  return url;
}

const DB_URL = resolveSoakDatabaseUrl();
// Must be set before anything imports `lib/config` / `lib/prisma`.
process.env.DATABASE_URL = DB_URL;
process.env.NODE_ENV = process.env.NODE_ENV === 'production' ? 'test' : (process.env.NODE_ENV ?? 'test');
process.env.TABLE_PACING_SCALE = PACE;
process.env.BUST_GRACE_MS = process.env.BUST_GRACE_MS ?? '1500';
process.env.DISCONNECT_GRACE_MS = process.env.DISCONNECT_GRACE_MS ?? '1500';

type BotSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/* ----------------------------------------------------------------- state -- */

const failures: string[] = [];
function fail(msg: string): void {
  if (failures.length < 50) failures.push(msg);
  console.error(`[soak] FAIL: ${msg}`);
}

const rnd = (n: number): number => Math.floor(Math.random() * n);
const chance = (p: number): boolean => Math.random() < p;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const cardKey = (c: unknown): string => JSON.stringify(c);

interface TableCtx {
  id: string;
  name: string;
  buyInMin: number;
  buyInMax: number;
  bots: Bot[];
  /** Completed hands seen (max over clients). */
  hands: number;
  lastProgressAt: number;
  lastProgressSig: string;
  /** handNumber -> signature -> bots that reported it. */
  resultSigs: Map<number, Map<string, string[]>>;
  /** handNumber -> { totalPot, board } as the clients saw it (for the DB comparison). */
  seen: Map<number, { totalPot: number; board: string }>;
  stopping: boolean;
}

const stats = {
  actions: 0,
  rejectedActions: 0,
  disconnects: 0,
  reconnects: 0,
  deliberateTimeouts: 0,
  rebuys: 0,
  rebuyRefused: 0,
  standUps: 0,
  sitDowns: 0,
  sitDownRefused: 0,
  statesChecked: 0,
  /** Sockets the transport dropped on its own (e.g. the machine slept) — re-established. */
  unexpectedDisconnects: 0,
  /** Times this process was frozen for > 5s (laptop sleep) — the watchdog is reset. */
  processSuspensions: 0,
};

class Bot {
  socket!: BotSocket;
  state: TableStateUpdatePayload | null = null;
  seatIndex = -1;
  private handNumber = 0;
  private holeKey = '';
  private boardKeys: string[] = [];
  private actedKey = '';
  private fallback = 0;
  private offline = false;
  private busy = false;
  /** Set at the very end so the final disconnect isn't treated as a drop. */
  closed = false;

  constructor(
    readonly user: User,
    readonly token: string,
    readonly url: string,
    readonly table: TableCtx,
    readonly preferredSeat: number,
  ) {}

  async connect(): Promise<void> {
    this.socket = connect(this.url, { auth: { token: this.token }, transports: ['websocket'], forceNew: true, reconnection: false });
    await new Promise<void>((resolve, reject) => {
      this.socket.once('connect', () => resolve());
      this.socket.once('connect_error', reject);
    });
    this.socket.on('server:tableStateUpdate', (s) => this.onState(s));
    this.socket.on('server:handResult', (r) => this.onResult(r));
    this.socket.on('server:tableError', (e) => this.onError(e.code, e.message));
    const socket = this.socket;
    socket.on('disconnect', () => {
      // Not one of our deliberate drops: the transport died. Come back.
      if (this.offline || this.socket !== socket || this.closed) return;
      stats.unexpectedDisconnects += 1;
      void this.dropAndReturn(200);
    });
    this.offline = false;
  }

  private mySeat(s: TableStateUpdatePayload) {
    return s.seats.find((x) => x.userId === this.user.id) ?? null;
  }

  async sit(): Promise<void> {
    const t = this.table;
    const buyIn = t.buyInMin + rnd(Math.floor((t.buyInMax - t.buyInMin) / 100) + 1) * 100;
    for (let k = 0; k < t.bots.length + 2; k++) {
      const seatIndex = (this.preferredSeat + k) % 6;
      const ack = await new Promise<SeatAck>((resolve) =>
        this.socket.emit('client:sitDown', { tableId: t.id, seatIndex, buyIn }, resolve),
      );
      if (ack.ok) {
        stats.sitDowns += 1;
        this.seatIndex = ack.seatIndex ?? -1;
        return;
      }
      if (ack.error.code === 'ALREADY_SEATED') return;
      stats.sitDownRefused += 1;
      if (ack.error.code !== 'SEAT_TAKEN') {
        await sleep(200);
      }
    }
  }

  private onState(s: TableStateUpdatePayload): void {
    if (s.tableId !== this.table.id) return;
    stats.statesChecked += 1;
    const who = `${this.table.name}/${this.user.nickname}`;
    // --- per-client consistency ---
    if (s.moneyUnit !== 'CENTS') fail(`${who}: moneyUnit ${String(s.moneyUnit)}`);
    if (s.handNumber < this.handNumber) fail(`${who}: hand number went backwards ${this.handNumber} → ${s.handNumber}`);
    if (s.handNumber !== this.handNumber) {
      this.handNumber = s.handNumber;
      this.holeKey = '';
      this.boardKeys = [];
      this.actedKey = '';
      this.fallback = 0;
    }
    const potSum = s.pots.reduce((n, p) => n + p.amount, 0);
    if (potSum !== s.totalPot) fail(`${who}: Σ pots ${potSum} ≠ totalPot ${s.totalPot} (hand ${s.handNumber})`);
    for (const seat of s.seats) {
      if (!Number.isSafeInteger(seat.stack) || seat.stack < 0) fail(`${who}: bad stack ${seat.stack} at seat ${seat.index}`);
      if (seat.userId && seat.userId !== this.user.id && seat.holeCards.length > 0 && s.handInProgress && !s.awaitingAdvance) {
        fail(`${who}: sees seat ${seat.index}'s hole cards mid-hand`);
      }
    }
    const board = s.communityCards.map(cardKey);
    if (s.handInProgress) {
      for (let i = 0; i < this.boardKeys.length; i++) {
        if (board[i] !== this.boardKeys[i]) {
          fail(`${who}: board changed within hand ${s.handNumber}`);
          break;
        }
      }
      this.boardKeys = board;
    }
    const mine = this.mySeat(s);
    if (mine && s.handInProgress && mine.holeCards.length > 0) {
      const key = mine.holeCards.map(cardKey).join(',');
      if (this.holeKey && this.holeKey !== key) fail(`${who}: own hole cards changed within hand ${s.handNumber}`);
      this.holeKey = key;
    }
    this.state = s;
    if (mine) this.seatIndex = mine.index;

    // --- table progress (watchdog) ---
    const sig = `${s.handNumber}|${s.phase}|${s.currentTurn}|${s.pot}|${s.handInProgress}|${s.awaitingAdvance}`;
    if (sig !== this.table.lastProgressSig) {
      this.table.lastProgressSig = sig;
      this.table.lastProgressAt = Date.now();
    }

    this.maybeAct(s);
  }

  private maybeAct(s: TableStateUpdatePayload): void {
    if (this.offline || this.table.stopping === true && !s.handInProgress) return;
    if (!s.handInProgress || s.awaitingAdvance || s.currentTurn < 0) return;
    const seat = s.seats[s.currentTurn];
    if (!seat || seat.userId !== this.user.id) return;
    const key = `${s.handNumber}|${s.phase}|${s.currentBet}|${seat.committedThisStreet}|${s.pot}`;
    if (key === this.actedKey) return;
    this.actedKey = key;

    // Rarely: say nothing and let the server's action clock play the turn…
    if (!this.table.stopping && chance(0.002)) {
      stats.deliberateTimeouts += 1;
      return;
    }
    // …or drop the connection on our own turn and come back a little later.
    if (!this.table.stopping && chance(0.004)) {
      void this.dropAndReturn(300 + rnd(2500));
      return;
    }

    const toCall = Math.max(0, s.currentBet - seat.committedThisStreet);
    const allInTo = seat.committedThisStreet + seat.stack;
    const state = s as TableStateUpdatePayload & { canRaise?: boolean; minRaiseTo?: number | null };
    const minTo = state.minRaiseTo ?? s.currentBet + s.minRaiseStep;
    const maxTo = Math.min(allInTo, s.maxRaiseTo ?? Number.MAX_SAFE_INTEGER);
    const canRaise = state.canRaise !== false && allInTo > s.currentBet && maxTo > s.currentBet;

    let action: 'FOLD' | 'CHECK' | 'CALL' | 'RAISE';
    let amount: number | undefined;
    const roll = Math.random();
    if (this.fallback >= 2) action = toCall > 0 ? 'FOLD' : 'CHECK';
    else if (this.fallback === 1) action = toCall > 0 ? 'CALL' : 'CHECK';
    else if (toCall === 0) action = canRaise && roll < 0.3 ? 'RAISE' : 'CHECK';
    else if (roll < 0.18) action = 'FOLD';
    else if (roll < 0.78 || !canRaise) action = 'CALL';
    else action = 'RAISE';

    if (action === 'RAISE') {
      if (maxTo <= minTo) amount = maxTo; // short all-in / exactly the cap
      else if (chance(0.12)) amount = maxTo; // shove (or pot, in PLO)
      else amount = minTo + rnd(Math.min(maxTo - minTo, 4 * s.bigBlind) + 1);
    }
    stats.actions += 1;
    const turnSeq = s.turnSeq; // the decision this move answers (audit E2)
    setTimeout(() => {
      if (!this.offline) this.socket.emit('client:playerAction', { tableId: this.table.id, action, amount, turnSeq });
    }, rnd(15));
  }

  private onError(code: string | undefined, message: string): void {
    // A refused action: retry the turn with a safer action (call/check, then fold).
    // 'slow down' / a move that answered an already-finished turn: just look again.
    if (/slow down/.test(message) || code === 'STALE_ACTION') {
      this.actedKey = '';
      setTimeout(() => this.state && this.maybeAct(this.state), 30);
      return;
    }
    if (code === 'TABLE_CLOSED' || code === 'NOT_SEATED' || code === 'TABLE_NOT_FOUND') return;
    stats.rejectedActions += 1;
    this.fallback += 1;
    this.actedKey = '';
    if (this.fallback > 3) {
      fail(`${this.table.name}/${this.user.nickname}: action kept being refused: ${code ?? ''} ${message}`);
      return;
    }
    setTimeout(() => this.state && this.maybeAct(this.state), 20);
  }

  private onResult(r: HandResultPayload): void {
    const t = this.table;
    if (r.tableId !== t.id) return;
    t.hands = Math.max(t.hands, countHands(t, r.handNumber));
    // Every client of the table must have seen the same hand end the same way.
    const board = r.state.communityCards.map(cardKey).join(',');
    const sig = JSON.stringify({
      totalPot: r.totalPot,
      pots: r.pots.map((p) => p.amount),
      board,
      stacks: r.state.seats.map((x) => [x.userId, x.stack]),
      winners: r.winners.map((w) => [w.seatIndex, w.amount]),
    });
    let sigs = t.resultSigs.get(r.handNumber);
    if (!sigs) t.resultSigs.set(r.handNumber, (sigs = new Map()));
    sigs.set(sig, [...(sigs.get(sig) ?? []), this.user.nickname]);
    t.seen.set(r.handNumber, { totalPot: r.totalPot, board });
    if (t.resultSigs.size > 50) {
      // Verdict on older hands, then forget them (keeps the soak's own heap flat).
      for (const [n, m] of t.resultSigs) {
        if (n > r.handNumber - 20) continue;
        if (m.size > 1) fail(`${t.name}: clients disagree on hand #${n}: ${[...m.values()].map((v) => v.join('+')).join(' vs ')}`);
        t.resultSigs.delete(n);
      }
    }
    if (!t.stopping) void this.betweenHands(r);
  }

  /** Random life events between hands. */
  private async betweenHands(r: HandResultPayload): Promise<void> {
    if (this.busy || this.offline) return;
    this.busy = true;
    try {
      const t = this.table;
      const mine = r.state.seats.find((x) => x.userId === this.user.id);
      if (!mine) {
        await this.sit(); // lost the seat (bust grace ran out / stood up) → back in
      } else if (mine.stack < t.buyInMin && chance(0.8)) {
        const amountCents = Math.min(t.buyInMax - mine.stack, t.buyInMin + rnd(20) * 100);
        const ack = await new Promise<RebuyAck>((resolve) =>
          this.socket.emit('table:rebuy', { tableId: t.id, amountCents }, resolve),
        );
        if (ack.ok) stats.rebuys += 1;
        else stats.rebuyRefused += 1;
      } else if (chance(0.03)) {
        stats.standUps += 1;
        this.socket.emit('client:standUp', { tableId: t.id });
        await sleep(40 + rnd(200));
        if (!t.stopping) await this.sit();
      } else if (chance(0.04)) {
        await this.dropAndReturn(50 + rnd(2500));
      } else if (chance(0.02)) {
        this.socket.emit('client:leaveTable', { tableId: t.id });
        await sleep(30 + rnd(300));
        await this.rejoin();
      }
    } catch (err) {
      fail(`${this.table.name}/${this.user.nickname}: between-hands step threw: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async rejoin(): Promise<void> {
    const ack = await new Promise<SeatAck>((resolve) =>
      this.socket.emit('client:joinTable', { tableId: this.table.id, buyIn: 0 }, resolve),
    );
    if (ack.ok && ack.seatIndex === null && !this.table.stopping) await this.sit();
  }

  async dropAndReturn(ms: number): Promise<void> {
    if (this.offline) return;
    this.offline = true;
    stats.disconnects += 1;
    this.socket.disconnect();
    await sleep(ms);
    try {
      await this.connect();
      stats.reconnects += 1;
      await this.rejoin();
      this.actedKey = '';
    } catch (err) {
      fail(`${this.user.nickname}: reconnect failed: ${(err as Error).message}`);
    }
  }

  /**
   * Periodic self-heal so a table can't idle just because of the bots' own
   * random choices: re-sit after losing the seat, rebuy a 0 stack, sit back in.
   */
  async housekeep(): Promise<void> {
    if (this.offline || this.busy || this.table.stopping) return;
    this.busy = true;
    try {
      const t = this.table;
      this.socket.emit('client:resync', { tableId: t.id });
      await sleep(120);
      const s = this.state;
      if (!s || this.offline) return;
      const mine = this.mySeat(s);
      if (!mine) {
        await this.rejoin();
      } else if (mine.stack === 0 && !s.handInProgress) {
        const ack = await new Promise<RebuyAck>((resolve) =>
          this.socket.emit('table:rebuy', { tableId: t.id, amountCents: t.buyInMin }, resolve),
        );
        if (ack.ok) stats.rebuys += 1;
        else stats.rebuyRefused += 1;
      } else if (mine.sittingOutNextHand && mine.stack > 0) {
        this.socket.emit('client:sitIn', { tableId: t.id });
      }
    } catch (err) {
      fail(`${this.table.name}/${this.user.nickname}: housekeeping threw: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  async ensureOnline(): Promise<void> {
    for (let i = 0; i < 100 && (this.offline || this.busy); i++) await sleep(100);
  }
}

/** Hands a table has completed, counted from the first hand number we saw. */
const firstHand = new Map<string, number>();
function countHands(t: TableCtx, handNumber: number): number {
  if (!firstHand.has(t.id)) firstHand.set(t.id, handNumber);
  return handNumber - firstHand.get(t.id)! + 1;
}

/* ------------------------------------------------------------------ main -- */

async function main(): Promise<void> {
  console.log(
    `[soak] ${BOTS} bots, ${HANDS} hands, pacing ×${PACE}, db "${new URL(DB_URL).pathname.slice(1)}"` +
      (URL_ARG ? `, server ${URL_ARG}` : ', server in-process'),
  );
  execFileSync(path.join(SERVER_DIR, 'node_modules', '.bin', 'prisma'), ['migrate', 'deploy'], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: DB_URL },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  // Loaded only now, so they see the test DATABASE_URL.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { prisma } = require('../lib/prisma') as typeof import('../lib/prisma');
  const { tableMoneyFromWholeChips } = require('../services/TableService') as typeof import('../services/TableService');
  const { config } = require('../lib/config') as typeof import('../lib/config');
  const jwt = require('jsonwebtoken') as typeof import('jsonwebtoken');
  const { generateClubDisplayId } = require('../services/ClubService') as typeof import('../services/ClubService');

  // Quiet the per-hand server logs; keep errors.
  const realLog = console.log;
  const quiet = process.env.SOAK_VERBOSE !== '1';
  if (quiet) console.log = (...a: unknown[]) => (typeof a[0] === 'string' && a[0].startsWith('[soak]') ? realLog(...a) : undefined);

  let stop: (() => Promise<void>) | null = null;
  let url = URL_ARG;
  if (!url) {
    const { startServer } = require('../index') as typeof import('../index');
    const started = await startServer({ port: 0, host: '127.0.0.1' });
    stop = started.stop;
    url = `http://127.0.0.1:${started.port}`;
  }

  // --- seed: one club, an agent tree, two tables, N funded bots ---
  const tag = `soak${Date.now().toString(36)}`;
  const mkUser = (name: string) =>
    prisma.user.create({
      data: { email: `${tag}-${name}@example.test`, phoneNumber: `${tag}-${name}`, nickname: `${name}`, passwordHash: 'x' },
    });
  const owner = await mkUser('owner');
  const club = await prisma.club.create({
    data: {
      name: `${tag}-club`,
      displayId: await generateClubDisplayId(),
      ownerId: owner.id,
      level: 1,
      members: { create: { userId: owner.id, role: 'OWNER' } },
    },
    include: { members: true },
  });
  const agent = await mkUser('agent');
  const agentMember = await prisma.clubMember.create({
    data: { clubId: club.id, userId: agent.id, role: 'AGENT', revenueShare: 40, referrerId: club.members[0]!.id },
  });
  const mkTable = (gameType: 'NLH' | 'PLO4', maxPlayers: number) =>
    prisma.table.create({
      data: { clubId: club.id, gameType, ...tableMoneyFromWholeChips({ smallBlind: 1, bigBlind: 2, buyInMin: 40, buyInMax: 200, fee: 5, feeCap: 3 }), maxPlayers, actionTime: 5 },
    });
  const nlh = await mkTable('NLH', 6);
  const plo = await mkTable('PLO4', 6);
  const ploBots = Math.max(2, Math.floor(BOTS / 3));
  const ctx = (id: string, name: string): TableCtx => ({
    id,
    name,
    buyInMin: 4_000,
    buyInMax: 20_000,
    bots: [],
    hands: 0,
    lastProgressAt: Date.now(),
    lastProgressSig: '',
    resultSigs: new Map(),
    seen: new Map(),
    stopping: false,
  });
  const tables = [ctx(nlh.id, 'NLH'), ctx(plo.id, 'PLO')];
  const bots: Bot[] = [];
  for (let i = 0; i < BOTS; i++) {
    const user = await mkUser(`bot${i}`);
    await prisma.clubMember.create({
      data: {
        clubId: club.id,
        userId: user.id,
        chipsCents: BigInt(SEED_WALLET),
        // Half the bots play under the agent → rake commissions are exercised.
        referrerId: i % 2 === 0 ? agentMember.id : null,
      },
    });
    const token = jwt.sign({ sub: user.id, nickname: user.nickname, role: user.role }, config.jwtSecret, { expiresIn: 6 * 3600 });
    const table = i < BOTS - ploBots ? tables[0]! : tables[1]!;
    const bot = new Bot(user, token, url, table, table.bots.length);
    table.bots.push(bot);
    bots.push(bot);
  }
  const TOTAL = BOTS * SEED_WALLET;

  const heapOf = (): number => {
    (globalThis as { gc?: () => void }).gc?.();
    return process.memoryUsage().heapUsed;
  };
  const heapStart = heapOf();
  const rssStart = process.memoryUsage().rss;
  const startedAt = Date.now();

  for (const bot of bots) {
    await bot.connect();
    await bot.sit();
  }

  // --- run ---
  const totalHands = (): number => tables.reduce((n, t) => n + t.hands, 0);
  let stuck = false;
  let lastReport = Date.now();
  let lastHousekeep = Date.now();
  let lastTick = Date.now();
  while (totalHands() < HANDS && !stuck && failures.length < 20) {
    await sleep(250);
    if (Date.now() - lastTick > 5_000) {
      // The whole process was frozen (machine sleep) — that is not a stuck hand.
      stats.processSuspensions += 1;
      console.log(`[soak] process was suspended for ${((Date.now() - lastTick) / 1000).toFixed(0)}s — watchdog reset`);
      for (const t of tables) t.lastProgressAt = Date.now();
    }
    lastTick = Date.now();
    for (const t of tables) {
      if (Date.now() - t.lastProgressAt > WATCHDOG_MS) {
        stuck = true;
        fail(`${t.name}: STUCK — no progress for ${WATCHDOG_MS / 1000}s (last: ${t.lastProgressSig})`);
      }
    }
    if (Date.now() - lastHousekeep > 1_500) {
      lastHousekeep = Date.now();
      for (const bot of bots) void bot.housekeep();
    }
    if (Date.now() - lastReport > 15_000) {
      lastReport = Date.now();
      console.log(`[soak] … ${totalHands()}/${HANDS} hands (${tables.map((t) => `${t.name} ${t.hands}`).join(', ')}), heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(1)} MB`);
    }
  }

  // --- wind down: finish the running hands, everybody stands up ---
  for (const t of tables) t.stopping = true;
  for (const bot of bots) await bot.ensureOnline();
  const settleDeadline = Date.now() + 40_000;
  for (;;) {
    const running = tables.some((t) => t.bots.some((b) => b.state?.handInProgress));
    if (!running || Date.now() > settleDeadline) break;
    // Refresh every view (a bot that was offline may hold a stale state).
    for (const bot of bots) bot.socket.emit('client:resync', { tableId: bot.table.id });
    await sleep(300);
  }
  for (const bot of bots) bot.socket.emit('client:standUp', { tableId: bot.table.id });
  const emptyDeadline = Date.now() + 20_000;
  for (;;) {
    for (const bot of bots) bot.socket.emit('client:resync', { tableId: bot.table.id });
    await sleep(300);
    const seatedLeft = tables.reduce((n, t) => n + (t.bots[0]!.state?.seats.filter((x) => x.userId).length ?? 0), 0);
    if (seatedLeft === 0) break;
    if (Date.now() > emptyDeadline) {
      fail(`${seatedLeft} seat(s) still occupied 20s after everyone stood up`);
      break;
    }
    for (const bot of bots) bot.socket.emit('client:standUp', { tableId: bot.table.id });
  }
  await sleep(1_500); // let the last cash-outs / rake / hand-history writes land
  const elapsedSec = (Date.now() - startedAt) / 1000;

  // --- verdicts ---
  for (const t of tables) {
    for (const [n, m] of t.resultSigs) {
      if (m.size > 1) fail(`${t.name}: clients disagree on hand #${n}: ${[...m.values()].map((v) => v.join('+')).join(' vs ')}`);
    }
  }
  // Clients vs the server's own record of each hand.
  let comparedToServer = 0;
  for (const t of tables) {
    const rows = await prisma.hand.findMany({ where: { tableId: t.id }, select: { handNumber: true, potCents: true, board: true } });
    const byNumber = new Map(rows.map((r) => [r.handNumber, r]));
    for (const [n, seen] of t.seen) {
      const row = byNumber.get(n);
      if (!row) {
        fail(`${t.name}: hand #${n} was played but is missing from the hand history`);
        continue;
      }
      comparedToServer += 1;
      if (Number(row.potCents) !== seen.totalPot) fail(`${t.name}: hand #${n} pot — clients ${seen.totalPot}, server ${row.potCents}`);
      if (row.board.length !== (seen.board ? seen.board.split('},{').length : 0)) {
        fail(`${t.name}: hand #${n} board length — clients vs server differ`);
      }
    }
  }

  // Chip conservation against the ledgers.
  const sumBig = (v: bigint | null | undefined): number => Number(v ?? 0n);
  const wallets = sumBig((await prisma.clubMember.aggregate({ where: { clubId: club.id }, _sum: { chipsCents: true } }))._sum.chipsCents);
  const rake = sumBig((await prisma.ledger.aggregate({ where: { clubId: club.id }, _sum: { rakeGeneratedCents: true } }))._sum.rakeGeneratedCents);
  const txSum = async (type: string): Promise<number> =>
    sumBig((await prisma.transactionLedger.aggregate({ where: { clubId: club.id, type: type as never }, _sum: { amountCents: true } }))._sum.amountCents);
  const commissions = await txSum('AGENT_COMMISSION');
  const buyIns = await txSum('BUY_IN');
  const rebuys = await txSum('REBUY');
  const cashOuts = await txSum('CASH_OUT');
  const staked = await prisma.tableSeatStake.aggregate({ where: { clubId: club.id }, _sum: { stackCents: true, inPotCents: true }, _count: true });
  const stillStaked = sumBig(staked._sum.stackCents) + sumBig(staked._sum.inPotCents);

  if (wallets + stillStaked + rake - commissions !== TOTAL) {
    fail(`chips NOT conserved: wallets ${wallets} + at tables ${stillStaked} + rake ${rake} − commissions ${commissions} = ${wallets + stillStaked + rake - commissions}, expected ${TOTAL}`);
  }
  if (stillStaked !== 0 || staked._count !== 0) fail(`${staked._count} journal row(s) (${stillStaked} cents) left after everyone stood up`);
  // What went to the tables and never came back is exactly the rake.
  if (-(buyIns + rebuys) - cashOuts !== rake) {
    fail(`ledger mismatch: buy-ins+rebuys ${-(buyIns + rebuys)} − cash-outs ${cashOuts} = ${-(buyIns + rebuys) - cashOuts}, rake ${rake}`);
  }
  if (commissions > rake) fail(`commissions ${commissions} exceed rake ${rake}`);
  // Every wallet = opening balance + its ledger rows.
  const members = await prisma.clubMember.findMany({ where: { clubId: club.id }, select: { userId: true, chipsCents: true } });
  const perUser = await prisma.transactionLedger.groupBy({ by: ['userId'], where: { clubId: club.id }, _sum: { amountCents: true } });
  const ledgerBy = new Map(perUser.map((r) => [r.userId, sumBig(r._sum.amountCents)]));
  const botIds = new Set(bots.map((b) => b.user.id));
  for (const m of members) {
    const opening = botIds.has(m.userId) ? SEED_WALLET : 0;
    if (opening + (ledgerBy.get(m.userId) ?? 0) !== Number(m.chipsCents)) {
      fail(`wallet of ${m.userId} (${m.chipsCents}) ≠ opening ${opening} + ledger ${ledgerBy.get(m.userId) ?? 0}`);
    }
  }

  const heapEnd = heapOf();
  const rssEnd = process.memoryUsage().rss;
  for (const bot of bots) {
    bot.closed = true;
    bot.socket.disconnect();
  }
  if (stop) await stop();
  await prisma.$disconnect().catch(() => undefined);
  console.log = realLog;

  const mb = (n: number): string => (n / 1e6).toFixed(1);
  const summary = {
    result: failures.length === 0 ? 'PASS' : 'FAIL',
    bots: BOTS,
    handsPlayed: totalHands(),
    handsPerTable: Object.fromEntries(tables.map((t) => [t.name, t.hands])),
    handsComparedToServerRecord: comparedToServer,
    elapsedSec: Number(elapsedSec.toFixed(1)),
    ...stats,
    chips: { opening: TOTAL, wallets, atTables: stillStaked, rake, commissions, buyIns: -buyIns, rebuys: -rebuys, cashOuts },
    heapMB: { start: mb(heapStart), end: mb(heapEnd), delta: mb(heapEnd - heapStart), gcExposed: typeof (globalThis as { gc?: unknown }).gc === 'function' },
    rssMB: { start: mb(rssStart), end: mb(rssEnd) },
    failures,
  };
  console.log(`[soak] ${JSON.stringify(summary, null, 2)}`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('[soak] crashed', err);
  process.exit(1);
});
