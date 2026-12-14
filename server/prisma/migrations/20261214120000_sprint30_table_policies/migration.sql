-- Sprint 30 (ClubGG Sprint 04): PLO Hi-Lo, Advanced Options and Table Policies.
--
-- Safety (live DB, zero downtime): additive only. Every column has a default,
-- so existing rows and the previous server's inserts keep working. No money
-- column, balance, ledger or hand row is touched.

ALTER TABLE "poker_tables"
  ADD COLUMN "hiLo"            BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "evCashout"       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isPrivate"       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "recurring"       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "callTimeMinutes" INTEGER,
  ADD COLUMN "noRatholeHours"  INTEGER,
  ADD COLUMN "noTurnNoShow"    BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "buyInAuth"       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "restrictions"    TEXT[]  NOT NULL DEFAULT ARRAY[]::TEXT[];
