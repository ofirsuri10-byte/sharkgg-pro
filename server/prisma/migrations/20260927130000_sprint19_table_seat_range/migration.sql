-- Sprint 19: the Sprint 8 CHECK ("maxPlayers" IN (2, 6, 9)) rejected PLO6
-- 5-max tables at INSERT, surfacing as a 500 after TableService had already
-- accepted them. Exact seat rules (no heads-up, 6/9, PLO6 = 5) now live in
-- TableService only; the DB keeps a sanity range. 2 stays legal here so
-- existing heads-up rows can still be updated (status, soft delete).
ALTER TABLE "poker_tables" DROP CONSTRAINT "poker_tables_max_players_ck";
ALTER TABLE "poker_tables"
  ADD CONSTRAINT "poker_tables_max_players_ck" CHECK ("maxPlayers" BETWEEN 2 AND 9);
