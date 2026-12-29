#!/usr/bin/env bash
# Build harmony/rust_bridge for aarch64-unknown-linux-ohos with ohrs and sync artifacts into entry/.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVECO_SDK_HOME="${DEVECO_SDK_HOME:-/Applications/DevEco-Studio.app/Contents/sdk}"
export OHOS_NDK_HOME="${OHOS_NDK_HOME:-$DEVECO_SDK_HOME/default/openharmony}"

cd "$ROOT/rust_bridge"
ohrs build --release -a arm64

mkdir -p "$ROOT/entry/libs/arm64-v8a" "$ROOT/entry/src/main/cpp/types/libdamail_bridge"
cp dist/arm64-v8a/libdamail_bridge.so "$ROOT/entry/libs/arm64-v8a/libdamail_bridge.so"
cp dist/index.d.ts "$ROOT/entry/src/main/cpp/types/libdamail_bridge/index.d.ts"

echo "synced:"
ls -l "$ROOT/entry/libs/arm64-v8a/libdamail_bridge.so"
shasum -a 256 "$ROOT/entry/libs/arm64-v8a/libdamail_bridge.so"
