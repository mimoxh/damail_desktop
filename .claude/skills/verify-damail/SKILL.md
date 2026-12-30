---
name: verify-damail
description: "Verify DaMail community clients end to end across Windows and macOS desktop, Android, iOS, and HarmonyOS: launch an isolated instance, run the doctor probe, drive real user paths, capture evidence, and clean up safely without killing by process name."
---

# Verify DaMail (Desktop + Mobile + HarmonyOS)

Use this skill whenever you need to prove that a DaMail build actually works for a user: after adapting upstream `gopkg-dev/damail` (this repo targets **v0.8.0**, `server/` and `web/` stay byte-identical to upstream), after packaging a release, or before merging a `desktop` branch change. It is written for an agent that has never seen the app: every command below is runnable from the repository root and every path is real.

Repository facts this skill depends on (v0.8.0, branch `mimoxh/adapt-v0.8.0`):

- **Desktop** (`desktop/`, Tauri v2 + Rust + embedded React shell): Windows x64 supports **Standalone** (bundled Node.js 22.23.5 + portable PostgreSQL 17.9-1, migrations `0000`–`0035`, `migrated-schema` marker = `0035_message_grams`) and **Remote** modes. macOS arm64 (`desktop/src-tauri/tauri.macos.conf.json`) is **Remote only**.
- **Mobile** (`mobile/`, Tauri v2 + Rust): Android (minSdk 24) and iOS (15+) are **Remote only**.
- **HarmonyOS** (`harmony/`, ArkTS + Rust N-API bridge + single web shell): one HAP for phone / tablet / 2in1, **Remote only**.
- **Build hosts**: Windows packaging (NSIS + portable exe) runs on Windows; macOS DMG, Android APK, iOS IPA and HarmonyOS HAP are built on macOS (Xcode + DevEco Studio). A Mac-built Android APK can be installed on a Windows-hosted Android emulator (`adb`).
- **Never trust a green health check alone**: `/healthz` can answer while migrations or the admin setup are still incomplete. Ready means usable.

## Launch

### Shared rules (all platforms)

1. **Isolate every run.** Never drive the user's real data directory or a running instance you did not start.
   - Desktop: set `DAMAIL_DESKTOP_DATA_DIR` to an absolute local path (Windows rejects UNC paths, relative paths and `..`; macOS/Linux use an absolute path). It redirects `desktop-config.json`, `cookies.dpapi` (Windows) / `cookies.dat` (macOS), `webview2/` (Windows WebView2 user data), `oauth-pending-cleanup.json` and `standalone/` (`pgdata`, `data`, `logs`, `master.pid`, `master_key.dpapi`, `pg_pass.dpapi`, `migrated-schema`).
   - Android/iOS/HarmonyOS: use a dedicated emulator/simulator or clear the app data before the run (commands below).
2. **Desktop is single-instance per app identifier** (`app.damail.desktop.community`) **even with different data dirs**:
   - Windows: a second `damail-desktop.exe` launch only focuses the first window (named mutex). Check first with `Get-Process -Name damail-desktop -ErrorAction SilentlyContinue`; if an instance is running, stop it with the Cleanup recipe before launching an isolated run.
   - macOS: `tauri-plugin-single-instance` listens on `/tmp/app.damail.desktop.community_si.sock`. If that socket exists and an instance is running, quit it first (`osascript -e 'tell application "DaMail Desktop" to quit'` or menu-bar Quit). Remove the socket file only when no process is listening.
3. **Preseed the desktop config for deterministic startup** (`<DATA>/desktop-config.json`) instead of clicking through mode selection:
   ```json
   {
     "schemaVersion": 1,
     "mode": "standalone",
     "standalone": { "port": 18787, "dataDir": null },
     "shortcuts": { "enabled": false },
     "autostart": false,
     "startMinimized": true,
     "closeBehavior": "exit"
   }
   ```
   Pick a free port between 1024 and 65535 on `127.0.0.1`. `shortcuts.enabled=false` avoids grabbing `Alt+Shift+M`; `autostart=false` avoids touching the HKCU Run key on Windows; `closeBehavior: "exit"` makes closing the window actually stop the app. `mode: "remote"` starts in remote mode instead. `standalone.dataDir` (optional) points the engine data at a different folder than `<DATA>/standalone`.
