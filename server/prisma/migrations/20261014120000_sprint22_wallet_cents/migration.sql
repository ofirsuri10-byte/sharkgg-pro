-- Sprint 22: the club wallet and every money ledger move from whole chips to
-- integer CENTS (1 chip = 100 cents), matching the poker engine + socket
-- (Sprint 19). Cash-out can now credit a stack like 714.11 exactly instead of
-- flooring it to 714. Columns are renamed with a `Cents` suffix so no code can
-- keep reading them as whole chips by accident, and widened to BIGINT (the
-- largest existing balance ×100 already overflows INT4).
--
-- Every existing row is converted with an exact ×100 — no rounding is
-- possible (integer × integer). Append-only ledgers are rewritten in units
-- only, never in value.

-- ClubMember: the Red Chips balance.
ALTER TABLE "ClubMember" ALTER COLUMN "chips" DROP DEFAULT;
ALTER TABLE "ClubMember" ALTER COLUMN "chips" TYPE BIGINT USING ("chips"::BIGINT * 100);
ALTER TABLE "ClubMember" RENAME COLUMN "chips" TO "chipsCents";
ALTER TABLE "ClubMember" ALTER COLUMN "chipsCents" SET DEFAULT 0;
-- A balance can never go negative (every debit is already a guarded
-- conditional update; this is the second line of defense).
ALTER TABLE "ClubMember"
  ADD CONSTRAINT "club_member_chips_cents_nonneg_ck" CHECK ("chipsCents" >= 0);

-- TransactionLedger: signed movement amount (the non-zero CHECK follows the rename).
ALTER TABLE "TransactionLedger" ALTER COLUMN "amount" TYPE BIGINT USING ("amount"::BIGINT * 100);
ALTER TABLE "TransactionLedger" RENAME COLUMN "amount" TO "amountCents";

-- Ledger: per-hand settlement / rake rows (already BIGINT).
ALTER TABLE "Ledger" ALTER COLUMN "rakeGenerated" DROP DEFAULT;
UPDATE "Ledger" SET "balanceChange" = "balanceChange" * 100, "rakeGenerated" = "rakeGenerated" * 100;
ALTER TABLE "Ledger" RENAME COLUMN "balanceChange" TO "balanceChangeCents";
ALTER TABLE "Ledger" RENAME COLUMN "rakeGenerated" TO "rakeGeneratedCents";
ALTER TABLE "Ledger" ALTER COLUMN "rakeGeneratedCents" SET DEFAULT 0;

-- DepositRequest: requested top-up amount.
ALTER TABLE "DepositRequest" ALTER COLUMN "amount" TYPE BIGINT USING ("amount"::BIGINT * 100);
ALTER TABLE "DepositRequest" RENAME COLUMN "amount" TO "amountCents";

-- AgentSettlement: recorded payouts (already BIGINT; the >= 0 CHECK follows the rename).
ALTER TABLE "AgentSettlement" ALTER COLUMN "downlineRake" DROP DEFAULT;
ALTER TABLE "AgentSettlement" ALTER COLUMN "netProfit" DROP DEFAULT;
UPDATE "AgentSettlement" SET "downlineRake" = "downlineRake" * 100, "netProfit" = "netProfit" * 100;
ALTER TABLE "AgentSettlement" RENAME COLUMN "downlineRake" TO "downlineRakeCents";
ALTER TABLE "AgentSettlement" RENAME COLUMN "netProfit" TO "netProfitCents";
ALTER TABLE "AgentSettlement" ALTER COLUMN "downlineRakeCents" SET DEFAULT 0;
ALTER TABLE "AgentSettlement" ALTER COLUMN "netProfitCents" SET DEFAULT 0;

-- Club: Bad Beat Jackpot pool (the >= 0 CHECK follows the rename).
ALTER TABLE "Club" ALTER COLUMN "badBeatJackpot" DROP DEFAULT;
ALTER TABLE "Club" ALTER COLUMN "badBeatJackpot" TYPE BIGINT USING ("badBeatJackpot"::BIGINT * 100);
ALTER TABLE "Club" RENAME COLUMN "badBeatJackpot" TO "badBeatJackpotCents";
ALTER TABLE "Club" ALTER COLUMN "badBeatJackpotCents" SET DEFAULT 0;
