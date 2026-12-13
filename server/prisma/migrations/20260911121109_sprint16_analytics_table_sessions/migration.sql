-- AlterTable
ALTER TABLE "Ledger" ADD COLUMN     "tableId" TEXT;

-- CreateIndex
CREATE INDEX "Ledger_clubId_tableId_timestamp_idx" ON "Ledger"("clubId", "tableId", "timestamp");

-- AddForeignKey
ALTER TABLE "Ledger" ADD CONSTRAINT "Ledger_tableId_fkey" FOREIGN KEY ("tableId") REFERENCES "poker_tables"("id") ON DELETE SET NULL ON UPDATE CASCADE;
