-- CreateEnum
CREATE TYPE "ClubSubscriptionStatus" AS ENUM ('ACTIVE', 'PAST_DUE', 'CANCELED');

-- AlterTable
ALTER TABLE "Club" ADD COLUMN     "canceledAt" TIMESTAMP(3),
ADD COLUMN     "currentPeriodEnd" TIMESTAMP(3),
ADD COLUMN     "currentPeriodStart" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "level" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "subscriptionStatus" "ClubSubscriptionStatus" NOT NULL DEFAULT 'ACTIVE';

-- CreateTable
CREATE TABLE "club_level_configs" (
    "level" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "maxMembers" INTEGER NOT NULL,
    "monthlyPriceCents" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "club_level_configs_pkey" PRIMARY KEY ("level")
);

-- CreateIndex
CREATE INDEX "Club_level_idx" ON "Club"("level");

-- Integrity constraints — mirror ClubLevelService validation (Sprint 17).
ALTER TABLE "club_level_configs"
  ADD CONSTRAINT "club_level_configs_level_range_ck" CHECK ("level" >= 1 AND "level" <= 7),
  ADD CONSTRAINT "club_level_configs_max_members_ck" CHECK ("maxMembers" > 0),
  ADD CONSTRAINT "club_level_configs_price_nonneg_ck" CHECK ("monthlyPriceCents" >= 0);

-- Seed the 7 subscription levels. Every Club.level FK must resolve against
-- this table, so the seed runs before the FK is added below — existing clubs
-- default to level 1, which must already exist.
INSERT INTO "club_level_configs" ("level", "name", "maxMembers", "monthlyPriceCents", "updatedAt") VALUES
  (1, 'Level 1 — Starter',    50,    0, CURRENT_TIMESTAMP),
  (2, 'Level 2 — Bronze',     150,   1900, CURRENT_TIMESTAMP),
  (3, 'Level 3 — Silver',     300,   3900, CURRENT_TIMESTAMP),
  (4, 'Level 4 — Gold',       600,   7900, CURRENT_TIMESTAMP),
  (5, 'Level 5 — Platinum',   1200,  14900, CURRENT_TIMESTAMP),
  (6, 'Level 6 — Diamond',    2500,  24900, CURRENT_TIMESTAMP),
  (7, 'Level 7 — Enterprise', 10000, 49900, CURRENT_TIMESTAMP);

-- AddForeignKey
ALTER TABLE "Club" ADD CONSTRAINT "Club_level_fkey" FOREIGN KEY ("level") REFERENCES "club_level_configs"("level") ON DELETE RESTRICT ON UPDATE CASCADE;
