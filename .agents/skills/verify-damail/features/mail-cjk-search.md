# Mail reading and CJK search

The inbox lists synced mail across accounts; opening a conversation shows the message body, and the search box filters mail by sender, recipient, subject, account, folder, labels, flags and dates. v0.8.0 adds a `message_grams` index so one- or two-character Chinese/Japanese/Korean words (`发票`, `对账`, `カナ`, `한글`) hit an index instead of scanning every body, and honours `-` negation on every filter.

## Sub-features

- `mail-inbox` lists synced conversations for the active account and shows unread counts in the sidebar.
- `mail-open` opens a conversation and renders the body (HTML in a sandboxed frame, inline CID images, attachments).
- `search-cjk-short` finds 1–2 character CJK terms (`发票`, `对账`, `合同`) after the v0.8.0 short-term index is ready.
- `search-filters` combines `from:`, `to:`, `subject:`, `account:`, `folder:`, `label:`, `is:unread`, `has:attachment`, `after:` / `before:` and negation with a leading `-` (`-from:`, `-folder:`, `-category:`).
- `search-mcp` exposes the same search to agents via MCP `search_emails` (and the v0.8.0 `wait_for_email` long-poll for new mail).

## How to get to it (user POV)

- Desktop: the search box sits in the mail toolbar (placeholder from `web/src/components/SearchBox.tsx`; quick filters `is:unread`, `is:starred`, `has:attachment`, `is:needs-reply`, `after:today`, `after:7d`, `after:30d`). Route `/mail` is the inbox; routing supports `/mail?view=unread` and `/mail?view=unread`-style views.
- Mobile (Android/iOS 5-tab shell) and HarmonyOS (5-tab phone shell or desktop shell): the mail tab shows the list; the search field is in the toolbar.
- Agents: MCP `tools/call search_emails` on `http://<server>/mcp`.

## Driving it with verify-damail-helper

Preconditions:

- A disposable DaMail test server with a synced IMAP account. The dev stack is `docker compose -f docker-compose.dev.yml up -d` (PostgreSQL `127.0.0.1:55434`, GreenMail IMAP `127.0.0.1:3143` / SMTP `127.0.0.1:3025`, users `alice:alice-pass@local.test` and `bob:bob-pass@local.test`). Run the repo server against it (`DATABASE_URL=postgres://damail:damail@127.0.0.1:55434/damail pnpm --filter server dev`, or `docker compose up -d` with the default ports).
- Seed mail with CJK content: `pnpm --filter server exec tsx scripts/seed-greenmail.ts alice@local.test` (sends subjects such as `10 月对账单及发票` and `【重要】您的账户健康状况需要关注`, plus HTML/CID/attachment mail).
- Create the admin, login, add the IMAP account in the UI (email `alice@local.test`, password `alice-pass`, IMAP host `127.0.0.1`, port `3143`, SMTP host `127.0.0.1`, port `3025`), and wait for the first sync to finish.
- `doctor` passes for the server; a `dm_session` cookie jar exists at `$EV/session.json` (see `first-run-auth.md`).

- **Inbox lists the seeded mail.** Open `/mail` in the client. The list shows the seeded conversations (for example `10 月对账单及发票`); capture `$EV/screenshots/mail-inbox.png`.
- **Open a conversation.** Click `10 月对账单及发票`. The reader shows the body text `您好，附件是 10 月对账单，请查收。` and the inline `logo.png` image; confirm the attachment name is listed (this mail carries `logo.png`). Capture `$EV/screenshots/mail-open.png`.
- **Short-term CJK search (v0.8.0).** Type `发票` in search and submit. Only conversations whose subject or body contains `发票` remain (the seeded `10 月对账单及发票`), and the request returns promptly. Capture the result list and the `/api/v1/...` search response from DevTools-proxy/HTTP observation (or the UI result).
- **Two-character search.** Search `对账` and `合同`; `对账` returns `10 月对账单及发票`; `合同` returns the seeded contract mail if present or an empty state — assert the exact seeded titles, not only "some results".
- **Negation filter (v0.8.0).** Search `-from:seller-notification@amazon.example` (and `-subject:对账`): the excluded conversation disappears while the other seeded mail remains. Check `include` vs `exclude` counts against the seeded list.
- **Flag filter.** Add `has:attachment` or `is:unread` (via quick filter chips): only conversations with attachments / unread mail remain; clearing the chip restores the full list.
- **Backend index evidence.** Read `server.log` (Docker `docker compose logs server` or the standalone `<data>/standalone/logs/server.log`). On an upgraded instance the line `[search] 补建了 N 封邮件的短词索引` proves the v0.8.0 backfill ran; a fresh instance writes grams on ingest, so search results matching the seeded mail are the proof.
- **MCP search and wait_for_email.** Run `node .agents/skills/verify-damail/scripts/verify-damail-helper.mjs mcp-probe --url http://127.0.0.1:8787 --cookie-jar "$EV/session.json" --expect-tool wait_for_email --expect-tool search_emails --out-dir "$EV/mcp"`. `tools-list.json` lists both tools; calling `search_emails` with `{"query":"发票"}` via `POST /mcp` (`tools/call`) returns the same thread as the UI.
- **Proof.** `$EV/screenshots/mail-inbox.png`, `mail-open.png`, `search-cjk.png`, `search-negation.png`, the raw search HTTP responses, `$EV/mcp/tools-list.json` and the `search_emails` tool-call JSON under `$EV/mcp/`.

## Gotchas

- Short-term CJK search results only use the `message_grams` index after the startup backfill finishes; until then searches fall back to scanning and return the same results, only slower. Do not assert on latency immediately after an upgrade; wait for `[search] 补建了` or re-run after startup settles.
- Three-or-more-character terms are served by the PostgreSQL `pg_trgm` index; one- and two-character terms by `message_grams`. Test both (`发票` = 2 chars, `对账单` = 3 chars).
- The seeded GreenMail mails are delivered to `alice@local.test`; syncing needs the account configured and a successful `同步` (sync) — an empty inbox usually means the IMAP host/port or credentials are wrong, not that the search failed.
- Search excludes trashed/archived context per view; archived conversations are excluded unless the view enables them. Filter syntax with spaces needs quotes (`label:"带空格的名字"`); unknown prefixes are treated as plain keywords (`10:30`).
- Do not run these queries against the user's real mailbox; use the GreenMail/dev stack and only the seeded test account.
- Mobile/HarmonyOS remote mode requires the emulator to reach the host server (`10.0.2.2` or port reverse forwarding); verify the mail part in the emulator UI with screenshots and `uiautomator` / `hdc` text assertions.
