#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT_DIR/dist"
OUT_FILE="$OUT_DIR/youtube-ab-tests-connector.zip"
PUBLIC_OUT_DIR="$ROOT_DIR/public/downloads"
PUBLIC_OUT_FILE="$PUBLIC_OUT_DIR/youtube-ab-tests-connector.zip"

mkdir -p "$OUT_DIR"
TEMP_ZIP="$OUT_DIR/connector-$$.zip"
cd "$ROOT_DIR/extension"
zip -qr "$TEMP_ZIP" . -x "*.DS_Store"
unzip -tq "$TEMP_ZIP"
mv "$TEMP_ZIP" "$OUT_FILE"
mkdir -p "$PUBLIC_OUT_DIR"
cp "$OUT_FILE" "$PUBLIC_OUT_FILE"
echo "$OUT_FILE"
