-- Sprint 8 — Table Creation Flow (part 2 of 2).
--
-- Adds buy-in bounds + the action clock to `poker_tables`, switches the default
-- status to WAITING, and hardens every row with CHECK constraints that mirror
-- the business rules enforced in TableService (defense-in-depth / zero-trust).

-- 1. New columns. `poker_tables` already holds the Genesis seed row, so the
--    NOT NULL columns are added with a transient DEFAULT, back-filled, then the
--    DEFAULT is dropped so future inserts must be explicit (matches the Prisma
--    schema, which declares no @default for these fields).
ALTER TABLE "poker_tables"
  ADD COLUMN "buyInMin"   INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "buyInMax"   INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "actionTime" INTEGER NOT NULL DEFAULT 30;

-- 2. Back-fill legacy rows from their blinds: 40bb min, 200bb max, 30s to act.
UPDATE "poker_tables"
SET "buyInMin"   = "bigBlind" * 40,
    "buyInMax"   = "bigBlind" * 200,
    "actionTime" = 30
WHERE "buyInMin" = 0 AND "buyInMax" = 0;

ALTER TABLE "poker_tables"
  ALTER COLUMN "buyInMin"   DROP DEFAULT,
  ALTER COLUMN "buyInMax"   DROP DEFAULT,
  ALTER COLUMN "actionTime" DROP DEFAULT;

-- 3. New tables open in WAITING (created, joinable, no hand dealt yet).
ALTER TABLE "poker_tables" ALTER COLUMN "status" SET DEFAULT 'WAITING';

-- 4. Integrity constraints — mirror TableService.createTable validation.
ALTER TABLE "poker_tables"
  ADD CONSTRAINT "poker_tables_blinds_positive_ck" CHECK ("smallBlind" > 0 AND "bigBlind" > 0),
  ADD CONSTRAINT "poker_tables_blinds_order_ck"    CHECK ("smallBlind" <= "bigBlind"),
  ADD CONSTRAINT "poker_tables_max_players_ck"     CHECK ("maxPlayers" IN (2, 6, 9)),
  ADD CONSTRAINT "poker_tables_buyin_positive_ck"  CHECK ("buyInMin" > 0 AND "buyInMax" > 0),
  ADD CONSTRAINT "poker_tables_buyin_order_ck"     CHECK ("buyInMin" <= "buyInMax"),
  ADD CONSTRAINT "poker_tables_buyin_min_bb_ck"    CHECK ("buyInMin" >= "bigBlind"),
  ADD CONSTRAINT "poker_tables_action_time_ck"     CHECK ("actionTime" BETWEEN 5 AND 120);
