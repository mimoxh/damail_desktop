# Standalone local engine (Windows)

The Windows Desktop client can run the whole DaMail server on the same PC without Docker: a bundled Node.js 22 runtime, a pruned portable PostgreSQL 17 and the upstream server bundle (v0.8.0, migrations `0000`–`0035`) managed from the app. This feature covers starting, stopping, restarting, changing the port, reading the data directory, upgrading v0.7.0 data in place and reaching the local MCP endpoint.

## Sub-features

- `standalone-first-boot` initializes `pgdata` and runs all 35 Drizzle migrations on an empty data dir, then writes the `migrated-schema` marker.
- `standalone-control` starts, stops and restarts the local engine and shows the running port plus the MCP endpoint `http://127.0.0.1:<port>/mcp`.
- `standalone-port` changes the local service port (1024–65535) and restarts; the PostgreSQL port is chosen automatically from `55432`.
- `standalone-upgrade-v070` upgrades an existing v0.7.0 data directory (`migrated-schema` = `0033_removed_messages`) through `0034_unsubscribe_draft` and `0035_message_grams` with a 30-minute upgrade window.
- `standalone-mcp` exposes the stateless MCP endpoint: `initialize`, `tools/list` (includes `wait_for_email`) and `tools/call get_capabilities` (reports `version: "0.8.0"`).
- `standalone-master-key` exports and imports the DPAPI-protected master key (guarded so import requires the engine stopped).

## How to get to it (user POV)

- Auth page → `本机服务` / `Local Service` → `启动本机服务` / `Start Local Service`; or launch with `desktop-config.json` `"mode": "standalone"`, which auto-starts the engine.
- Connection page `/settings/connection` → `本机服务` / `Local Service` card: `启动` / `Start`, `重启` / `Restart`, `停止` / `Stop`, the port field with `保存并重启` / `Save & Restart`, `MCP 地址` / `MCP Endpoint`, and `数据与主密钥` / `Data & Master Key` (`导入主密钥`, `打开数据目录`).
- Upgrade: install/run v0.8.0 over an existing v0.7.0 data dir; the status shows `正在升级本地数据...` / `Upgrading local data...` and the engine enters `UpgradingData`.

## Driving it with verify-damail-helper

Preconditions:

