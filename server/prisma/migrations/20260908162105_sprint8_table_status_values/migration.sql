-- Sprint 8 — Table Creation Flow (part 1 of 2).
--
-- Adds the new table-lifecycle states. This is a standalone migration on
-- purpose: Postgres forbids using a freshly-added enum label in the same
-- transaction that added it, and the next migration sets 'WAITING' as the
-- `status` column default. Splitting the ADD VALUE statements out lets them
-- commit first.
--
-- Legacy labels ('ACTIVE', 'PAUSED') are retained for pre-Sprint-8 rows and
-- the Genesis seed.

ALTER TYPE "TableStatus" ADD VALUE IF NOT EXISTS 'WAITING';
ALTER TYPE "TableStatus" ADD VALUE IF NOT EXISTS 'RUNNING';
