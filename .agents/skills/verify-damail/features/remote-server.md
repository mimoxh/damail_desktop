# Remote server connection

Remote server mode connects any DaMail client to a self-hosted DaMail server (LAN, NAS, cloud or a local disposable test server). The client stores each server profile separately, probes reachability before saving, encrypts cookies per server origin, and can switch profiles without restarting.

## Sub-features

- `remote-add-profile` adds a server by name and URL after a live probe (`/healthz` + `/api/auth/status`), rejecting non-loopback plain HTTP without explicit confirmation.
- `remote-connect` connects to a saved profile and opens the login/setup flow for that server.
- `remote-switch` switches between the active remote profile and the local standalone service (Windows) while keeping sessions isolated per origin.
- `remote-gateway` serves the desktop UI through the loopback gateway (`127.0.0.1:43871` default) which proxies `/api/*`, `/healthz` and `/mcp` to the active server.
- `remote-mobile-harmony` performs the same connect/login flow in the mobile (Android/iOS) and HarmonyOS shells, which are remote-only.

## How to get to it (user POV)

- Windows/macOS Desktop auth page: choose `远程服务器` / `Remote Server`, fill the server URL field (placeholder `https://mail.example.com`), click probe (`探测`), then `保存` / save profile and `连接` / connect; or from `/settings/connection` → `远程服务器` / `Remote Server` card add a profile and click `切换` / connect.
- Windows Desktop `本机` / `远程` switch in the connection card toggles back to the standalone service.
- Android/iOS: launch app → server URL field on the auth screen → login. HarmonyOS: same on the single HAP (phone 5-tab shell or 2in1 desktop shell).

## Driving it with verify-damail-helper

Preconditions:

- A disposable DaMail server on the test network: `docker compose up -d` (upstream compose, server at `http://127.0.0.1:8787`, PostgreSQL mapped to `55434`) or `node harmony/mock-server/server.mjs --port 8787` (account `demo` / `demo123`) for a zero-dependency remote target.
- Desktop launched with isolated `DAMAIL_DESKTOP_DATA_DIR` and `desktop-config.json` `mode: "remote"` (or seeded with a profile), `shortcuts.enabled: false`.
- Server check: `curl -fsS http://127.0.0.1:8787/healthz` returns `{"ok":true}`; `GET /api/auth/status` returns `200`.

- **Server is healthy (second view).** Run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs doctor --url http://127.0.0.1:8787`. Exit `0`; `/api/auth/status` reports `needsSetup` correctly for the test server.
- **Add a profile in the Desktop UI (computer-use / UIA).** On the auth page keep `远程服务器` / `Remote Server`, fill the URL field with `http://127.0.0.1:8787`, trigger the probe, and wait for the latency/status text (`已连通 · N ms` / `Connected · N ms`). Save the profile: `desktop-config.json` under `<DATA>` gains an entry in `profiles` with `url: "http://127.0.0.1:8787"` and a chosen `activeProfileId`. Capture the auth page screenshot to `$EV/screenshots/remote-probe.png`.
- **Login through the remote profile (helper or UI).** On the UI submit the credentials (`demo` / `demo123` for the mock server, or the operator account for Docker); observable result: inbox loads and a profile `lastStatus` shows `ok`. From the helper against the same server: `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs login --url http://127.0.0.1:8787 --username demo --password demo123 --cookie-jar "$EV/remote-session.json"`; exit `0` and `GET /api/auth/status` with that cookie shows `user.username == "demo"`.
- **MCP through the remote server.** Run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs mcp-probe --url http://127.0.0.1:8787 --cookie-jar "$EV/remote-session.json" --expect-tool wait_for_email --out-dir "$EV/mcp-remote"`. Exit `0` and `tools-list.json` includes `wait_for_email`. (Test the server directly, not via the Desktop gateway — the gateway requires its own one-time bootstrap cookie.)
- **Session isolation across origins.** Login to server A (`cookie_jar.rs` stores `cookies.dpapi` keyed by origin/profile). Point a second profile at another origin (for example `http://localhost:8787` vs `http://127.0.0.1:8787`, or a second mock server port) and login with a different account; returning to server A must not send server B's cookie. Observable proof: `/api/auth/status` through each profile shows its own user. A 401 from one server clears only that profile's stored cookies.
- **Switch back to local service (Windows).** On `/settings/connection` click `切换至本机` / `Use Local` (when standalone runtime exists); the UI switches to the standalone port and the gateway stops proxying to the remote server. `desktop-config.json` shows `mode: "standalone"`.
- **Android emulator (optional, Windows host).** Install the Mac-built APK, enter `http://10.0.2.2:8787` (emulator host loopback) or use `adb reverse tcp:8787 tcp:8787` then `http://127.0.0.1:8787`, login with `demo` / `demo123`; capture `adb exec-out screencap -p > $EV/android-remote.png` and the uiautomator XML.
- **HarmonyOS emulator (on macOS).** Start `harmony/mock-server/server.mjs --port 8787`, `hdc rport tcp:8787 tcp:8787`, enter `http://10.0.2.2:8787` or `http://127.0.0.1:8787`, login `demo` / `demo123`; confirm the mail list and the `/__probe/` self-check 5/5.
- **Proof.** `$EV/http/remote-healthz.json`, `$EV/http/remote-auth-status.json`, cookie-jar path metadata (not values), profile screenshot, per-origin `/api/auth/status` users, and `$EV/mcp-remote/*.json`.

## Gotchas

- Plain `http://` to a non-loopback host is flagged as insecure and needs an explicit confirmation; `http://127.0.0.1:*` and `http://localhost:*` are allowed. `https://` is required for real remote hosts.
- The Desktop gateway (`127.0.0.1:43871` default) needs its one-time bootstrap cookie and enforces `Host`/`Origin`/`Sec-Fetch-Site`; external scripts must call the upstream server directly, never the gateway.
- Mobile and HarmonyOS are remote-only: there is no `standalone` runtime to fall back to, and `standaloneSupported` is `false` in their UI.
- On the Android emulator the host machine is `10.0.2.2`, not `127.0.0.1` (unless you run `adb reverse tcp:8787 tcp:8787`). On the HarmonyOS emulator `10.0.2.2` also reaches the host through the emulator network.
- Do not point verification runs at the user's saved profiles or the production server; keep a disposable test server and delete only the test profile you created.
- If login returns `429`, the IP or account is rate-limited by `login-limit` (10 failures / 10 minutes / IP); do not retry, use the right password or restart the disposable server.
