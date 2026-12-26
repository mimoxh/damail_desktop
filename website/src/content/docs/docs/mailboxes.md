---
title: Mailboxes
description: Credentials for each provider, and OAuth2 setup for Gmail and Outlook
---

Add mailboxes under **Settings → Accounts**. Pick a provider and the IMAP / SMTP servers are filled in for you — you only need the address and an app password.

## Credentials by provider

| Provider | Credential | Notes |
|---|---|---|
| Gmail / Google Workspace | App password or OAuth2 | App passwords need 2-step verification; or sign in with OAuth2, see below |
| Outlook / Hotmail / Microsoft 365 | OAuth2 | Set up a Microsoft app first, see below |
| iCloud | App-specific password | Generate one at account.apple.com |
| QQ Mail | Authorization code | Settings → Account → enable IMAP/SMTP → generate a code |
| NetEase 163 / 126 | Authorization password | Settings → POP3/SMTP/IMAP → enable IMAP → add a password (DaMail sends IMAP ID to avoid “Unsafe Login”) |
| Tencent / Alibaba / NetEase company mail | Password or client password | Depends on your organization’s policy |
| Anything else | Password | Choose “Other IMAP” and enter the servers and ports |

New mailboxes sync Inbox, Sent, Drafts, Junk and Trash by default; enable other folders one by one under the mailbox’s **Synced folders**, or use **Turn on all** (aggregate folders such as Gmail’s All Mail are skipped to avoid duplicates). If you often create folders, turn on **Sync all folders automatically**: it turns on the existing folders and also syncs the ones you create on the mail server later. Folders you turn off yourself stay off. The list separates system folders from the ones you created. Folders follow the hierarchy on the server; a parent folder that is not synced appears greyed out in the sidebar, and clicking it lets you turn on sync. To shorten a long list, use the arrow in front of a folder’s icon to collapse its subfolders; the parent then includes their unread count. The first sync backfills a number of days of history, newest first, and resumes if interrupted.

Select **Sync all historical mail** in the mailbox's advanced settings to remove the date cutoff (`syncSinceDays: 0` in the admin API). Widening an existing mailbox's range backfills older mail while preserving existing messages, flags and analysis. Backfills do not trigger new-mail rules or notifications. Narrowing the range does not delete local mail. When a folder holds only mail older than the range, the empty list says how many emails were not downloaded and links to the setting.

When you enter servers by hand, select SSL/TLS for ports 465 and 993. Leave it off for ports 587 and 143, and DaMail encrypts the connection with STARTTLS. If the server does not support STARTTLS, DaMail stops rather than send your password in plain text; use the SSL/TLS port instead. Unencrypted connections are allowed only to a loopback IP such as `127.0.0.1` or `::1` without a proxy. `localhost` still requires encryption.

If your server cannot reach a provider directly (for example Gmail from mainland China), add an HTTP or SOCKS proxy under **Settings → Proxies** and select it in the mailbox settings. See [Proxies](/docs/proxies/).

## Outlook / Microsoft 365 (OAuth2)

1. Create an app in [Microsoft Entra app registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade); for account types choose “Accounts in any organizational directory and personal Microsoft accounts”
2. Add a Web redirect URI: `${PUBLIC_URL}/api/oauth/microsoft/callback` (HTTPS required, except localhost)
3. Create a client secret under **Certificates & secrets**
4. Under **API permissions**, add Microsoft Graph delegated permissions `offline_access` `Mail.ReadWrite` `Mail.Send` `User.Read`
5. Enter the client ID and secret in DaMail under **Settings → OAuth apps**, then add an Outlook mailbox and click “Sign in and authorize”

Microsoft mailboxes send and receive through the Graph API (some personal accounts can log in over IMAP but cannot open the mailbox). The inbox and junk folder are checked for new mail every minute, and a single message with attachments cannot exceed 4 MB.

## Gmail / Google Workspace (OAuth2)

1. Create or select a project in the [Google Cloud console](https://console.cloud.google.com/auth/clients)
2. In **Google Auth Platform**, fill in branding and choose **External** audience
3. Under **Data access**, add the scope `https://mail.google.com/`
4. Under **Clients**, create a **Web application** client with the redirect URI `${PUBLIC_URL}/api/oauth/google/callback`
5. Enter the client ID and secret in DaMail under **Settings → OAuth apps**, then add a Gmail mailbox and sign in with Google

:::note
While the app is in **Testing**, only test users can authorize and grants expire after 7 days. For personal use you can publish it; you will see an “unverified app” warning during sign-in — click continue.
:::

## Switch between threads and individual emails

Choose **Threads** or **List** beside the search box in Mail. Threads is the default. DaMail saves your choice to your login account across devices. Switching keeps your current mailbox, folder, search and unread filter.

- **Threads** shows one row per conversation and a count of its messages. Open a thread to read it with the newest email first. Use the sort button at the top to show the oldest first instead; the choice is saved in this browser. The latest email and any unread emails start expanded. Click a message header to expand or collapse it.
- **List** shows one row per email. Opening an email marks only that message as read. Stars, labels, archiving and deletion apply only to the emails you select.

Gmail supplies its own thread IDs. For other providers, DaMail uses reply and reference headers. Emails in the same mailbox can share a thread even if the original email they reference was never synced. A matching subject alone is insufficient. Existing mail is regrouped automatically on upgrade.

Awaiting reply and AI search still open conversations. Thread links from notifications and reports open the full conversation. Returning to the mail list restores your preferred layout.

## Reorder accounts

Once you have at least two accounts, click the sort icon next to **Accounts** in the mail sidebar or go to **Settings → Accounts → Reorder accounts**. Drag accounts or use the arrows to move them. You can also sort by name or restore the original order.

Click **Save** to use this order on every device where you sign in. New accounts appear at the end of the list. Your default sender stays the same.

## Sync behavior

- Inboxes use IMAP IDLE, so new mail arrives within a second; junk is checked every minute (verification codes often land there); other folders are polled
- Read, starred and deleted states sync back from the server, and changes in DaMail (read, starred, archive, delete, move) are written to the server
- Archiving in a Gmail account works as it does in Gmail: mail leaves the inbox and stays in All Mail. Archived mail is not synced by default; to keep seeing it in DaMail, turn it on from the **Archived** page or with **Archive** under **Synced folders**. You do not need to sync all of All Mail
- Delete only moves mail to Trash; nothing is permanently deleted
- To check right away, click the sync button above the mail list. In a single mailbox or folder it syncs that mailbox; elsewhere it syncs all of them
- Connections reconnect automatically with exponential backoff
