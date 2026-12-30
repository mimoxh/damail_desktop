# First-run setup and login

First-run setup lets the owner of a fresh DaMail instance create the single administrator account and enter the inbox, and login lets that account return later. The same HTTP flow backs the Windows standalone engine, the remote server mode and every mobile/HarmonyOS client, so a broken auth path blocks every other feature.

## Sub-features

- `auth-mode-local` shows the local-service entry on Windows Desktop with standalone runtime and the first-run setup form on a fresh data dir.
- `auth-setup` creates the administrator from the auth page (`首次初始化` / `First-run setup`) and lands in the inbox.
- `auth-login` signs an existing account in with username and password.
- `auth-session-guard` keeps non-GET requests from an authenticated session gated by the `x-damail: 1` header.
- `auth-remote-first-contact` shows the same setup/login form against a remote server URL instead of the local service.

## How to get to it (user POV)

- Windows Desktop Standalone: launch with an empty `DAMAIL_DESKTOP_DATA_DIR` and `mode: "standalone"` in `desktop-config.json`; the auth page opens on the `本机服务` / `Local Service` tab and shows `首次初始化` / `First-run setup` because `/api/auth/status` reports `needsSetup: true`.
- Windows Desktop Remote: choose `远程服务器` / `Remote Server` on the auth page, enter the server URL (for example `http://127.0.0.1:8787`), click probe/connect, then submit the same username/password form.
- macOS Desktop / Android / iOS / HarmonyOS: all are remote-only; the auth page asks for the server URL first, then shows setup (`needsSetup: true`) or login (`needsSetup: false`).

## Driving it with verify-damail-helper

Preconditions:

- A fresh isolated data dir (`DAMAIL_DESKTOP_DATA_DIR`) with `desktop-config.json` seeded (`mode: "standalone"`, free `standalone.port`, `shortcuts.enabled: false`, `autostart: false`), or a reachable disposable remote server (`GET /healthz` -> `200 {"ok":true}`).
- `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs doctor --url <url> --data-dir <data> --runtime-dir <runtime> --expect-version 0.8.0 --expect-migration 0035_message_grams` exits `0` (for a real v0.7.0 fixture expect `0033_removed_messages` before the upgrade run).
- No other `DaMail Desktop` instance is running (single-instance lock).

- **Fresh instance reports setup needed.** Open `GET <url>/api/auth/status`. Response is `200` with `{"needsSetup":true,"user":null}`.
- **Create the administrator (user path).** On Windows Desktop drive the auth page (computer-use / UIA): keep `本机服务` / `Local Service`, type the username and a password of at least 8 characters into the two fields, submit. Observable result: the screen leaves the setup card and shows the inbox navigation; capture a screenshot to `$EV/screenshots/first-run-setup.png`.
- **Create the administrator (helper path, for scripted runs).** Run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs setup --url <url> --username admin --password 'Passw0rd!demo' --cookie-jar "$EV/session.json"`. Exit code `0`, response body is the public user (`{"id":...,"username":"admin",...}`), and the cookie jar contains `dm_session`.
- **Confirm the session.** Run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs doctor --url <url> --data-dir <data> --runtime-dir <runtime> --expect-version 0.8.0 --expect-migration 0035_message_grams`. The auth check reports `needsSetup: false`, `loggedIn: true`, `user: "admin"`.
- **Second setup is rejected.** Repeat the `setup` request with the same URL: status `409` with `{"error": ... already set up}`. This proves the single-admin guard.
- **Login again.** Start a new cookie jar and run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs login --url <url> --username admin --password 'Passw0rd!demo' --cookie-jar "$EV/session2.json"`. Exit code `0`, `Set-Cookie: dm_session=...` captured, and `/api/auth/status` with that cookie shows `user.username == "admin"`.
- **CSRF header guard.** Send `POST /mcp` with the `dm_session` cookie but **without** `x-damail: 1` (curl `-H "Cookie: dm_session=<value>" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`). Response is `403 {"error":"missing x-damail header"}`; adding `-H "x-damail: 1"` returns `200`. The helper's `mcp-probe` sends the header.
- **Proof.** Save `/api/auth/status` before and after, `$EV/session.json` metadata (not the cookie value), the setup/login JSON responses with passwords redacted, and the UI screenshot into `$EV/`.

## Gotchas

- A password shorter than 8 characters is rejected at setup with `400`; login accepts any non-empty password and returns `401` on mismatch.
- `/api/auth/login` allows 10 failed attempts per IP per 10 minutes and 30 per account. A `429` is sticky for the window: do not loop retries; wait 10 minutes or restart the standalone engine (in-memory counter resets).
- `/api/auth/setup` creates the only account and returns `409` afterwards — never call it twice expecting success, and never point it at the user's real server.
- Session-authenticated non-GET requests (including `POST /mcp`) need `x-damail: 1`; API-key requests use `Authorization: Bearer dm_...` instead and do not need it.
- On Windows Remote mode the loopback gateway (`127.0.0.1:43871` default) is not a plain API: it requires the one-time bootstrap cookie and rejects external scripts. For HTTP helpers always talk to the standalone server port or the remote server directly.
- A fresh standalone data dir takes up to 180 s to become ready (initdb + 35 migrations); poll `/healthz` and `/api/auth/status`, not just the process list.
