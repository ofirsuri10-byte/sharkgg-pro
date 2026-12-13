-- Sprint 28: store club logo images in Postgres (Render's disk is wiped on deploy).
-- Additive only: one new, empty table. Existing tables and columns are untouched,
-- so this is safe to apply on the live DB with no downtime.

CREATE TABLE "club_logo_images" (
    "clubId" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "club_logo_images_pkey" PRIMARY KEY ("clubId")
);

ALTER TABLE "club_logo_images" ADD CONSTRAINT "club_logo_images_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE CASCADE ON UPDATE CASCADE;
