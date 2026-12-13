/**
 * Sprint 29 migration (`sprint29_table_money_cents`) on a database that is at
 * the previous migration and full of data:
 *   - every table's new cents column = old whole-chip value × 100, exactly;
 *     fee basis points = old fee % × 100;
 *   - the legacy columns keep their values (nothing dropped or rounded);
 *   - every other table (balances, credit, chip ledger, …) is byte-for-byte
 *     identical before and after;
 *   - a table inserted the old way (legacy columns only, as the previous
 *     server would during the deploy) gets exact cents from the trigger.
 *
 * Runs against its own throwaway database next to the test database.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

const SERVER_DIR = path.resolve(__dirname, '../..');
const MIGRATION = '20261213210000_sprint29_table_money_cents';
const PRISMA_BIN = path.join(SERVER_DIR, 'node_modules', '.bin', 'prisma');

let adminUrl = '';
let dbUrl = '';
let db: PrismaClient;
let tmpDir = '';

function withDb(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

/** `prisma migrate deploy` with the migrations folder given (schema copied next to it). */
function deploy(migrationsDir: string, url: string) {
  const dir = path.dirname(migrationsDir);
  fs.copyFileSync(path.join(SERVER_DIR, 'prisma', 'schema.prisma'), path.join(dir, 'schema.prisma'));
  execFileSync(PRISMA_BIN, ['migrate', 'deploy', '--schema', path.join(dir, 'schema.prisma')], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: url },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}

/** One fingerprint per table: md5 over every row as JSON, order-independent. */
async function fingerprints(skip: Set<string>): Promise<Record<string, string>> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename`;
  const out: Record<string, string> = {};
  for (const { tablename } of tables) {
    if (skip.has(tablename)) continue;
    const [row] = await db.$queryRawUnsafe<{ fp: string | null; n: bigint }[]>(
      `SELECT md5(coalesce(string_agg(j, ',' ORDER BY j), '')) AS fp, count(*) AS n
         FROM (SELECT to_jsonb(t)::text AS j FROM "${tablename}" t) s`,
    );
    out[tablename] = `${row!.n}:${row!.fp}`;
  }
  return out;
}

// [smallBlind, bigBlind, buyInMin, buyInMax, fee %, feeCap chips]
const LEGACY_TABLES: [number, number, number, number, number, number][] = [
  [1, 2, 40, 800, 5, 3],
  [1, 2, 100, 400, 0, 0],
  [5, 10, 200, 2000, 3, 0],
  [25, 50, 1000, 50000, 100, 2_000_000],
  [1, 1, 1, 1, 1, 1],
  [500_000, 1_000_000, 1_000_000, 1_000_000_000, 7, 2_147_483_647],
];

beforeAll(async () => {
  adminUrl = inject('testDatabaseUrl');
  const name = `shark_poker_migration_test_${process.pid}`;
  dbUrl = withDb(adminUrl, name);
  const admin = new PrismaClient({ datasourceUrl: adminUrl });
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}"`);
  await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  await admin.$disconnect();

  // Old schema: every migration before Sprint 29.
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shark-mig-'));
  const oldMigrations = path.join(tmpDir, 'old', 'migrations');
  fs.cpSync(path.join(SERVER_DIR, 'prisma', 'migrations'), oldMigrations, { recursive: true });
  fs.rmSync(path.join(oldMigrations, MIGRATION), { recursive: true });
  deploy(oldMigrations, dbUrl);

  db = new PrismaClient({ datasourceUrl: dbUrl });
}, 120_000);

