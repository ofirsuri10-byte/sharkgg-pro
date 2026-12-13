import { Prisma } from '@prisma/client';

import { prisma } from '../lib/prisma';

/**
 * Nightly money reconciliation (Sprint 29). Read-only: it never moves or
 * "fixes" a cent, it only reports. Three checks, all exact to the cent:
 *
 * 1. **Wallets vs the chip ledger.** Every `ClubMember.chipsCents` must equal
 *    the sum of that member's `TransactionLedger.amountCents` (the ledger is
 *    the append-only record of every wallet movement). A (club, user) with
 *    ledger rows but no membership any more must net to 0.
 * 2. **Hands conserve chips.** For every saved hand,
 *    Σ HandPlayer.netCents + Hand.rakeCents = 0 (what the players lost is
 *    exactly what the winners won plus the club fee).
 * 3. **Fee reports agree.** Club Data reads the fee from hand history
 *    (`Hand.rakeCents`); settlements and agent reports read it from the rake
 *    ledger (`Ledger.rakeGeneratedCents`). For every saved hand since the
 *    rake ledger started recording hand numbers (the Sprint 26 migration),
 *    both must be equal.
 *
 * Any difference, even 1 cent, is logged as `[reconcile] MISMATCH …`.
 */

export interface WalletMismatch {
  clubId: string;
  userId: string;
  /** null = the member left the club, but their ledger rows don't net to 0. */
  walletCents: bigint | null;
  ledgerCents: bigint;
  diffCents: bigint;
}

export interface HandMismatch {
  handId: string;
  clubId: string;
  tableId: string;
  handNumber: number;
  netSumCents: bigint;
  rakeCents: bigint;
}

export interface RakeMismatch {
  clubId: string;
  tableId: string;
  handNumber: number;
  handRakeCents: bigint;
  ledgerRakeCents: bigint;
}

export interface ReconciliationReport {
  checkedAt: Date;
  /** Members checked (rows of the wallet comparison). */
  walletsChecked: number;
  handsChecked: number;
  walletMismatches: WalletMismatch[];
  handMismatches: HandMismatch[];
  rakeMismatches: RakeMismatch[];
  ok: boolean;
}

/** Most rows listed per category (the counts are always exact). */
const LIST_LIMIT = 200;

export async function reconcileMoney(opts: { clubId?: string } = {}): Promise<ReconciliationReport> {
  const checkedAt = new Date();
  const club = opts.clubId ?? null;

  // 1. Wallets vs TransactionLedger, including ledgers of members who left.
  const walletRows = await prisma.$queryRaw<
    { clubId: string; userId: string; walletCents: bigint | null; ledgerCents: bigint }[]
  >(Prisma.sql`
    WITH ledger AS (
      SELECT "clubId", "userId", SUM("amountCents")::BIGINT AS cents
      FROM "TransactionLedger"
      WHERE (${club}::TEXT IS NULL OR "clubId" = ${club})
      GROUP BY "clubId", "userId"
    ), members AS (
      SELECT "clubId", "userId", "chipsCents"
      FROM "ClubMember"
      WHERE (${club}::TEXT IS NULL OR "clubId" = ${club})
    ), joined AS (
      SELECT COALESCE(m."clubId", l."clubId") AS "clubId",
             COALESCE(m."userId", l."userId") AS "userId",
             m."chipsCents" AS "walletCents",
             COALESCE(l.cents, 0)::BIGINT AS "ledgerCents"
      FROM members m
      FULL OUTER JOIN ledger l ON l."clubId" = m."clubId" AND l."userId" = m."userId"
    )
    SELECT j.* FROM joined j
    WHERE COALESCE(j."walletCents", 0) <> j."ledgerCents"
    ORDER BY j."clubId", j."userId"
  `);
  const walletsChecked = Number(
    (
      await prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        SELECT COUNT(*)::BIGINT AS n FROM "ClubMember"
        WHERE (${club}::TEXT IS NULL OR "clubId" = ${club})
      `)
    )[0]?.n ?? 0n,
  );
  const walletMismatches: WalletMismatch[] = walletRows.map((r) => ({
    clubId: r.clubId,
    userId: r.userId,
    walletCents: r.walletCents,
    ledgerCents: r.ledgerCents,
    diffCents: (r.walletCents ?? 0n) - r.ledgerCents,
  }));

  // 2. Every saved hand conserves chips: Σ net + rake = 0.
  const handMismatches = await prisma.$queryRaw<HandMismatch[]>(Prisma.sql`
    SELECT h.id AS "handId", h."clubId", h."tableId", h."handNumber",
           COALESCE(SUM(p."netCents"), 0)::BIGINT AS "netSumCents", h."rakeCents"
    FROM hands h
    LEFT JOIN hand_players p ON p."handId" = h.id
    WHERE (${club}::TEXT IS NULL OR h."clubId" = ${club})
    GROUP BY h.id
    HAVING COALESCE(SUM(p."netCents"), 0) + h."rakeCents" <> 0
    ORDER BY h."endedAt"
  `);
  const handsChecked = Number(
    (
      await prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        SELECT COUNT(*)::BIGINT AS n FROM hands WHERE (${club}::TEXT IS NULL OR "clubId" = ${club})
      `)
    )[0]?.n ?? 0n,
  );

  // 3. Hand-history fee (Club Data) vs rake ledger (settlements), per hand,
  //    for hands since the rake ledger began recording hand numbers. Older
  //    ledger rows carry no hand number and cannot be matched.
  const rakeMismatches = await prisma.$queryRaw<RakeMismatch[]>(Prisma.sql`
    WITH since AS (
      -- When the rake ledger started stamping hand numbers on this database.
      SELECT MIN(finished_at) AS t FROM _prisma_migrations
      WHERE migration_name = '20261209120000_sprint26_table_seat_stakes' AND finished_at IS NOT NULL
    ), rake AS (
      SELECT "tableId", "handNumber", SUM("rakeGeneratedCents")::BIGINT AS cents
      FROM "Ledger"
      WHERE "handNumber" IS NOT NULL AND "tableId" IS NOT NULL
      GROUP BY "tableId", "handNumber"
    )
    SELECT h."clubId", h."tableId", h."handNumber",
           h."rakeCents" AS "handRakeCents", COALESCE(r.cents, 0)::BIGINT AS "ledgerRakeCents"
    FROM hands h
    CROSS JOIN since
    LEFT JOIN rake r ON r."tableId" = h."tableId" AND r."handNumber" = h."handNumber"
    WHERE since.t IS NOT NULL
      AND h."startedAt" >= since.t
      AND (${club}::TEXT IS NULL OR h."clubId" = ${club})
      AND h."rakeCents" <> COALESCE(r.cents, 0)
    ORDER BY h."endedAt"
  `);

  return {
    checkedAt,
    walletsChecked,
    handsChecked,
    walletMismatches,
    handMismatches,
    rakeMismatches,
    ok: walletMismatches.length === 0 && handMismatches.length === 0 && rakeMismatches.length === 0,
  };
}