- Windows artifact: `desktop/src-tauri/target/release/damail-desktop.exe` with sibling `target/release/standalone/` (or the NSIS installer copy with `standalone\` next to the exe).
- Isolated `DAMAIL_DESKTOP_DATA_DIR=<data>`, `desktop-config.json` seeded with `mode: "standalone"`, a free `standalone.port` (for example `18787`), `shortcuts.enabled: false`, `autostart: false`.
- `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs --help` works; evidence dir `$EV` created.

- **First boot from empty data dir.** Start `damail-desktop.exe` with `DAMAIL_DESKTOP_DATA_DIR=<data>` and record its PID. Poll `GET http://127.0.0.1:18787/healthz` until `200 {"ok":true}`, then `GET /api/auth/status` until `200` with `needsSetup: true`. Confirm `<data>/standalone/migrated-schema` reads `0035_message_grams`, `<data>/standalone/pgdata/PG_VERSION` is `17`, and `<data>/standalone/logs/server.log` contains `[db] 迁移完成` and `[http] DaMail 已启动`.
- **Doctor check.** Run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs doctor --url http://127.0.0.1:18787 --data-dir "<data>" --runtime-dir "<runtime>" --expect-version 0.8.0 --expect-migration 0035_message_grams`. Exit code `0`; the JSON shows `configMode: "standalone"`, `standalonePort: 18787`, `migratedSchema: "0035_message_grams"`, `embeddedVersion: "0.8.0"`.
- **MCP version and tools.** Create the admin and cookie jar (`setup`), then run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs mcp-probe --url http://127.0.0.1:18787 --cookie-jar "$EV/session.json" --expect-version 0.8.0 --expect-tool wait_for_email --out-dir "$EV/mcp"`. Exit code `0`; `summary.json` shows `serverInfo.version == "0.8.0"`, `capabilities.version == "0.8.0"`, `tools` includes `wait_for_email` and `get_capabilities`.
- **Stop / restart from the UI (Windows computer-use).** On `/settings/connection` click `停止` / `Stop` and confirm; observable result: `GET /healthz` stops answering while the app stays open; the status card shows `未启动` / `Stopped`. Click `启动` / `Start` again; `/healthz` returns `200` and the same data dir is reused (`migrated-schema` unchanged, no re-migration logs).
- **Port change.** On `/settings/connection` set the port field to another free port (for example `18788`) and click `保存并重启` / `Save & Restart`, confirm the dialog. Observable result: `http://127.0.0.1:18788/healthz` answers, the old port no longer answers, and `desktop-config.json` shows `"standalone": {"port": 18788}`.
- **v0.7.0 → v0.8.0 upgrade.** Copy an untouched v0.7.0 data dir (marker `0033_removed_messages`, `pgdata`, `master_key.dpapi`, `pg_pass.dpapi`, `desktop-config.json`) to `<data>`, write `0033_removed_messages\n` to `<data>/standalone/migrated-schema` if the sample lacks it, then start the v0.8.0 exe with `DAMAIL_DESKTOP_DATA_DIR=<data>`. Observable results: status enters `UpgradingData`; `<data>/standalone/logs/server.log` shows `[db] 迁移完成`; the marker becomes `0035_message_grams`; the engine reaches `Running` (within the 30-minute window); `server.log` may show `[search] 补建了 N 封邮件的短词索引` after startup; `mcp-probe` on the upgraded data reports `version: "0.8.0"` and `wait_for_email`.
- **Master key export/import.** On `/settings/connection` → `数据与主密钥` click export while running; a 64-hex key is shown/copied for backup. Stop the engine, click `导入主密钥`, paste the exported key; the engine restarts with the same `master_key.dpapi` and the previous login session keys still work.
- **Proof.** Capture `$EV/data/migrated-schema.before.txt` (`0033_removed_messages`) and `$EV/data/migrated-schema.after.txt` (`0035_message_grams`), copies of `server.log` and `postgres.log`, `$EV/mcp/*.json`, screenshots of the engine status card before/after, and `$EV/http/healthz.json`.

## Gotchas

- The portable release asset `DaMail-Desktop_0.8.0_x64.exe` ships **without** a `standalone/` runtime; standalone mode then fails with `[dm:standalone_runtime_missing|...]`. Put a `standalone/` folder next to it or use the installer build.
- The default local port is `8787`; if it is already in use the engine reports `[dm:standalone_port_conflict|8787]` and refuses to start — seed a different free port in `desktop-config.json`.
- The PostgreSQL port is not fixed: the engine tries `55432` and picks the next free loopback port on conflict, so two data dirs on one machine cannot share a PG port.
- Never copy the original v0.7.0 sample in place, and never let a v0.7.0 binary reopen a directory already upgraded to `0035_message_grams` — it would rewrite the marker to `0033_removed_messages` and force another 30-minute upgrade pass.
- The upgrade timeout is 30 minutes and a failed/timed-out run keeps the old marker (safe to retry), but killing the engine mid-migration rolls back the Drizzle transaction and wastes the window; keep the app open and watch `server.log`.
- `/healthz` can pass while `backfillGrams`/`backfillSearchText` are still running in the background — `[]` messages is normal; `server.log` prints `[search] 补建了 N 封邮件的短词索引` only when N > 0.
- Do not decrypt or print `master_key.dpapi` / `pg_pass.dpapi`; evidence records their existence only. Do not use `Stop-Process -Name node` or `taskkill /IM postgres.exe`; use the `cleanup` helper.
