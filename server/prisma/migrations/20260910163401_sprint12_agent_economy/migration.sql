-- Sprint 12 (part 2 of 2) — Agent Economy, Referral Tree & Settlement Engine.

-- CreateEnum
CREATE TYPE "AgentSettlementStatus" AS ENUM ('PENDING', 'PAID');

-- AlterTable: ClubMember — revenue share + referral-tree pointer.
ALTER TABLE "ClubMember" ADD COLUMN     "referrerId" TEXT,
ADD COLUMN     "revenueShare" INTEGER NOT NULL DEFAULT 0;

-- AlterTable: MembershipRequest — remember the referring agent from apply time.
ALTER TABLE "MembershipRequest" ADD COLUMN     "referrerUserId" TEXT;

-- CreateTable
CREATE TABLE "AgentSettlement" (
    "id" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "agentUserId" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3),
    "periodEnd" TIMESTAMP(3),
    "downlineRake" BIGINT NOT NULL DEFAULT 0,
    "revenueShare" INTEGER NOT NULL,
    "netProfit" BIGINT NOT NULL DEFAULT 0,
    "status" "AgentSettlementStatus" NOT NULL DEFAULT 'PENDING',
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paidAt" TIMESTAMP(3),

    CONSTRAINT "AgentSettlement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentSettlement_clubId_agentUserId_createdAt_idx" ON "AgentSettlement"("clubId", "agentUserId", "createdAt");

-- CreateIndex
CREATE INDEX "AgentSettlement_clubId_status_idx" ON "AgentSettlement"("clubId", "status");

-- CreateIndex
CREATE INDEX "ClubMember_clubId_referrerId_idx" ON "ClubMember"("clubId", "referrerId");

-- CreateIndex
CREATE INDEX "ClubMember_referrerId_idx" ON "ClubMember"("referrerId");

-- CreateIndex
CREATE INDEX "MembershipRequest_referrerUserId_idx" ON "MembershipRequest"("referrerUserId");

-- AddForeignKey
ALTER TABLE "ClubMember" ADD CONSTRAINT "ClubMember_referrerId_fkey" FOREIGN KEY ("referrerId") REFERENCES "ClubMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MembershipRequest" ADD CONSTRAINT "MembershipRequest_referrerUserId_fkey" FOREIGN KEY ("referrerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentSettlement" ADD CONSTRAINT "AgentSettlement_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentSettlement" ADD CONSTRAINT "AgentSettlement_agentUserId_fkey" FOREIGN KEY ("agentUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentSettlement" ADD CONSTRAINT "AgentSettlement_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Integrity constraints (defense-in-depth alongside the service layer).
ALTER TABLE "ClubMember"
  ADD CONSTRAINT "club_member_revenue_share_ck" CHECK ("revenueShare" >= 0 AND "revenueShare" <= 100),
  ADD CONSTRAINT "club_member_referrer_not_self_ck" CHECK ("referrerId" IS NULL OR "referrerId" <> "id");

ALTER TABLE "AgentSettlement"
  ADD CONSTRAINT "agent_settlement_revenue_share_ck" CHECK ("revenueShare" >= 0 AND "revenueShare" <= 100),
  ADD CONSTRAINT "agent_settlement_amounts_nonneg_ck" CHECK ("downlineRake" >= 0 AND "netProfit" >= 0);
