-- Sprint 22: one definition of the 7 club tiers. The Sprint 17 seed
-- (Level 1 = 50 members, …) disagreed with the product catalog the client
-- shows (Level 1 = 25). The product catalog wins; the client now reads the
-- tiers from `GET /api/clubs/levels` instead of hardcoding them.
--
-- Existing clubs keep their level. A club already above its (new, lower) cap
-- keeps every member — caps are only enforced when a member is added.
UPDATE "club_level_configs" AS c
   SET "name" = v."name",
       "maxMembers" = v."maxMembers",
       "monthlyPriceCents" = v."monthlyPriceCents",
       "updatedAt" = CURRENT_TIMESTAMP
  FROM (VALUES
    (1, 'Level 1 — Starter',      25,     0),
    (2, 'Level 2 — Bronze',       50,  2900),
    (3, 'Level 3 — Silver',      100,  5900),
    (4, 'Level 4 — Gold',        250,  9900),
    (5, 'Level 5 — Platinum',    500, 19900),
    (6, 'Level 6 — Diamond',    1000, 34900),
    (7, 'Level 7 — Enterprise', 5000, 59900)
  ) AS v("level", "name", "maxMembers", "monthlyPriceCents")
 WHERE c."level" = v."level";
