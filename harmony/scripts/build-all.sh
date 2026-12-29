#!/usr/bin/env bash
# Full MVP build: Vite shells -> Rust bridge (.so + d.ts) -> HAP (unsigned debug).
# Usage: bash harmony/scripts/build-all.sh [debug|release]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE="${1:-debug}"
DEVECO_SDK_HOME="${DEVECO_SDK_HOME:-/Applications/DevEco-Studio.app/Contents/sdk}"
export DEVECO_SDK_HOME
export OHOS_NDK_HOME="${OHOS_NDK_HOME:-$DEVECO_SDK_HOME/default/openharmony}"
export JAVA_HOME="${JAVA_HOME:-/Applications/DevEco-Studio.app/Contents/jbr/Contents/Home}"
export PATH="/Applications/DevEco-Studio.app/Contents/tools/ohpm/bin:/Applications/DevEco-Studio.app/Contents/tools/hvigor/bin:$PATH"

bash "$ROOT/scripts/build-web.sh"
bash "$ROOT/scripts/build-bridge.sh"

cd "$ROOT"
ohpm install --all
hvigorw assembleHap --mode module -p product=default -p module=entry@default -p buildMode="$MODE" --no-daemon
ls -la "$ROOT/entry/build/default/outputs/default/"
