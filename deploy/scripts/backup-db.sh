#!/bin/sh
# Dump of the stack's PostgreSQL (custom format, compressed) plus its SHA-256. Run from the
# repository root while the stack is up:   sh deploy/scripts/backup-db.sh <backup_dir>
# Read-only for the database (pg_dump takes a consistent snapshot; the application keeps running).
# Restore = into an EMPTY database of the same or a newer PostgreSQL major version, see
# docs/server/MIGRATION_RUNBOOK.md ("Restore a dump").
set -eu
dest="${1:?backup folder}"
compose="docker compose -f docker-compose.prod.yml"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="$dest/ocrlab-db-$stamp.dump"
mkdir -p "$dest"
# Credentials stay inside the container (its own POSTGRES_* environment); nothing is printed.
$compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -Z 6 --no-owner --no-privileges' > "$file.partial"
mv "$file.partial" "$file"
(cd "$dest" && sha256sum "${file##*/}") > "$file.sha256"   # name only: checks after copying elsewhere
$compose exec -T postgres pg_restore -l < "$file" > /dev/null   # the archive is readable
echo "backup: $file ($(wc -c < "$file") bytes)"
