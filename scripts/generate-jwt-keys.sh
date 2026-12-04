#!/usr/bin/env bash
# Generates the RS256 key pair used to sign access tokens (NFR-04).
# Keys go to ./secrets (git-ignored). Never commit them.
set -euo pipefail
DIR="${1:-./secrets}"
mkdir -p "$DIR"
if [[ -f "$DIR/jwt-private.pem" ]]; then
  echo "Refusing to overwrite $DIR/jwt-private.pem (delete it first to rotate)." >&2
  exit 1
fi
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$DIR/jwt-private.pem"
openssl rsa -in "$DIR/jwt-private.pem" -pubout -out "$DIR/jwt-public.pem"
chmod 600 "$DIR/jwt-private.pem"
echo "Wrote $DIR/jwt-private.pem and $DIR/jwt-public.pem"
