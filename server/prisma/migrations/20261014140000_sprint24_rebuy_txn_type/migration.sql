-- Sprint 24: rebuy / top-up ledger type. Kept in its own migration —
-- Postgres can't use a new enum value in the same transaction that adds it.
ALTER TYPE "TransactionType" ADD VALUE 'REBUY';
