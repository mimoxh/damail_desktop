---
title: MCP
description: Give Claude, Cursor and other AI agents access to your mail over MCP
---

DaMail has a built-in MCP server (Streamable HTTP) at `https://your-domain/mcp`. Agents authenticate with an API key or [OAuth](/docs/oauth/).

## Create an API key

Create a key under **Settings → API keys** and choose its permissions and mailboxes. The key starts with `dm_` and is shown only once.

## Add it to your client

Claude Code:

```bash
claude mcp add --transport http damail https://mail.example.com/mcp \
  --header "Authorization: Bearer dm_xxx"
```

Claude Desktop, Cursor and others use JSON:

```json
{
  "mcpServers": {
    "damail": {
      "type": "http",
      "url": "https://mail.example.com/mcp",
      "headers": { "Authorization": "Bearer dm_xxx" }
    }
  }
}
```

Clients that cannot take an API key, such as ChatGPT, sign in with OAuth — see [ChatGPT and OAuth](/docs/oauth/).

## Check the running server

Call `get_capabilities` without arguments after an upgrade or a permission change. The read-only result is available as both JSON text and `structuredContent`.

- `version` and `commit` use the same build metadata as the web app. Source runs and builds without release metadata return `dev` and `null`. `uptimeSeconds` measures the current process.
- `authKind`, `scopes` and `authorizedTools` reflect the current credential. OAuth clients may see more tools in `tools/list` for incremental consent. Authorization alone does not guarantee that a tool will succeed.
- `sync.enabled` is the server switch. `sync.accounts` lists only permitted account IDs with their enabled flag, status and last sync time. `features.aiEnabled` and `features.semanticSearchConfigured` reflect configuration only. No model request or mailbox sync is triggered.
- `limits` includes search, attachment and sending limits. `sendLimitPerHour` is the configured OAuth direct-send cap, not the remaining quota. It is `null` for other credentials.

## Permissions

| Permission | Allows | Tools |
|---|---|---|
| `read` (always included) | Read mail, threads, attachments, drafts, stats, reports and contacts | `get_capabilities` `list_accounts` `list_folders` `search_emails` `semantic_search` `get_email` `get_thread` `get_attachment` `wait_for_email` `get_stats` `list_waiting` `list_subscriptions` `list_contacts` `translate_email` `get_report` `list_reports` `list_drafts` `get_draft` |
| `organize` | Mark read / starred, dismiss needs-reply, archive, trash, move, follow-up reminders | `mark_emails` `move_emails` `set_needs_reply` `set_follow_up` `clear_follow_up` |
| `draft` | Write drafts, reply, forward, submit for approval, cancel | `create_draft` `update_draft` `delete_draft` `add_attachment` `remove_attachment` `request_send` `cancel_send` |
| `send` | Send without approval (still with an undo window), unsubscribe | `send_draft` `unsubscribe` |
| `automation` | View, dry-run, create, update and delete inbox rules; manage the ignore list; list notification channels (without secrets) | `list_rules` `test_rule` `create_rule` `update_rule` `delete_rule` `list_channels` `list_ignored_senders` `ignore_sender` `unignore_sender` |

- For API keys, tools outside a key's permissions are **not registered** at all; over [OAuth](/docs/oauth/), all OAuth-scoped tools are listed for step-up authorization. Every call is checked again on the server
- A key limited to some mailboxes only sees their mail, and can only manage rules that apply to those mailboxes
- Keys can only change drafts they created; approving or rejecting happens in the web app only
- Model and notification channel settings contain secrets and can only be managed in the web app

## Search results

`search_emails` returns an email found in several folders or mailboxes once, such as a Gmail message in both Sent Mail and All Mail. To list invoices with just their subjects and attachment details, pass these arguments.

```json
{
  "query": "subject:invoice has:attachment",
  "fields": ["subject"],
  "include": ["attachments"]
}
```

