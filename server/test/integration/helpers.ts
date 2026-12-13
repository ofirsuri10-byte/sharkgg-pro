import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';

import { createServer } from 'node:http';

import express, { type Router } from 'express';
import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import jwt from 'jsonwebtoken';
import { ClubRole, UserRole, type User } from '@prisma/client';

import { config } from '../../src/lib/config';
import { prisma } from '../../src/lib/prisma';
import { tableMoneyFromWholeChips } from '../../src/services/TableService';
import { _resetLiveTables, registerTableHandlers, setIo } from '../../src/controllers/TableController';
import { clubRouter } from '../../src/routes/club';
import type {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
} from '../../src/socket/events';
import { generateClubDisplayId } from '../../src/services/ClubService';

/**
 * Fixtures for integration tests. Everything a test creates is tagged with a
 * per-file prefix; the test database is truncated before each run (see
 * `test/globalSetup.ts`), so there is no per-test cleanup.
 */

export function newTag(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

export async function makeUser(
  tag: string,
  name: string,
  opts: { role?: UserRole } = {},
): Promise<User> {
  return prisma.user.create({
    data: {
      email: `${tag}-${name}@example.test`,
      phoneNumber: `${tag}-${name}`,
      nickname: `${tag}-${name}`,
      passwordHash: 'x',
      role: opts.role ?? UserRole.PLAYER,
    },
  });
}

export async function makeClub(
  tag: string,
  owner: User,
  opts: { level?: number } = {},
): Promise<{ id: string; displayId: string; ownerMemberId: string }> {
  const club = await prisma.club.create({
    data: {
      name: `${tag}-club`,
      displayId: await generateClubDisplayId(),
      ownerId: owner.id,
      level: opts.level ?? 1,
      members: { create: { userId: owner.id, role: ClubRole.OWNER } },
    },
    include: { members: true },
  });
  return { id: club.id, displayId: club.displayId, ownerMemberId: club.members[0]!.id };
}

export async function addMember(
  clubId: string,
  user: User,
  opts: { role?: ClubRole; chipsCents?: number; referrerId?: string | null; revenueShare?: number } = {},
): Promise<string> {
  const row = await prisma.clubMember.create({
    data: {
      clubId,
      userId: user.id,
      role: opts.role ?? ClubRole.PLAYER,
      chipsCents: BigInt(opts.chipsCents ?? 0),
      referrerId: opts.referrerId ?? null,
      revenueShare: opts.revenueShare ?? 0,
    },
  });
  return row.id;
}

export async function walletCents(clubId: string, userId: string): Promise<number> {
  const m = await prisma.clubMember.findUniqueOrThrow({
    where: { clubId_userId: { clubId, userId } },
    select: { chipsCents: true },
  });
  return Number(m.chipsCents);
}

export function ledgerRows(clubId: string, userId?: string) {
  return prisma.transactionLedger.findMany({
    where: { clubId, ...(userId ? { userId } : {}) },
    orderBy: { createdAt: 'asc' },
    select: { userId: true, type: true, amountCents: true, memo: true },
  });
}

export function tokenFor(user: User): string {
  return jwt.sign({ sub: user.id, nickname: user.nickname, role: user.role }, config.jwtSecret, {
    expiresIn: 600,
  });
}

export interface HttpHarness {
  /** Absolute URL of the mount prefix, for raw `fetch` calls (multipart, binary). */
  base: string;
  call: (method: string, path: string, user?: User, body?: unknown) => Promise<{ status: number; body: any }>;
  close: () => Promise<void>;
}

/** The real `clubRouter` (+ `requireAuth`) on an ephemeral port. Paths are relative to `/api/clubs`. */
export function startClubApi(): Promise<HttpHarness> {
  return startApi([['/api/clubs', clubRouter]], '/api/clubs');
}

/** Real routers on an ephemeral port. Paths passed to `call` are relative to `prefix`. */
export async function startApi(mounts: [string, Router][], prefix = ''): Promise<HttpHarness> {
  const app = express();
  app.use(express.json());
  for (const [path, router] of mounts) app.use(path, router);
  const server: HttpServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${prefix}`;
  return {
    base,
    async call(method, path, user, body) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(user ? { Authorization: `Bearer ${tokenFor(user)}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed };
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export type TableClient = ClientSocket<ServerToClientEvents, ClientToServerEvents>;

export interface SocketHarness {
  io: Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
  client: (user: User) => Promise<TableClient>;
  close: () => Promise<void>;
}

/**
 * The real table socket handlers on an ephemeral port. Test auth trusts the
 * handshake's `{ userId, nickname }` (the real JWT check lives in index.ts).
 */
export async function startTableSockets(): Promise<SocketHarness> {
  const http = createServer();
  const io: SocketHarness['io'] = new Server(http);
  setIo(io);
  io.use((socket, next) => {
    const { userId, nickname } = socket.handshake.auth as { userId: string; nickname: string };
    socket.data.userId = userId;
    socket.data.nickname = nickname;
    next();
  });
  io.on('connection', (socket) => registerTableHandlers(io, socket));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const clients: TableClient[] = [];
  return {
    io,
    async client(user) {
      const c: TableClient = connect(url, {
        auth: { userId: user.id, nickname: user.nickname },
        transports: ['websocket'],
        forceNew: true,
      });
      clients.push(c);
      await new Promise<void>((resolve, reject) => {
        c.once('connect', () => resolve());
        c.once('connect_error', reject);
      });
      return c;
    },
    async close() {
      for (const c of clients) c.disconnect();
      _resetLiveTables();
      io.close();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

/** A plain NLH 1/2 table (whole-chip config; buy-in 40–800 chips = 4,000–80,000 cents). */
export async function makeTable(
  clubId: string,
  opts: {
    fee?: number;
    feeCap?: number;
    buyInMin?: number;
    buyInMax?: number;
    maxPlayers?: number;
    actionTime?: number;
    gameType?: 'NLH' | 'PLO4' | 'PLO5' | 'PLO6';
  } = {},
): Promise<string> {
  const t = await prisma.table.create({
    data: {
      clubId,
      gameType: opts.gameType ?? 'NLH',
      ...tableMoneyFromWholeChips({
        smallBlind: 1,
        bigBlind: 2,
        buyInMin: opts.buyInMin ?? 40,
        buyInMax: opts.buyInMax ?? 800,
        fee: opts.fee ?? 0,
        feeCap: opts.feeCap ?? 0,
      }),
      maxPlayers: opts.maxPlayers ?? 6,
      actionTime: opts.actionTime ?? 30,
    },
  });
  return t.id;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until it returns a truthy value (or time out). */
export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 15_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(100);
  }
}

/** Crash-safety journal rows of a table (`TableSeatStake`), as plain numbers. */
export async function stakeRows(tableId: string) {
  const rows = await prisma.tableSeatStake.findMany({ where: { tableId }, orderBy: { createdAt: 'asc' } });
  return rows.map((r) => ({
    userId: r.userId,
    stackCents: Number(r.stackCents),
    inPotCents: Number(r.inPotCents),
    bootId: r.bootId,
  }));
}

/** Σ wallets of every member of a club, cents. */
export async function clubWalletTotal(clubId: string): Promise<number> {
  const agg = await prisma.clubMember.aggregate({ where: { clubId }, _sum: { chipsCents: true } });
  return Number(agg._sum.chipsCents ?? 0n);
}

/** Σ rake recorded on the per-hand `Ledger` for a club, cents. */
export async function clubRakeTotal(clubId: string): Promise<number> {
  const agg = await prisma.ledger.aggregate({ where: { clubId }, _sum: { rakeGeneratedCents: true } });
  return Number(agg._sum.rakeGeneratedCents ?? 0n);
}

/** Σ `TransactionLedger` rows of a type for a club, cents (signed). */
export async function clubLedgerTotal(clubId: string, type: string): Promise<number> {
  const agg = await prisma.transactionLedger.aggregate({
    where: { clubId, type: type as never },
    _sum: { amountCents: true },
  });
  return Number(agg._sum.amountCents ?? 0n);
}
