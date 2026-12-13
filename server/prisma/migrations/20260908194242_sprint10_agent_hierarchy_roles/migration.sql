-- Sprint 10 (mid-sprint) — Agent Network Hierarchy.
--
-- Adds two intermediate club roles between OWNER and AGENT. Both are positioned
-- with `BEFORE 'AGENT'` so the enum's physical sort order matches the authority
-- hierarchy (OWNER > MASTER > SUPER_AGENT > AGENT > PLAYER) — `ORDER BY role`
-- and Prisma's `orderBy: { role: 'asc' }` then sort members by seniority.
--
-- Each statement references only the pre-existing 'AGENT' label, so neither
-- uses a value added earlier in this same transaction.

ALTER TYPE "ClubRole" ADD VALUE IF NOT EXISTS 'MASTER' BEFORE 'AGENT';
ALTER TYPE "ClubRole" ADD VALUE IF NOT EXISTS 'SUPER_AGENT' BEFORE 'AGENT';
