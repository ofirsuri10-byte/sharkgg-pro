-- Sprint 29: table money settings in exact integer cents + fee in basis points,
-- plus the ClubGG Create Table form fields (title, ante, game mode, boards,
-- auto start) and the POST_ANTE hand-history action.
--
-- Safety (live Neon DB via Render, zero downtime):
--   * Additive only. No column is dropped or renamed; the legacy whole-chip
--     columns (smallBlind, bigBlind, buyInMin, buyInMax, fee, feeCap) keep every
--     existing value. They only become NULLable, because a 0.01/0.02 table has
--     no whole-chip value. Balances, ledgers and hand history are not touched.
--   * New cents columns are an exact copy: cents = chips * 100, bps = fee * 100.
--   * During the deploy the previous server may still insert a table with only
--     the legacy columns; the trigger below fills the cents columns for it, so
--     the NOT NULL constraints can never reject that insert.
--   * poker_tables is small: every statement here is metadata-only or a short
--     scan. All of it runs in one transaction.

BEGIN;

-- 1. New columns (nullable first, so existing rows can be backfilled).
ALTER TABLE "poker_tables"
  ADD COLUMN "smallBlindCents" BIGINT,
  ADD COLUMN "bigBlindCents"   BIGINT,
  ADD COLUMN "buyInMinCents"   BIGINT,
  ADD COLUMN "buyInMaxCents"   BIGINT,
  ADD COLUMN "feeBps"          INTEGER,
  ADD COLUMN "feeCapCents"     BIGINT,
  ADD COLUMN "anteCents"            BIGINT  NOT NULL DEFAULT 0,
  ADD COLUMN "gameMode"             TEXT    NOT NULL DEFAULT 'REGULAR',
  ADD COLUMN "boards"               INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "autoStartPlayers"     INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN "title"                TEXT    NOT NULL DEFAULT '';

-- 2. Exact copy of every existing row (integer math only, no rounding).
UPDATE "poker_tables" SET
  "smallBlindCents" = "smallBlind"::BIGINT * 100,
  "bigBlindCents"   = "bigBlind"::BIGINT * 100,
  "buyInMinCents"   = "buyInMin"::BIGINT * 100,
  "buyInMaxCents"   = "buyInMax"::BIGINT * 100,
  "feeBps"          = "fee" * 100,
  "feeCapCents"     = "feeCap"::BIGINT * 100;

-- 3. Rows inserted by the previous server version during the deploy only set
--    the legacy columns: derive the cents columns exactly, the same way.
CREATE FUNCTION "poker_tables_fill_cents"() RETURNS trigger AS $$
BEGIN
  IF NEW."smallBlindCents" IS NULL AND NEW."smallBlind" IS NOT NULL THEN NEW."smallBlindCents" := NEW."smallBlind"::BIGINT * 100; END IF;
  IF NEW."bigBlindCents"   IS NULL AND NEW."bigBlind"   IS NOT NULL THEN NEW."bigBlindCents"   := NEW."bigBlind"::BIGINT * 100;   END IF;
  IF NEW."buyInMinCents"   IS NULL AND NEW."buyInMin"   IS NOT NULL THEN NEW."buyInMinCents"   := NEW."buyInMin"::BIGINT * 100;   END IF;
  IF NEW."buyInMaxCents"   IS NULL AND NEW."buyInMax"   IS NOT NULL THEN NEW."buyInMaxCents"   := NEW."buyInMax"::BIGINT * 100;   END IF;
  IF NEW."feeBps"          IS NULL THEN NEW."feeBps"      := COALESCE(NEW."fee", 0) * 100;            END IF;
  IF NEW."feeCapCents"     IS NULL THEN NEW."feeCapCents" := COALESCE(NEW."feeCap", 0)::BIGINT * 100; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "poker_tables_fill_cents_trg"
  BEFORE INSERT ON "poker_tables"
  FOR EACH ROW EXECUTE FUNCTION "poker_tables_fill_cents"();

-- 4. The cents columns are now always set.
ALTER TABLE "poker_tables"
  ALTER COLUMN "smallBlindCents" SET NOT NULL,
  ALTER COLUMN "bigBlindCents"   SET NOT NULL,
  ALTER COLUMN "buyInMinCents"   SET NOT NULL,
  ALTER COLUMN "buyInMaxCents"   SET NOT NULL,
  ALTER COLUMN "feeBps"          SET NOT NULL,
  ALTER COLUMN "feeCapCents"     SET NOT NULL;

-- 5. Legacy columns stay (values untouched) but may be NULL for new
--    sub-chip tables. Their CHECK constraints still hold for non-NULL values.
ALTER TABLE "poker_tables"
  ALTER COLUMN "smallBlind" DROP NOT NULL,
  ALTER COLUMN "bigBlind"   DROP NOT NULL,
  ALTER COLUMN "buyInMin"   DROP NOT NULL,
  ALTER COLUMN "buyInMax"   DROP NOT NULL,
  ALTER COLUMN "fee"        DROP NOT NULL,
  ALTER COLUMN "feeCap"     DROP NOT NULL;

-- 6. Same rules as the legacy columns, on the cents columns.
ALTER TABLE "poker_tables"
  ADD CONSTRAINT "poker_tables_blinds_cents_positive_ck" CHECK ("smallBlindCents" > 0 AND "bigBlindCents" > 0),
  ADD CONSTRAINT "poker_tables_blinds_cents_order_ck"    CHECK ("smallBlindCents" <= "bigBlindCents"),
  ADD CONSTRAINT "poker_tables_buyin_cents_positive_ck"  CHECK ("buyInMinCents" > 0 AND "buyInMaxCents" > 0),
  ADD CONSTRAINT "poker_tables_buyin_cents_order_ck"     CHECK ("buyInMinCents" <= "buyInMaxCents"),
  ADD CONSTRAINT "poker_tables_buyin_cents_min_bb_ck"    CHECK ("buyInMinCents" >= "bigBlindCents"),
  ADD CONSTRAINT "poker_tables_fee_bps_ck"               CHECK ("feeBps" BETWEEN 0 AND 10000),
  ADD CONSTRAINT "poker_tables_fee_cap_cents_ck"         CHECK ("feeCapCents" >= 0),
  ADD CONSTRAINT "poker_tables_ante_cents_ck"            CHECK ("anteCents" >= 0),
  ADD CONSTRAINT "poker_tables_boards_ck"                CHECK ("boards" IN (1, 2)),
  ADD CONSTRAINT "poker_tables_auto_start_ck"            CHECK ("autoStartPlayers" BETWEEN 2 AND 9),
  ADD CONSTRAINT "poker_tables_title_len_ck"             CHECK (char_length("title") <= 30);

-- 7. Hand history: antes get their own action type. (Adding an enum value is
--    metadata-only; it is not used inside this transaction.)
ALTER TYPE "HandActionType" ADD VALUE IF NOT EXISTS 'POST_ANTE' BEFORE 'POST_SB';

COMMIT;
