<div align="center">

<img src="website/public/favicon.svg" width="80" height="80" alt="DaMail logo" />

# DaMail Desktop

**Unofficial Community Windows Desktop Edition for [DaMail](https://github.com/gopkg-dev/damail)**

Run all your mailboxes natively on Windows — locally without Docker, or connected to your self-hosted DaMail server — ready for AI agents.

**English** | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/badge/release-desktop--v0.1.0-1677ff)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.1.0)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20x64-0078D6?logo=windows&logoColor=white)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.1.0)
[![Tauri v2](https://img.shields.io/badge/built%20with-Tauri%20v2-24C8DB?logo=tauri&logoColor=white)](desktop/README.md)
[![Upstream](https://img.shields.io/badge/upstream-gopkg--dev%2Fdamail%20v0.6.0-6e5494)](https://github.com/gopkg-dev/damail)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[Download (`desktop-v0.1.0`)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.1.0) · [Desktop Details](desktop/README.md) · [Report Desktop Issues](https://github.com/mimoxh/damail_desktop/issues) · [Upstream Docs](https://damail.app/docs/)

</div>

> [!NOTE]
> **Attribution & Scope Notice**
>
> This repository (`mimoxh/damail_desktop`) is an **Unofficial Community Windows Desktop Edition** built on top of the open-source upstream project [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail) (MIT License, `Copyright (c) 2026 Karen`).
>
> All Windows desktop client issues — including installation, window title bar, system tray, native notifications, global shortcuts, bundled local service, or packaging — should be reported to [`mimoxh/damail_desktop/issues`](https://github.com/mimoxh/damail_desktop/issues). Please do **not** open desktop-client issues on the upstream `gopkg-dev/damail` repository.

---

## Download (Windows)

Get the latest offline Windows installer from GitHub Releases:

- **Latest Release:** [Releases (`desktop-v0.1.0`)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.1.0)
- **Installer:** `DaMail Desktop_0.1.0_x64-setup.exe` (~46 MB, no Docker required, ready out of the box)
- **System Requirements:** Windows 10 / 11 (x64) with Microsoft Edge WebView2 (pre-installed on Windows 11 and updated Windows 10)

To upgrade later, simply run the newer installer over your existing installation. Your local database, mail storage, encrypted master key, and preferences are preserved.

## Desktop Highlights

1. **Dual-Mode Operation (Local Docker-Free Standalone / Remote Self-Hosted Server)**
   - **Local Standalone:** Ships with portable PostgreSQL 17 (with `pg_trgm`) and Node.js 22 running strictly on `127.0.0.1` — zero Docker setup needed. Your master key and sessions are protected by OS-level encryption (Windows DPAPI) with built-in master key backup and import/restore, and a local MCP endpoint (`http://127.0.0.1:8787/mcp`) is ready directly for Claude, Cursor, Orca, and other MCP clients.
   - **Remote Server:** Switch seamlessly without refreshing to connect to your LAN NAS or cloud self-hosted DaMail server, with per-origin isolated encrypted sessions.
2. **Native Windows 11 Desktop Experience**
   - Integrated `32px` frameless title bar, close-to-system-tray behavior, silent launch at startup, and configurable global wake-up shortcut.
   - Native Windows 11 interactive notifications with background one-click **Copy verification code** and **Mark as read** (without stealing window focus), scheduled Do Not Disturb, per-mailbox and AI important-mail filtering, plus dynamic taskbar unread count badges.
3. **Zero-Invasive Upstream Architecture**
   - All derivative client code lives strictly inside `crates/damail-core/`, [`desktop/`](desktop/README.md), and `mobile/`. Both upstream `server/` and `web/` remain at **0 lines modified**, enabling clean, conflict-free syncing with upstream updates at any time.

See [`desktop/README.md`](desktop/README.md) for full architecture, security design, and release details.

## Build & Verify from Source

**Prerequisites:** Windows 10 / 11 (x64), Node.js 22+, pnpm 12.6+, Rust (MSVC toolchain), and Edge WebView2.

```powershell
# 1. Clone the desktop branch and install dependencies
git clone -b desktop https://github.com/mimoxh/damail_desktop.git
cd damail_desktop
pnpm install
pnpm --dir desktop install

# 2. Prepare the offline local runtime (Node.js 22 + portable PG 17 + server bundle, SHA256 verified)
pnpm --dir desktop run prepare:runtime

# 3. Start desktop development mode
pnpm run desktop:dev
```

Run type-checks and unit tests (upstream + desktop TypeScript + Rust):

```powershell
pnpm typecheck
pnpm --filter web test
pnpm --dir desktop run test
```

Build the release executable and Windows NSIS installer (`tauri build`):

```powershell
pnpm run desktop:build
# Equivalent to: pnpm --dir desktop run build
# (runs prepare:runtime -> typecheck & vite build -> tauri build)
```

Output installer: `desktop/src-tauri/target/release/bundle/nsis/DaMail Desktop_<version>_x64-setup.exe`.

---

## About Upstream DaMail

DaMail is an open-source, self-hosted mail hub created by [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail). It syncs every mailbox you own into one place, adds AI triage and automation, and exposes scoped, auditable access to AI agents over MCP and REST API.

<sub>The name sounds like <i>dame</i> (だめ), Japanese for “nope”: no agent sends a single email without your OK, given per email or by granting it <code>send</code>.</sub>

### Why DaMail

- **One inbox for every account.** Works with Gmail, Outlook, iCloud, QQ Mail, NetEase 163, Tencent and Alibaba business mail, and any IMAP server. Mail syncs in real time and is threaded and searchable; changes write back to the mail server.
- **AI that works for you.** Sorts mail, sets priority, writes summaries, and pulls out verification codes, bills, and to-dos using the model you choose (Claude, OpenAI, any OpenAI-compatible API, or a local model). AI is off by default.
- **Agents get only the access you grant.** Claude Code, Claude Desktop, Cursor, ChatGPT, and other agents use credentials scoped to the permissions and mailboxes you pick. By default, mail an agent writes waits for your approval.
- **Your data stays with you.** Mailbox credentials are encrypted with your own master key, HTML mail renders in a sandbox with remote images blocked, and no third-party relay sits in between.

### Core Features

| | |
|---|---|
| **Mail** | IMAP IDLE push, Microsoft Graph, quick sync, threading, cross-folder dedup, CJK-friendly search, rich-text compose, per-account sending aliases, signatures, undo send, scheduled send |
| **Phishing detection (Beta)** | Checks mail offline by default, with optional AI analysis. Review alerts in the Risky view and confirm before opening flagged links. |
| **AI** | Mail analysis (category, priority, needs-reply with dismiss/restore, summary, extracted info), custom AI channel headers, custom labels, natural-language search, a chat assistant that cites sources, one-click translation, token usage and cost tracking |
| **Automation** | Inbox rules with AI conditions and dry runs, notifications to Bark, WeCom, DingTalk, Feishu, Telegram or a webhook, daily and weekly reports, mail stats, awaiting-reply tracking, follow-up reminders |
| **Subscriptions** | Find newsletters you rarely open, sorted by open rate, and unsubscribe in one click (RFC 8058) without visiting the sender's site |
| **Open API** | MCP server (Streamable HTTP), REST API, scoped API keys, MCP OAuth for ChatGPT and other clients, HMAC-signed webhooks, audit log |

### Connect an AI Agent

1. In DaMail, go to **Settings → API keys** and create a key with your chosen permissions (`read`, `organize`, `draft`, `send`, `automation`) and mailboxes.
2. Point your MCP client to `http://127.0.0.1:8787/mcp` (Local Standalone mode) or `https://mail.example.com/mcp` (Remote Server mode):

**Claude Code**

```bash
claude mcp add --transport http damail http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer dm_xxx"
```

**Claude Desktop, Cursor, Orca, and other MCP clients**

```json
{
  "mcpServers": {
    "damail": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer dm_xxx" }
    }
  }
}
```

### Self-Hosting Server (Docker)

If you prefer running DaMail on a Linux server or NAS (which DaMail Desktop can also connect to in Remote mode), follow the upstream Docker quick start:

```bash
curl -fsSL https://damail.app/install.sh | sh
```

Full upstream documentation is available at **[damail.app/docs](https://damail.app/docs/)**.

### How Upstream DaMail Works

```mermaid
flowchart LR
  subgraph Providers
    IMAP[IMAP / SMTP]
    Graph[Microsoft Graph]
  end
  subgraph DaMail
    Sync[Sync & send]
    Jobs[AI analysis · rules · reports]
    API[Web app · MCP · REST API]
  end
  DB[(PostgreSQL)]
  LLM[Model provider<br/>or local model]
  Agents[Claude · ChatGPT · Cursor · Orca]
  Notify[Desktop Toast · Bark · WeCom<br/>DingTalk · Feishu · Telegram · Webhook]

  IMAP <--> Sync
  Graph <--> Sync
  Sync --> DB
  Jobs <--> DB
  Jobs <--> LLM
  Jobs --> Notify
  API <--> DB
  Agents <-->|scoped key / OAuth| API
```

## License & Acknowledgments

- Licensed under the [MIT License](LICENSE), preserving the upstream copyright (`Copyright (c) 2026 Karen`).
- Built on top of [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail) — huge thanks to the upstream author and contributors.
- Third-party desktop runtime and dependency licenses are documented in [`desktop/THIRD_PARTY_NOTICES.md`](desktop/THIRD_PARTY_NOTICES.md).
