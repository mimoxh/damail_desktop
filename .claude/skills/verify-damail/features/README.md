# DaMail verification map

This directory is the maintained source for verifying the user-facing behavior of the DaMail community clients: Windows Desktop (Standalone + Remote), macOS Desktop (Remote), Android, iOS (Simulator) and HarmonyOS (phone / 2in1). Read this index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- A build under test exists for the target platform (see `../SKILL.md` → Launch). Windows artifacts: `desktop/src-tauri/target/release/damail-desktop.exe` + sibling `standalone/`, or `DaMail.Desktop_0.8.0_x64-setup.exe`. Mobile/HarmonyOS artifacts are built on macOS.
- Desktop is launched with an isolated `DAMAIL_DESKTOP_DATA_DIR=<absolute local path>` and a preseeded `desktop-config.json` (`shortcuts.enabled=false`, `autostart=false`, free `standalone.port`). Never drive the user's `%APPDATA%\app.damail.desktop.community` or a running instance started by someone else.
- Single-instance: quit any running `DaMail Desktop` before an isolated launch on Windows (named mutex) or macOS (`/tmp/app.damail.desktop.community_si.sock`).
- For Remote-mode features a disposable DaMail server is reachable at `http://127.0.0.1:<port>` (Docker `docker compose up -d`, the repo server + PostgreSQL 17, or `node harmony/mock-server/server.mjs --port 8787` with `demo` / `demo123`).
- Run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs doctor --url <url> --data-dir <dir> --runtime-dir <runtime> --expect-version 0.8.0 --expect-migration 0035_message_grams` and require exit code `0` before driving.
- Every run writes to `.verify-evidence/<UTC timestamp>-<platform>-<scenario>/`; the evidence directory survives cleanup.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise.
- Prefer accessible names / ARIA roles / `uiautomator` text over coordinates and DOM position. Chinese and English labels are both listed where the UI is bilingual.
- Run HTTP/MCP actions through `.agents/skills/verify-damail/scripts/verify-damail-helper.mjs` (`setup`, `login`, `mcp-probe`, `doctor`, `cleanup`); do not hand-roll `dm_session` cookie handling if the helper covers it.
- A `dm_session` cookie session needs `x-damail: 1` on every non-GET request (including `POST /mcp`). API keys (`Authorization: Bearer dm_...`) do not.
- `/api/auth/login` allows 10 failed attempts per IP per 10 minutes (30 per account). Do not test lockout on a shared instance; a 429 clears only after the window or a standalone restart.
- Never kill processes by name. Stop only instances this run started (`cleanup` helper on Windows; `osascript quit` / recorded PID on macOS; `am force-stop` / `simctl terminate` / `aa force-stop` on mobile and HarmonyOS).

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- Desktop UI proof includes a screenshot with the window identity visible plus the accessibility tree excerpt (UIA / Accessibility) or the exact HTTP response that proves the state.
- HTTP/MCP proof includes status code and response body (`healthz`, `api/auth/status`, `mcp/initialize.json`, `mcp/tools-list.json`, `mcp/get-capabilities.json`).
- Side-effect proof includes the file written (`migrated-schema`, `desktop-config.json`), the log line (`server.log` / `logcat` / `hilog`) or the server-side effect observed from a second view.
- Record the feature ID and entry point used with every artifact.
- Report an unreachable path with the attempted command and the unmet precondition; do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-damail-helper` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [First-run setup and login](./first-run-auth.md) covers standalone admin setup, login, cookie capture, `x-damail` CSRF header and the login rate limit.
- [Standalone local engine](./standalone-engine.md) covers Windows local engine start/stop/restart, port, data dir, v0.7.0 → v0.8.0 upgrade migrations 0034/0035, MCP endpoint and version.
- [Remote server connection](./remote-server.md) covers adding, probing, connecting and switching a remote DaMail server across Windows/macOS Desktop, Android, iOS and HarmonyOS.
- [Mail reading and CJK search](./mail-cjk-search.md) covers the inbox, thread view, v0.8.0 Chinese/Japanese/Korean short-term search and `-` exclusion filters.
- [Desktop settings and about](./desktop-settings.md) covers `/settings/desktop`, `/settings/about` (v0.8.0 version), changelog, notifications page and window controls.