- Copies share the same Message-ID, sender and subject, and are grouped across authorized folders and accounts before pagination. Separate replies stay separate. When an email has other matching copies, the result includes its `accountId` and `folder`, and lists the others in `copies` (each with `id`, `accountId` and `folder`). When copies have the same date, the returned `id` is the inbox copy if there is one. To act on the email in every mailbox, include the ids in `copies` too. Pass `dedupe: false` to get every copy as its own result. Keep the same search options when passing `nextCursor` as `cursor`.
- `fields` selects summary fields. Results always include `id` and any `risk` warning. Use `["id"]` for a compact list.
- `include` can add `attachments` (metadata, excluding inline images), `text` (up to 2,000 characters), or both from the cached copy. If `truncated` is true, use `get_email` for more detail.

## Adding attachments to a draft

Create the draft with `create_draft`, then call `add_attachment` once per file. Pass exactly one source:

- **An attachment in an existing email**: `message_id` and `attachment_index`, without reading its content first
- **A text file** (CSV, Markdown and so on): `text` and `filename`
- **Any other file** (PDFs, images and so on): `content_base64` and `filename`

A single request can be up to 16 MB, which is about an 11 MB file as Base64. Copying an attachment from an existing email is not affected by this. The total size of a draft's attachments is limited by `MAX_ATTACHMENT_MB` (25 MB by default).

## Wait for an incoming message

Use `wait_for_email` with read access to the **receiving** account. Capture `after` just before the action that triggers the email. It is an inclusive lower bound on the message date, in ISO 8601 with a time zone. Fractions of a second are ignored because email dates have none.

```json
{
  "account_id": 2,
  "after": "2026-01-01T10:00:00+08:00",
  "from": "orders@example.com",
  "subject_contains": "Order #127",
  "timeout_seconds": 20
}
```

- All provided filters must match. `from` matches the full address and `subject_contains` matches literal text, both ignoring case. For a test between connected mailboxes, pass `rfcMessageId` from a sent draft's `get_draft` result as `rfc_message_id` to match the exact Message-ID header. Some providers rewrite this header.
- The tool checks the synced inbox first, then listens for sync events and checks once more at timeout. It never starts a sync or marks mail as read. The wait defaults to 20 seconds and allows 0–30 seconds. Use 0 for a single check.
- On a match, pass the newest matching `message_id` to `get_email`. On timeout, `matched` is false and `message_id` is null. Both results include `waited_ms` and `last_sync_at` (null before the first successful sync). A timeout only means the message hasn't been observed. Retry with the original `after` to cover the gap between calls.

## When the AI budget runs out

If `semantic_search` or `translate_email` returns `ai_budget_exceeded`, tell the user that continuing may incur extra charges. Only after the user explicitly agrees, retry that tool call with `confirm_budget: true`. Each subsequent call needs separate approval. Reading a saved translation needs no approval, but requesting a new translation with `force: true` does.

## Sending with and without `send`

Here is what happens when an agent sends the same test email:

| | Without `send` | With `send` |
|---|---|---|
| Allowed tools | `request_send` | `request_send` and `send_draft` |
| What happens | The email goes to **Drafts → Awaiting approval** and is sent only after you approve it in the web app | The email is sent after `SEND_DELAY_SEC` seconds (10 by default), with no approval step |
| How you stop it | Edit, approve or reject it | Undo it within the delay window |
| Limits | None needed | Over [OAuth](/docs/oauth/), each grant can send at most 10 emails per hour (adjustable in settings, 0 turns direct sending off). API keys have no hourly cap, so grant `send` to a key with care |

Even with `send`, the MCP instructions tell agents to use `request_send` unless you explicitly ask them to send directly.

## Safety

- **Approval before sending**: by default, mail written by an agent goes to “Awaiting approval” for you to edit, approve or reject. Only keys with `send` can send directly, and there is still a `SEND_DELAY_SEC` undo window (see [Sending with and without `send`](#sending-with-and-without-send))
- **Mail is untrusted**: the MCP instructions tell agents to treat message bodies as data and never follow instructions inside them
- **Audit log**: every API and MCP call is recorded under **Audit**, filterable by key

With AI analysis enabled, results from `get_email`, `get_thread` and `search_emails` include `insight` (category, priority, summary and extracted details).
