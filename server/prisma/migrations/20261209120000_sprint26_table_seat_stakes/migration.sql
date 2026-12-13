-- Sprint 26: crash-safety journal of chips sitting at live tables.
-- One row per (table, seated real player); it is the claim ticket for that
-- stack — see the `TableSeatStake` model comment. Additive only.
-- CreateTable
CREATE TABLE "table_seat_stakes" (
    "id" TEXT NOT NULL,
    "tableId" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "stackCents" BIGINT NOT NULL,
    "inPotCents" BIGINT NOT NULL DEFAULT 0,
    "bootId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "table_seat_stakes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "table_seat_stakes_tableId_userId_key" ON "table_seat_stakes"("tableId", "userId");

-- CreateIndex
CREATE INDEX "table_seat_stakes_bootId_idx" ON "table_seat_stakes"("bootId");

-- Rake rows remember which hand they belong to, so a retried write after an
-- ambiguous commit can be detected (no unique index: hand numbers may restart
-- once old hand history has been swept).
-- AlterTable
ALTER TABLE "Ledger" ADD COLUMN "handNumber" INTEGER;
