#!/usr/bin/env bash
# Host cron (01:00 Asia/Kolkata): back up PostgreSQL and the MinIO bucket.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
: "${BACKUP_DIR:?Set BACKUP_DIR to the second-disk backup directory}"
: "${OFFSITE_BACKUP_DIR:?Set OFFSITE_BACKUP_DIR to a mounted off-site backup directory}"
test -d "$BACKUP_DIR"
test -d "$OFFSITE_BACKUP_DIR"
backup_dir=$(cd "$BACKUP_DIR" && pwd -P)
offsite_dir=$(cd "$OFFSITE_BACKUP_DIR" && pwd -P)
if [[ "$backup_dir" = "$offsite_dir" ]]; then
  echo "Backup and off-site destinations must be distinct" >&2
  exit 2
fi
stamp=$(TZ=Asia/Kolkata date +%Y-%m-%dT%H%M%S)
month=${stamp:0:7}
lock="$backup_dir/.backup-lock"
mkdir "$lock"
stage=
offsite_stage=
cleanup() {
  if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
  if [[ -n "$offsite_stage" ]]; then rm -rf -- "$offsite_stage"; fi
  rmdir "$lock"
}
trap cleanup EXIT

stage=$(mktemp -d "$backup_dir/.staging.XXXXXXXX")
offsite_stage=$(mktemp -d "$offsite_dir/.staging.XXXXXXXX")
docker compose exec -T -e BACKUP_DATABASE="${BACKUP_DATABASE:-}" postgres sh -c '
  pg_dump -U "$POSTGRES_USER" -Fc "${BACKUP_DATABASE:-$POSTGRES_DB}"
' > "$stage/postgres.dump"
docker compose exec -T postgres pg_restore --list < "$stage/postgres.dump" > /dev/null
BACKUP_SNAPSHOT_DIR="$stage" docker compose --profile backup run --rm --no-deps minio-backup backup
rsync -a "$stage/" "$offsite_stage/"

publish() {
  local destination=$1 snapshot=$2
  mkdir -p "$destination/daily" "$destination/monthly"
  mv "$snapshot" "$destination/daily/$stamp"
  if [[ ! -e "$destination/monthly/$month" ]]; then
    local monthly_stage
    monthly_stage=$(mktemp -d "$destination/.monthly.XXXXXXXX")
    rsync -a --link-dest="$destination/daily/$stamp" "$destination/daily/$stamp/" "$monthly_stage/"
    mv "$monthly_stage" "$destination/monthly/$month"
  fi

  local -a daily monthly
  shopt -s nullglob
  daily=("$destination"/daily/????-??-??T??????)
  monthly=("$destination"/monthly/????-??)
  while (( ${#daily[@]} > 14 )); do
    rm -rf -- "${daily[0]}"
    daily=("${daily[@]:1}")
  done
  while (( ${#monthly[@]} > 12 )); do
    rm -rf -- "${monthly[0]}"
    monthly=("${monthly[@]:1}")
  done
}
publish "$backup_dir" "$stage"
stage=
publish "$offsite_dir" "$offsite_stage"
offsite_stage=
echo "Backup complete: $stamp"
