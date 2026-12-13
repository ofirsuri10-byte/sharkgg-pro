-- Sprint 12 (part 1 of 2) — new TransactionLedger movement types for the
-- Owner "infinite counter". Kept in a standalone migration so the labels are
-- committed before any later migration / code references them.

ALTER TYPE "TransactionType" ADD VALUE IF NOT EXISTS 'COUNTER_MINT';
ALTER TYPE "TransactionType" ADD VALUE IF NOT EXISTS 'COUNTER_WITHDRAWAL';