const c = (v: bigint | null): string => (v === null ? 'none' : v.toString());

/** Logs one summary line, plus one line per difference (first 200 of each kind). */
export function logReconciliation(report: ReconciliationReport): void {
  const head =
    `[reconcile] ${report.checkedAt.toISOString()} wallets=${report.walletsChecked} hands=${report.handsChecked} ` +
    `walletDiffs=${report.walletMismatches.length} handDiffs=${report.handMismatches.length} ` +
    `rakeDiffs=${report.rakeMismatches.length}`;
  if (report.ok) {
    console.log(`${head} — all balanced to the cent`);
    return;
  }
  console.error(`${head} — MISMATCH`);
  for (const m of report.walletMismatches.slice(0, LIST_LIMIT)) {
    console.error(
      `[reconcile] MISMATCH wallet club=${m.clubId} user=${m.userId} wallet=${c(m.walletCents)} ledger=${m.ledgerCents} diff=${m.diffCents} (cents)`,
    );
  }
  for (const m of report.handMismatches.slice(0, LIST_LIMIT)) {
    console.error(
      `[reconcile] MISMATCH hand ${m.handId} club=${m.clubId} table=${m.tableId} #${m.handNumber} Σnet=${m.netSumCents} rake=${m.rakeCents} (cents)`,
    );
  }
  for (const m of report.rakeMismatches.slice(0, LIST_LIMIT)) {
    console.error(
      `[reconcile] MISMATCH fee club=${m.clubId} table=${m.tableId} #${m.handNumber} handHistory=${m.handRakeCents} rakeLedger=${m.ledgerRakeCents} (cents)`,
    );
  }
}

/** Milliseconds until the next `hourUtc`:00 UTC. */
export function msUntilNextUtcHour(hourUtc: number, now = new Date()): number {
  const next = new Date(now);
  next.setUTCHours(hourUtc, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

/**
 * Runs the reconciliation every night at 01:00 UTC (03:00–04:00 in Israel),
 * and once a few minutes after boot (Render restarts on every deploy, so a
 * deploy is checked too). Returns a stop function.
 */
export function startReconciliationJob(opts: { hourUtc?: number; bootDelayMs?: number } = {}): () => void {
  const hourUtc = opts.hourUtc ?? 1;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const run = (): void => {
    reconcileMoney()
      .then(logReconciliation)
      .catch((err) => console.error('[reconcile] run failed', err));
  };
  const scheduleNight = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      run();
      scheduleNight();
    }, msUntilNextUtcHour(hourUtc));
    timer.unref?.();
  };
  const boot = setTimeout(run, opts.bootDelayMs ?? 3 * 60_000);
  boot.unref?.();
  scheduleNight();
  return () => {
    stopped = true;
    clearTimeout(boot);
    if (timer) clearTimeout(timer);
  };
}
