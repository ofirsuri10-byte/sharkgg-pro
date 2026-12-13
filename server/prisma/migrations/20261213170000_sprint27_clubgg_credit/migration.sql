-- Sprint 27: ClubGG Blue C credit + lobby notice + table presentation.
-- Additive only. Existing chip columns, ledgers, and checks are untouched.
-- Credit is not playable chips and is not read by the cashier, counter,
-- buy-in, rake, or settlement paths.

ALTER TABLE "Club" ADD COLUMN "notice" TEXT NOT NULL DEFAULT '';

ALTER TABLE "ClubMember" ADD COLUMN "creditCents" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "ClubMember" ADD COLUMN "creditUnlimited" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ClubMember"
  ADD CONSTRAINT "club_member_credit_cents_nonneg_ck" CHECK ("creditCents" >= 0);

-- Owner and Manager (MASTER) display Unlimited credit. Players and agents
-- stay numeric (agents at 0 until a grant). This does not move chips.
UPDATE "ClubMember"
   SET "creditUnlimited" = true
 WHERE "role" IN ('OWNER', 'MASTER');

ALTER TABLE "poker_tables" ADD COLUMN "pinned" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "poker_tables" ADD COLUMN "minVpip" INTEGER;
ALTER TABLE "poker_tables" ADD COLUMN "variant" TEXT NOT NULL DEFAULT '';
ALTER TABLE "poker_tables" ADD COLUMN "sessionEndsAt" TIMESTAMP(3);

CREATE TABLE "app_secrets" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_secrets_pkey" PRIMARY KEY ("key")
);
