#!/bin/sh
set -eu
config=$(mktemp -d)
trap 'rm -rf -- "$config"' EXIT
mc --config-dir "$config" alias set store http://minio:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null

case "${1:-}" in
  backup)
    mkdir -p /backup/objects
    mc --config-dir "$config" mirror --retry "store/$MINIO_BUCKET" /backup/objects
    ;;
  restore)
    test -d /backup/objects
    mc --config-dir "$config" mb "store/$MINIO_BUCKET"
    mc --config-dir "$config" mirror --retry /backup/objects "store/$MINIO_BUCKET"
    ;;
  *)
    echo "Expected backup or restore" >&2
    exit 2
    ;;
esac
