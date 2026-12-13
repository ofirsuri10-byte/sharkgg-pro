-- AlterTable
ALTER TABLE "Club" ADD COLUMN     "badBeatJackpot" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "poker_tables" ADD COLUMN     "bombPot" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "fee" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "feeCap" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "insurance" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "isBadBeat" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "runItMultiTime" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "straddle" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "timeBank" BOOLEAN NOT NULL DEFAULT false;

-- Integrity constraints — mirror TableService / Club validation (Sprint 10).
ALTER TABLE "poker_tables"
  ADD CONSTRAINT "poker_tables_fee_pct_ck"  CHECK ("fee" >= 0 AND "fee" <= 100),
  ADD CONSTRAINT "poker_tables_fee_cap_ck"  CHECK ("feeCap" >= 0);

ALTER TABLE "Club"
  ADD CONSTRAINT "club_bad_beat_jackpot_nonneg_ck" CHECK ("badBeatJackpot" >= 0);
