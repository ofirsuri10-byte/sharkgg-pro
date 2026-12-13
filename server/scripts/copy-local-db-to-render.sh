#!/usr/bin/env bash
# Copy the local dev database (Docker container `shark-pg`) into the Render
# Postgres database, replacing whatever is there. One-off migration helper.
#
#   RENDER_DATABASE_URL='postgresql://…render.com/shark_poker' \
#     npm --prefix server run db:copy-to-render
#
# RENDER_DATABASE_URL = the *External* Database URL from the Render dashboard
# (shark-poker-db → Connect → External). Postgres client tools run inside
# Docker, so nothing needs to be installed on the host.
#
# What it does:
#   1. Backs up the current Render database to server/db-backups/.
#   2. Dumps the full local database (schema + data + _prisma_migrations).
#   3. In ONE transaction on Render: drops the public schema, recreates it and
#      loads the dump. Any error rolls everything back — Render is untouched.
#   4. Nulls out avatar/logo URLs that point at a LAN/localhost dev server
#      (those files live on your laptop, not on Render).
#   5. Compares exact row counts table by table.
#
# Optional env: LOCAL_CONTAINER (shark-pg), LOCAL_DB_USER (postgres),
# LOCAL_DB_NAME (shark_poker), KEEP_LOCAL_UPLOAD_URLS=1, ASSUME_YES=1.
set -euo pipefail

: "${RENDER_DATABASE_URL:?Set RENDER_DATABASE_URL to the External Database URL from Render}"
LOCAL_CONTAINER="${LOCAL_CONTAINER:-shark-pg}"
LOCAL_DB_USER="${LOCAL_DB_USER:-postgres}"
LOCAL_DB_NAME="${LOCAL_DB_NAME:-shark_poker}"
BACKUP_DIR="$(cd "$(dirname "$0")/.." && pwd)/db-backups"
TS="$(date +%Y%m%d-%H%M%S)"

REMOTE_URL="$RENDER_DATABASE_URL"
[[ "$REMOTE_URL" == *sslmode=* ]] || REMOTE_URL+="$([[ "$REMOTE_URL" == *\?* ]] && echo '&' || echo '?')sslmode=require"

log() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }
die() { printf '\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

local_psql() { docker exec -i "$LOCAL_CONTAINER" psql -X -v ON_ERROR_STOP=1 -U "$LOCAL_DB_USER" -d "$LOCAL_DB_NAME" "$@"; }
# Remote tools come from a postgres image matching Render's major version so
# pg_dump never refuses with "server version mismatch".
remote_tool() { docker run --rm -i -e PGURL="$REMOTE_URL" "postgres:${REMOTE_MAJOR:-16}" "$@"; }
remote_psql() { remote_tool sh -c 'exec psql -X -v ON_ERROR_STOP=1 "$PGURL" "$@"' psql "$@"; }

ROW_COUNTS_SQL=$(cat <<'SQL'
SELECT format('SELECT %L AS tbl, count(*) AS n FROM public.%I', tablename, tablename)
FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
\gexec
SQL
)

command -v docker >/dev/null || die "docker not found"
docker inspect -f '{{.State.Running}}' "$LOCAL_CONTAINER" 2>/dev/null | grep -q true \
  || die "local container '$LOCAL_CONTAINER' is not running"

log "Checking connections"
LOCAL_MAJOR=$(local_psql -Atc "SHOW server_version_num" | cut -c1-2)
REMOTE_MAJOR=$(docker run --rm -e PGURL="$REMOTE_URL" postgres:16 sh -c 'psql -X -Atc "SHOW server_version_num" "$PGURL"' | cut -c1-2) \
  || die "cannot connect to Render — use the External Database URL"
echo "local Postgres $LOCAL_MAJOR, Render Postgres $REMOTE_MAJOR"
(( REMOTE_MAJOR >= LOCAL_MAJOR )) || die "Render Postgres ($REMOTE_MAJOR) is older than local ($LOCAL_MAJOR); plain dump may not load"

log "Local row counts"
local_psql -At -F ' ' <<<"$ROW_COUNTS_SQL" | tee /tmp/.shark-local-counts.$$ | column -t

log "Render current row counts (these will be REPLACED)"
remote_psql -At -F ' ' <<<"$ROW_COUNTS_SQL" | column -t || true

mkdir -p "$BACKUP_DIR"
RENDER_BACKUP="$BACKUP_DIR/render-before-import-$TS.sql"
LOCAL_DUMP="$BACKUP_DIR/local-$TS.sql"

log "Backing up Render database -> $RENDER_BACKUP"
remote_tool sh -c 'exec pg_dump --no-owner --no-privileges "$PGURL"' > "$RENDER_BACKUP"

log "Dumping local database -> $LOCAL_DUMP"
docker exec "$LOCAL_CONTAINER" pg_dump -U "$LOCAL_DB_USER" -d "$LOCAL_DB_NAME" \
  --no-owner --no-privileges > "$LOCAL_DUMP"
echo "$(wc -c < "$LOCAL_DUMP" | tr -d ' ') bytes"

if [[ "${ASSUME_YES:-}" != 1 ]]; then
  printf '\nThis WIPES the Render database and replaces it with your local data.\nType "yes" to continue: '
  read -r answer </dev/tty
  [[ "$answer" == yes ]] || die "aborted — nothing changed on Render"
fi

log "Importing into Render (single transaction)"
{
  echo "SET client_min_messages = warning;"
  echo "DROP SCHEMA public CASCADE;"
  echo "CREATE SCHEMA public;"
  cat "$LOCAL_DUMP"
  if [[ "${KEEP_LOCAL_UPLOAD_URLS:-}" != 1 ]]; then
    # Dev uploads were served from the laptop (http://10.x / 192.168.x / localhost);
    # the files aren't on Render, so drop the dead links instead of showing broken images.
    cat <<'SQL'
UPDATE public."Club" SET "logoUri" = NULL
  WHERE "logoUri" ~ '^https?://(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)';
UPDATE public."User" SET "avatarUri" = NULL
  WHERE "avatarUri" ~ '^https?://(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)';
SQL
  fi
} | remote_psql -q --single-transaction >/dev/null

log "Verifying row counts"
remote_psql -At -F ' ' <<<"$ROW_COUNTS_SQL" > /tmp/.shark-remote-counts.$$
if diff -u /tmp/.shark-local-counts.$$ /tmp/.shark-remote-counts.$$; then
  column -t /tmp/.shark-remote-counts.$$
  rm -f /tmp/.shark-*-counts.$$
  log "Done. All tables match. Restart the Render web service so it starts clean."
else
  rm -f /tmp/.shark-*-counts.$$
  die "row counts differ (see diff above). Render backup: $RENDER_BACKUP"
fi