4. **`login-limit` (v0.8.0)**: `/api/auth/login` allows **10 failed attempts per IP per 10 minutes** (and 30 per account); after that it returns **429** until the window passes. Use the correct password once, never retry a 401 in a loop, and remember a standalone restart clears the in-memory counter. `/api/auth/setup` and `/api/auth/login` take `{"username","password"}` (password >= 8 chars on setup) and return `Set-Cookie: dm_session=...`.
5. **Session-auth non-GET requests need `x-damail: 1`**: a `dm_session` cookie session is rejected with `403 {"error":"missing x-damail header"}` on POST/PUT/DELETE (this includes `POST /mcp`) unless the header `x-damail: 1` is present. API keys (`Authorization: Bearer dm_...`) do not need it.
6. **Evidence directory (never deleted by cleanup)**: `.verify-evidence/<UTC YYYYMMDD-HHmmss>-<platform>-<scenario>/` under the repository root (gitignored). Create it before launching and write every artifact there.
7. **Do not reuse user state**: do not enable autostart, do not write `%APPDATA%\app.damail.desktop.community` (no `DAMAIL_DESKTOP_DATA_DIR`), do not overwrite `%APPDATA%` desktop profiles, and never touch `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` / mailto registrations unless the test installed the app and records its own restore steps.

### Windows Desktop (Standalone + Remote)

Prerequisites: Windows 10/11 x64, Microsoft Edge WebView2 (Win11 has it; check `Get-ChildItem "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"`), Node.js 22+, pnpm 12.6+, Rust MSVC toolchain.

Build (only when artifacts are missing; requires network for the SHA256-pinned Node 22.23.5 / PostgreSQL 17.9-1 downloads on first run):

```powershell
pnpm install
pnpm --dir desktop install
pnpm run desktop:build
# -> desktop/src-tauri/target/release/damail-desktop.exe   (portable exe; sibling target/release/standalone/ = local engine runtime)
# -> desktop/src-tauri/target/release/bundle/nsis/DaMail Desktop_0.8.0_x64-setup.exe
```

