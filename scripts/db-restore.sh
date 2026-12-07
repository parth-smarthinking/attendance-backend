#!/usr/bin/env bash
# Restore a snapshot into a new database and a new private bucket.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${1:?Pass an absolute snapshot directory containing postgres.dump and objects/}"
: "${RESTORE_DATABASE:?Set RESTORE_DATABASE to an unused database name}"
: "${RESTORE_MINIO_BUCKET:?Set RESTORE_MINIO_BUCKET to an unused bucket name}"
test -s "$1/postgres.dump"
test -d "$1/objects"
snapshot=$(cd "$1" && pwd -P)
docker compose exec -T -e RESTORE_DATABASE postgres sh -c '
  set -e
  createdb -U "$POSTGRES_USER" -- "$RESTORE_DATABASE"
  pg_restore -U "$POSTGRES_USER" --exit-on-error --single-transaction -d "$RESTORE_DATABASE"
' < "$snapshot/postgres.dump"
MINIO_BUCKET="$RESTORE_MINIO_BUCKET" BACKUP_SNAPSHOT_DIR="$snapshot" docker compose --profile backup run --rm --no-deps minio-backup restore
echo "Restored new database and private bucket"
