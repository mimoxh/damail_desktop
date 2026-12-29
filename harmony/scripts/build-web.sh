#!/usr/bin/env bash
# Build the HarmonyOS web shells (mobile/src + desktop/src + web/src via Vite) and stage rawfile assets.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RAW="$ROOT/entry/src/main/resources/rawfile/web"

cd "$ROOT/web-shell"
pnpm install
pnpm run build

mkdir -p "$RAW"
rm -rf "$RAW/probe"
cp -R "$ROOT/probe-web" "$RAW/probe"
echo "staged rawfile web shells:"
ls -la "$RAW" "$RAW/mobile" "$RAW/desktop" "$RAW/probe"