Release assets use the same binaries: `DaMail-Desktop_0.8.0_x64.exe` (portable exe, **remote only** unless a `standalone\` folder sits beside it) and `DaMail.Desktop_0.8.0_x64-setup.exe` (NSIS `currentUser` installer that installs the exe plus the `standalone\` runtime next to it; `$INSTDIR` is the per-user folder chosen by the installer).

Launch (Standalone, isolated, empty data dir or a copied v0.7.0 fixture):

```powershell
$run   = Get-Date -Format 'yyyyMMdd-HHmmss'
$ev    = Join-Path (Get-Location) ".verify-evidence/$run-windows-standalone"
New-Item -ItemType Directory -Force $ev | Out-Null
$data  = Join-Path $env:TEMP "damail-verify-$run"
New-Item -ItemType Directory -Force $data | Out-Null
# seed desktop-config.json (see shared rules #3), e.g. mode=standalone, port=18787, shortcuts.enabled=false
$env:DAMAIL_DESKTOP_DATA_DIR = $data
$exe = Resolve-Path "desktop/src-tauri/target/release/damail-desktop.exe"   # or the installed damail-desktop.exe
$proc = Start-Process -FilePath $exe -PassThru                               # record $proc.Id for Cleanup
```

Ready when **all** of these hold:
- `GET http://127.0.0.1:<standalone.port>/healthz` returns `200 {"ok":true}`;
- `GET http://127.0.0.1:<standalone.port>/api/auth/status` returns `200` JSON with `needsSetup` and `user` (`{"needsSetup":true,"user":null}` on a fresh data dir);
- `<data>\standalone\migrated-schema` equals `0035_message_grams` (fresh boot: up to 180 s; warm boot: 60 s; after upgrading existing v0.7.0 data: up to 30 min, `UpgradingData` state, marker starts as `0033_removed_messages`);
- the window (`DaMail Desktop`) is visible and interactive (or use the helper `doctor` check).

Upgrade path (v0.7.0 data → v0.8.0): put a copy of an existing v0.7.0 data directory (one with `standalone\pgdata`, `standalone\migrated-schema` = `0033_removed_messages`, DPAPI files and `desktop-config.json` `mode: "standalone"`) at `$data`, keep the original sample untouched, then start the v0.8.0 exe. The engine detects `bundled journal tag (0035_message_grams) != marker (0033_removed_messages)`, shows `UpgradingData`, applies `0034_unsubscribe_draft` + `0035_message_grams`, writes `0035_message_grams`, and starts the background CJK short-term index backfill (`[search] 补建了 N 封邮件的短词索引` in `standalone\logs\server.log`).

Remote mode (Windows / macOS): seed `"mode":"remote"` or use the auth page. The app opens a loopback gateway on `127.0.0.1:<gatewayPort>` (default `43871`, persisted in `desktop-config.json`, falls back to an ephemeral port if busy) that reverse-proxies `/api/*`, `/healthz`, `/mcp` to the active server with a one-time bootstrap cookie. Start a disposable DaMail server (e.g. upstream `docker compose up -d` on `127.0.0.1:55434`/`8787`, or the repo server + PostgreSQL 17) and point the client at it; **do not** point verification runs at the user's real server profiles.

Important Windows constraint: **WebView2 CDP is not available in release builds**. `wry` 0.58.2 always sets `AdditionalBrowserArguments` (default `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`), which overrides `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`; `tauri.conf.json` has no `additionalBrowserArgs`; the `devtools` cargo feature is off. Drive through UI Automation / Orca computer-use (screenshots + accessibility tree) and direct `127.0.0.1` HTTP instead. Debug builds (`pnpm run desktop:dev`, Vite on `127.0.0.1:1420`) expose DevTools with F12 only.

Teardown: see Cleanup (always `<exe> --shutdown-engine` with `DAMAIL_DESKTOP_DATA_DIR` set).

### macOS Desktop (Remote only)

Build on macOS: `pnpm install && pnpm --dir desktop install && pnpm --dir desktop run build:macos` (ad-hoc signed, `signingIdentity: "-"`; targets `app` + `dmg`, macOS 13+ arm64). Release asset: `DaMail.Desktop_0.8.0_aarch64.dmg`. The macOS bundle intentionally excludes Windows standalone resources (`bundle.resources` is `[]` in `tauri.macos.conf.json`), so there is no local engine and `standalone` mode is normalized to `remote`.

Before an isolated launch, quit any running `DaMail Desktop` (single-instance socket `/tmp/app.damail.desktop.community_si.sock`). Launch the binary directly so the environment variable is passed (Gatekeeper: if the app was downloaded, `xattr -cr "/Applications/DaMail Desktop.app"` once):

```bash
RUN=$(date -u +%Y%m%d-%H%M%S)
EV="$PWD/.verify-evidence/$RUN-macos-remote"; mkdir -p "$EV"
DATA="$PWD/.verify-data/macos-$RUN"; mkdir -p "$DATA"
DAMAIL_DESKTOP_DATA_DIR="$DATA" "/Applications/DaMail Desktop.app/Contents/MacOS/damail-desktop" >"$EV/app.stdout.log" 2>&1 &
APP_PID=$!
```

Ready when the window shows the DaMail auth screen, `<DATA>/desktop-config.json` exists, and the test server answers `curl -fsS http://127.0.0.1:<port>/healthz`. The gateway (default `127.0.0.1:43871`) proxies `/mcp` and `/api/*` to the remote server. No CDP in WKWebView — drive with Orca computer-use / macOS Accessibility and direct HTTP to the server.

### Android (built on macOS, runs on macOS or Windows emulator)

Build on macOS (this Windows host has Android SDK platform-tools/emulator/AVDs but **no NDK, no JDK, no android Rust target**, so build on the Mac):

```bash
pnpm --dir mobile install
pnpm --dir mobile run init:android      # first time only (tauri android init + patch-android-project.mjs)
pnpm --dir mobile run build:android     # -> mobile/src-tauri/gen/android/app/build/outputs/apk/.../*.apk
# release/universal variant: pnpm --dir mobile exec tauri android build --apk --release --target aarch64 (or universal APK)
```

Run on a Windows or macOS emulator (`adb` only, from Windows PowerShell or bash):

```powershell
adb devices                                   # pick a dedicated disposable AVD serial, e.g. emulator-5554
adb -s <serial> install -r <path>\DaMail.apk
adb -s <serial> shell pm clear app.damail.mobile.community
adb -s <serial> shell monkey -p app.damail.mobile.community -c android.intent.category.LAUNCHER 1
```

Ready when the DaMail auth screen is on screen (`adb exec-out screencap -p > "$EV/ready.png"`; `adb exec-out uiautomator dump /dev/tty` shows the server URL field / login text). Remote only: enter a reachable test server URL and login. Drive with `uiautomator dump` + `adb shell input tap x y` / `adb shell input text ...`, screenshots via `adb exec-out screencap -p`, logs via `adb logcat -d --pid=<pid of app.damail.mobile.community>`. Isolate with one emulator per run; `pm clear` or reinstall between runs.

### iOS (built and run on macOS Simulator only)

Build on macOS with Xcode: `pnpm --dir mobile install && pnpm --dir mobile run init:ios && pnpm --dir mobile exec tauri ios build --debug --target aarch64-sim` (unsigned release IPA: `pnpm --dir mobile exec tauri ios build --release --target aarch64`; asset `DaMail_0.8.0_ios-arm64-unsigned.ipa`, remote only, no APNs). Simulator run:

```bash
xcrun simctl boot "<iPhone 16 / 17 device name>" || true
open -a Simulator
xcrun simctl install booted <path-to-DaMail.app>
xcrun simctl launch booted app.damail.mobile.community
xcrun simctl io booted screenshot "$EV/ios-ready.png"
```

Ready when the auth screen is visible and the test server answers `/healthz`. Drive with Orca computer-use / macOS Accessibility (or `xcrun simctl openurl booted ...`); evidence screenshots via `xcrun simctl io booted screenshot`; logs via `xcrun simctl spawn booted log stream --predicate 'process == "DaMail"'` (or `log show`). Remote only; re-signing is required for physical devices.

### HarmonyOS (built on macOS DevEco + emulator)

Build on macOS (DevEco Studio 26.0.1, `ohrs`, `hvigor`, `ohpm`; see `harmony/README.md`):

```bash
bash harmony/scripts/build-all.sh release   # -> harmony/entry/build/default/outputs/default/entry-default-unsigned.hap
```

Run on the emulator (phone `"Mate 90 Pro"` or 2in1 `"MateBook Pro"`):

```bash
/Applications/DevEco-Studio.app/Contents/tools/emulator/Emulator -start "Mate 90 Pro"
hdc list targets                                   # wait for 127.0.0.1:5555
hdc install harmony/entry/build/default/outputs/default/entry-default-unsigned.hap
node harmony/mock-server/server.mjs --port 8787 &  # local mock upstream, account demo / demo123
hdc rport tcp:8787 tcp:8787
hdc shell aa start -a EntryAbility -b com.damail.harmony.probe
```

In the app enter server `http://10.0.2.2:8787` (or `http://127.0.0.1:8787` via `hdc rport`) and login `demo` / `demo123`. Ready when the mail list loads and the hidden self-check page `/__probe/` reaches `5/5` (`window.__dmProbeState`). Debug HAP opens ArkWeb DevTools (`hdc shell pidof com.damail.harmony.probe`; `hdc fport tcp:9222 localabstract:webview_devtools_remote_<pid>`; `curl http://127.0.0.1:9222/json`); release HAP does not. Logs: `hdc shell hilog -x | grep -E 'DamailHarmony|PROBE_SUMMARY'`; screenshots: `hdc shell snapshot_display -f /data/local/tmp/x.jpeg && hdc file recv /data/local/tmp/x.jpeg "$EV/ready.jpeg"`. On 2in1 also verify desktop layout, title-bar drag and double-click maximize; on phone verify the 5-tab mobile layout and notification actions (`NOTIFICATION_PUBLISHED`, `NOTIFICATION_ACTION_RECEIVED`, `NOTIFICATION_COPY_OTP_CLIPBOARD_OK`, `NOTIFICATION_MARK_READ_OK`).

## Doctor

Run this read-only check first whenever anything looks off, and before trusting a Drive result. It never writes to the instance.

- Windows/macOS/Linux standalone engine (or any reachable DaMail server):

```bash
node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs doctor \
  --url http://127.0.0.1:18787 \
  --data-dir "<DATA>" \
  --runtime-dir "<standalone runtime dir>" \
  --expect-version 0.8.0 \
  --expect-migration 0035_message_grams
```

What it checks: `/healthz` must be `200 {"ok":true}`; `/api/auth/status` must be `200` JSON with boolean `needsSetup` and `user`; when `--data-dir` is given it reports `desktop-config.json` (`mode`, `standalone.port`, `gatewayPort`), `standalone/migrated-schema`, `standalone/server.pid`; when `--runtime-dir` is given it reads `server/index.js` and compares the embedded `__DAMAIL_BUILD__` version (`0.8.0`) with `--expect-version`; `--expect-migration` compares the marker. Exit code `0` = worth driving, `1` = unhealthy (prints the failing checks).

- Expected answers: a fresh standalone dir shows `needsSetup: true`, `user: null`, marker `0035_message_grams`; a v0.7.0 fixture before the upgrade shows marker `0033_removed_messages` (then Doctor should use `--expect-migration 0033_removed_messages`); after upgrade it becomes `0035_message_grams`. A server in `remote` mode with no upstream returns `{"needsSetup":false,"user":null,"desktopNoServer":true}` from `/api/auth/status` via the gateway but the direct server `/api/auth/status` is authoritative.
- On failure inspect `<DATA>/standalone/logs/server.log` and `postgres.log` for codes such as `[dm:standalone_port_conflict|<port>]`, `[dm:standalone_server_ready_timeout|<secs>|<port>]`, `[dm:standalone_pg_start_failed|...]`, `[dm:standalone_runtime_missing|...]`; the engine keeps a 300-line redacted ring buffer shown in “服务连接 → 本机服务”.
- Android: `adb -s <serial> shell pidof app.damail.mobile.community` non-empty + `curl -fsS http://<host>:<server-port>/healthz`; iOS: `xcrun simctl list devices | grep Booted` + `/healthz`; HarmonyOS: `hdc shell pidof com.damail.harmony.probe` + `/healthz`. Auth validity is proven by `/api/auth/status` returning `user` non-null once logged in.

## Drive

Harness per platform: **verify-damail-helper** (HTTP/MCP/cleanup, all OS) + **Orca computer-use / UIA / adb / simctl / hdc** for UI interaction. Prefer stable accessible names over coordinates.

### HTTP/MCP helper recipes (work for any platform against a reachable server URL)

```bash
HELPER=".agents/skills/verify-damail/scripts/verify-damail-helper.mjs"

# 1. First-run admin setup (fresh data dir), capturing the dm_session cookie:
node "$HELPER" setup --url http://127.0.0.1:18787 --username admin --password 'Passw0rd!demo' \
  --cookie-jar "$EV/session.json"

# 2. Or login when the user already exists (10 wrong attempts / 10 min / IP => 429):
node "$HELPER" login --url http://127.0.0.1:18787 --username admin --password 'Passw0rd!demo' \
  --cookie-jar "$EV/session.json"

# 3. MCP Streamable HTTP: initialize + tools/list + tools/call get_capabilities
node "$HELPER" mcp-probe --url http://127.0.0.1:18787 --cookie-jar "$EV/session.json" \
  --expect-version 0.8.0 --expect-tool wait_for_email --out-dir "$EV/mcp"
```

`mcp-probe` sends `POST /mcp` with `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `x-damail: 1` and the `Cookie: dm_session=...` header, handles both JSON and SSE replies, asserts `initialize.result.serverInfo.version` and `tools/call get_capabilities` `version` equal `0.8.0`, checks the expected tool names (`wait_for_email`, `get_capabilities`), and writes `initialize.json`, `tools-list.json`, `get-capabilities.json`, `summary.json`. For API-key auth replace the cookie jar with `-H "Authorization: Bearer dm_..."` via curl instead (no `x-damail` needed).

### Windows Desktop UI drive (Standalone + Remote)

- Launch as in Launch; do not race the UI: wait for Doctor to pass and the window title `DaMail Desktop`.
- Use Orca computer-use (`orca computer` / UIA) or PowerShell UI Automation to read the WebView2 accessibility tree and act on **accessible names** (Chinese / English UI):
  - Auth page: mode toggle labels `远程服务器` / `Remote Server` and `本机服务` / `Local Service`; local-service button `启动本机服务` / `Start Local Service`; first-run heading shows `首次初始化` / `First-run setup`; inputs are the username and password fields (`placeholder`s from i18n); submit calls `POST /api/auth/setup` or `/api/auth/login`.
  - Connection page `/settings/connection`: `本机服务` / `Local Service` card with `启动` / `Start`, `重启` / `Restart`, `停止` / `Stop`, `切换至本机` / `Use Local`, port input with `保存并重启` / `Save & Restart`, `MCP 地址` (`http://127.0.0.1:<port>/mcp`), `数据与主密钥` (`导入主密钥`, `打开数据目录`).
  - Window controls in the custom title bar: `aria-label` `最小化` / `Minimize`, `最大化`/`还原` (`Maximize`/`Restore`), `关闭` / `Close`.
- First-run journey (mapped in `features/first-run-auth.md`): launch with empty data dir + seeded standalone config → auth page shows `本机服务` + `首次初始化` → type username/password → submit → lands on the inbox; confirm via `doctor` (`user` non-null), a screenshot, and `GET /api/auth/status`.
- Standalone journeys (mapped in `features/standalone-engine.md`): start/stop/restart, change port (PG port auto-picks around `55432`), check `<standalone.port>` responds on `127.0.0.1` only, `migrated-schema` and `server.log`, MCP probe above.
- Remote journeys (mapped in `features/remote-server.md`): auth page `远程服务器` → enter test server URL (`http://127.0.0.1:<port>` or LAN) → probe → login → inbox; switching profiles must isolate cookies per server origin.
- Do not attempt WebView2 CDP (unavailable in release, see Launch); debug `pnpm run desktop:dev` allows F12 DevTools manually.

### macOS Desktop UI drive
Remote only. Launch the bundle binary with `DAMAIL_DESKTOP_DATA_DIR` as in Launch; drive with Orca computer-use / Accessibility on the same accessible names; verify the login → inbox path against a test server and capture screenshots with `screencapture -x "$EV/..."` or computer-use. Confirm `desktop-config.json` under `$DATA` and, for server-side proof, direct HTTP calls to the test server.

### Android UI drive
Use `adb exec-out uiautomator dump /dev/tty` to locate nodes by `text` / `content-desc` (Chinese / English UI copy), then `adb shell input tap <x> <y>` and `adb shell input text '...'` (escape spaces as `%s`). Screenshots `adb exec-out screencap -p > "$EV/step.png"`. Verify server URL field accepts the test server, login lands on the mail list (5-tab shell), a thread opens, attachment handling works (v0.7.0 uses loopback bootstrap + in-app browser). Logs `adb logcat -d --pid=$(adb shell pidof -s app.damail.mobile.community)`.

### iOS Simulator drive
`xcrun simctl io booted screenshot "$EV/step.png"` for evidence; Orca computer-use for taps/typing on the Simulator window; `xcrun simctl openurl booted <url>` for deep links. Local notifications only (no APNs); local notifications only work while the app is running.

### HarmonyOS drive
`hdc` commands from Launch. Use the hidden self-check `/__probe/` (5 assertions, `window.__dmProbeState`) as the machine-readable acceptance gate; debug HAP can attach ArkWeb DevTools over CDP (`curl http://127.0.0.1:9222/json` → webSocketDebuggerUrl) for DOM-driving, release HAP cannot. For notifications check hilog markers and the notification shade via emulator UI (computer-use). Phone/tablet: mobile 5-tab shell; 2in1: desktop shell with immersive title bar (drag anywhere blank, double-click to maximize/restore).

## Evidence

Every proof goes under `.verify-evidence/<UTC YYYYMMDD-HHmmss>-<platform>-<scenario>/` (gitignored; cleanup must never delete it). Typical artifacts:

- `report.json` — run metadata (commit `git rev-parse --short HEAD`, upstream `v0.8.0`, platform, helper commands, pass/fail per check, timestamps) and every command's exit code.
- `screenshots/` — Windows/macOS computer-use captures, `adb exec-out screencap -p`, `xcrun simctl io booted screenshot`, HarmonyOS `snapshot_display` + `hdc file recv`.
- `uia/` — Windows UIA tree snapshots (`uiautomator dump` XML for Android; ARIA/Accessibility excerpts for macOS/iOS).
- `http/` and `mcp/` — raw `/healthz`, `/api/auth/status`, setup/login response bodies (redact password values), and `mcp-probe` outputs (`initialize.json`, `tools-list.json`, `get-capabilities.json`, `summary.json`). The MCP `get_capabilities` must show `"version":"0.8.0"` and `tools-list.json` must list `wait_for_email` and `get_capabilities`.
- `data/` — copies of `desktop-config.json` (redact nothing secret; it has no secrets), `standalone/migrated-schema` (before/after upgrade), `standalone/server.pid`, `standalone/manifest.json` (from the runtime dir, with hashes). **Never copy `master_key.dpapi`, `pg_pass.dpapi`, `cookies.dpapi`, `cookies.dat`, or `webview2/` contents** — only record their existence/size.
- `logs/` — `standalone/logs/server.log` and `postgres.log` snapshots (look for `[db] 迁移完成`, `[http] DaMail 已启动`, `[search] 补建了 N 封邮件的短词索引`, `[search] 补齐了 N 封长邮件的搜索全文`); Android logcat slice; HarmonyOS hilog slice (`PROBE_SUMMARY`, `NOTIFICATION_PUBLISHED`, ...).
- `build/` — `Get-FileHash` / `sha256sum` outputs for the installer/portable exe/APK/IPA/HAP/DMG under test.

Proof standards: exercise the real user path (UI action or documented HTTP endpoint), capture **the action and the resulting state**, and verify side effects (files written, marker updated, MCP version/tool list, DB effects via logs/API) alongside what is visible. Mocks are allowed only where a production boundary already isolates the external system (e.g. `harmony/mock-server/server.mjs` as the remote DaMail server, Greenmail/SMTP test server for mail sync). When using a dry-run or mock, record what it actually skipped. For `login-limit`, never probe the lockout by deliberately failing 10 logins against a shared instance.

## Cleanup

Never kill by process name (`Stop-Process -Name node`, `taskkill /IM node.exe`, `pkill node`, `killall postgres` are forbidden). Kill only processes this run started, and never delete the evidence directory.

### Windows Desktop
```powershell
node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs cleanup `
  --exe $exe --data-dir $data --app-pid $proc.Id --runtime-root "<standalone runtime dir>"
```
What `cleanup` does, in order:
1. Runs `<exe> --shutdown-engine` with `DAMAIL_DESKTOP_DATA_DIR=<data>` (headless, no single-instance lock; stops the run's Node server via `server.pid` + image-path check, `pg_ctl stop -m fast`, then a path-scoped Win32 sweep of `node.exe`/`postgres.exe` strictly inside the runtime/install roots). Exit code must be `0`.
2. If `--app-pid` is given, verifies via `Win32_Process` that this PID's `ExecutablePath` equals `--exe` before `Stop-Process -Id <pid>`; otherwise it refuses and reports a problem. Never stops any other PID.
3. Scans leftovers path-scoped: `node.exe`/`postgres.exe` whose `ExecutablePath` is under the exe directory/runtime root, and `msedgewebview2.exe` whose `CommandLine` contains `--user-data-dir=<data>\webview2`. Reports them and exits `1` if any remain (it does not kill them).

Then remove the scratch data dir `$data` (`Remove-Item -Recurse -Force`) only after you confirmed cleanup succeeded; leave `$ev` intact. Re-verify: `Test-Path "$ev/..."` still true, `Get-Process -Name damail-desktop -ErrorAction SilentlyContinue` empty, and `cleanup` reported `ok: true`.

If the app was launched without recording its PID, find it with `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $exe }` (path match, not name) and pass `--app-pid`.

### macOS Desktop
`osascript -e 'tell application "DaMail Desktop" to quit'` (or `kill <APP_PID>` for the PID you recorded). Confirm `/tmp/app.damail.desktop.community_si.sock` is gone (or that no `lsof -U | grep _si.sock` listener remains; a stale socket may be removed only when no process is listening). Remove the scratch data dir; keep evidence.

### Android
`adb -s <serial> shell am force-stop app.damail.mobile.community`; if this run created the emulator, `adb -s <serial> emu kill`; `adb -s <serial> uninstall app.damail.mobile.community` only if the run installed it. Never kill `qemu-system-*`/`emulator` processes by name unless you started that AVD.

### iOS
`xcrun simctl terminate booted app.damail.mobile.community`; `xcrun simctl shutdown <device>` only if this run booted it. Keep `$EV`.

### HarmonyOS
`hdc shell aa force-stop com.damail.harmony.probe`; `hdc uninstall com.damail.harmony.probe` only if installed by this run; `hdc fport rm tcp:9222 tcp:9222` / `hdc rport rm tcp:8787 tcp:8787` if added; stop the recorded `harmony/mock-server/server.mjs` PID (not any other node process).

## Helpers

All helper paths are relative to the repository root; both skill copies (`.agents/skills/verify-damail/` and `.claude/skills/verify-damail/`) are byte-identical.

- `scripts/verify-damail-sync.mjs` — keep the two skill copies in lockstep (Windows clones have no symlinks):
  ```bash
  node scripts/verify-damail-sync.mjs --check   # exits non-zero on any byte drift / missing / extra file / invalid SKILL.md YAML frontmatter
  node scripts/verify-damail-sync.mjs --sync    # mirror .agents/skills/verify-damail -> .claude/skills/verify-damail, then verify
  ```
- `.agents/skills/verify-damail/scripts/verify-damail-helper.mjs` — `doctor`, `setup`, `login`, `mcp-probe`, `cleanup`; run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs --help` for options. Shown with exact invocations in Doctor / Drive / Cleanup above.
- `harmony/mock-server/server.mjs` — zero-dependency mock DaMail upstream (`--port 8787`, account `demo` / `demo123`) used by HarmonyOS verification and useful as a remote target for desktop/mobile remote-mode checks (`MockServer` in `harmony/rust_bridge/src/mock_upstream.rs` mirrors its routes).
- Unit-level checks that back this skill: `pnpm --dir desktop run test` (TS + Rust), `cargo test --manifest-path crates/damail-core/Cargo.toml --lib`, `node scripts/verify-damail-sync.mjs --check`.
- Maintenance loop: run `/maintain-verification-skill` (or update `features/` manually) when a user-facing route, label, or required precondition changes; keep the feature map honest rather than weakening a journey.
