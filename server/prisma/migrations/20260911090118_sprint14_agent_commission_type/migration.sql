-- Sprint 14 — automated agent commission distribution.
-- Sole statement in this migration: Postgres forbids using a freshly-added
-- enum value in the same transaction that added it.
ALTER TYPE "TransactionType" ADD VALUE IF NOT EXISTS 'AGENT_COMMISSION';