afterAll(async () => {
  await db?.$disconnect();
  const admin = new PrismaClient({ datasourceUrl: adminUrl });
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${new URL(dbUrl).pathname.slice(1)}" WITH (FORCE)`);
  await admin.$disconnect();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('sprint29 table money migration', () => {
  it('copies every table exactly (×100), keeps legacy values, and changes nothing else', async () => {
    // ---- Data at the old version ----
    const owner = await db.user.create({ data: { email: 'mig-owner@example.test', phoneNumber: 'mig-owner', nickname: 'mig-owner', passwordHash: 'x' } });
    const player = await db.user.create({ data: { email: 'mig-p@example.test', phoneNumber: 'mig-p', nickname: 'mig-p', passwordHash: 'x' } });
    const club = await db.club.create({
      data: {
        name: 'mig-club', displayId: '900001', ownerId: owner.id, level: 1,
        members: { create: [
          { userId: owner.id, role: 'OWNER', chipsCents: 123_456_789n, creditUnlimited: true },
          { userId: player.id, role: 'PLAYER', chipsCents: 1n, creditCents: 99n },
        ] },
      },
    });
    await db.transactionLedger.createMany({
      data: [
        { userId: player.id, clubId: club.id, amountCents: 1n, type: 'COUNTER_MINT', memo: 'one cent' },
        { userId: owner.id, clubId: club.id, amountCents: -71_411n, type: 'CASH_OUT' },
      ],
    });
    for (const [i, [sb, bb, min, max, fee, cap]] of LEGACY_TABLES.entries()) {
      await db.$executeRawUnsafe(
        `INSERT INTO "poker_tables" ("id","clubId","gameType","smallBlind","bigBlind","maxPlayers","buyInMin","buyInMax","actionTime","fee","feeCap","updatedAt")
         VALUES ($1,$2,'NLH',$3,$4,6,$5,$6,15,$7,$8,now())`,
        `mig-t${i}`, club.id, sb, bb, min, max, fee, cap,
      );
    }
    const skip = new Set(['poker_tables', '_prisma_migrations']);
    const before = await fingerprints(skip);
    const legacyBefore = await db.$queryRawUnsafe<unknown[]>(
      `SELECT "id","smallBlind","bigBlind","buyInMin","buyInMax","fee","feeCap" FROM "poker_tables" ORDER BY "id"`,
    );

    // ---- Apply Sprint 29 ----
    deploy(path.join(SERVER_DIR, 'prisma', 'migrations'), dbUrl);

    // Every other table is byte-for-byte unchanged.
    expect(await fingerprints(skip)).toEqual(before);
    // Legacy columns keep their exact values.
    expect(
      await db.$queryRawUnsafe(`SELECT "id","smallBlind","bigBlind","buyInMin","buyInMax","fee","feeCap" FROM "poker_tables" ORDER BY "id"`),
    ).toEqual(legacyBefore);

    // New = old × 100, for every row.
    const rows = await db.table.findMany({ orderBy: { id: 'asc' } });
    expect(rows).toHaveLength(LEGACY_TABLES.length);
    for (const r of rows) {
      expect(r.smallBlindCents).toBe(BigInt(r.smallBlind!) * 100n);
      expect(r.bigBlindCents).toBe(BigInt(r.bigBlind!) * 100n);
      expect(r.buyInMinCents).toBe(BigInt(r.buyInMin!) * 100n);
      expect(r.buyInMaxCents).toBe(BigInt(r.buyInMax!) * 100n);
      expect(r.feeBps).toBe(r.fee! * 100);
      expect(r.feeCapCents).toBe(BigInt(r.feeCap!) * 100n);
      expect(r.anteCents).toBe(0n);
      expect(r.gameMode).toBe('REGULAR');
      expect(r.boards).toBe(1);
      expect(r.title).toBe('');
      expect(r.autoStartPlayers).toBe(2);
    }
    // Spot-check the largest values (no INT4 overflow in the copy).
    const big = rows.find((r) => r.id === 'mig-t5')!;
    expect(big.buyInMaxCents).toBe(100_000_000_000n);
    expect(big.feeCapCents).toBe(214_748_364_700n);

    // A table inserted the old way during the deploy gets exact cents.
    await db.$executeRawUnsafe(
      `INSERT INTO "poker_tables" ("id","clubId","gameType","smallBlind","bigBlind","maxPlayers","buyInMin","buyInMax","actionTime","fee","feeCap","updatedAt")
       VALUES ('mig-old-server',$1,'NLH',3,6,9,120,600,20,4,2,now())`,
      club.id,
    );
    const late = await db.table.findUniqueOrThrow({ where: { id: 'mig-old-server' } });
    expect([late.smallBlindCents, late.bigBlindCents, late.buyInMinCents, late.buyInMaxCents, late.feeCapCents])
      .toEqual([300n, 600n, 12_000n, 60_000n, 200n]);
    expect(late.feeBps).toBe(400);

    // Old-way insert that relies on the column defaults (fee/feeCap omitted).
    await db.$executeRawUnsafe(
      `INSERT INTO "poker_tables" ("id","clubId","gameType","smallBlind","bigBlind","maxPlayers","buyInMin","buyInMax","actionTime","updatedAt")
       VALUES ('mig-old-default',$1,'NLH',1,2,6,40,200,15,now())`,
      club.id,
    );
    const dflt = await db.table.findUniqueOrThrow({ where: { id: 'mig-old-default' } });
    expect(dflt.feeBps).toBe(0);
    expect(dflt.feeCapCents).toBe(0n);
  }, 120_000);
});
