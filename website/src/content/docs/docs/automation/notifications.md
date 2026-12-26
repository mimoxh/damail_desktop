---
title: Notification channels
description: Push to Bark, WeCom, DingTalk, Feishu, Telegram, Web Push (UnifiedPush) and custom webhooks
---

Notification channels push what matters to your phone or team chat: verification codes, important mail, drafts awaiting approval, mailbox connection problems, daily and weekly reports.

Go to **Notifications → Channels** (the navigation bar shows it as **Alerts**). A channel can be used in two ways:

- **Subscribe to events**: pushed automatically when the event happens
- **Called by rules**: the **Send notification** action in [inbox rules](/docs/automation/rules/)

## Supported channels

### Bark (iPhone)

1. Install the Bark app on your iPhone
2. Copy the push URL from its home screen, like `https://api.day.app/XXXX/`
3. Enter the `XXXX` part as the **Key**

Change **Server** for a self-hosted Bark server. For verification codes, Bark **copies the code automatically**, ready to paste.

### WeCom

1. Open the group chat that should receive notifications and tap "…" in the top right
2. Choose "Message push" (or "Group robot") → Add robot
3. Copy the robot's **webhook URL**

### DingTalk

1. Group settings → Robots → Add robot → Custom (via webhook)
2. Pick one security option: **Custom keywords** with `DaMail`, or **Signature** and copy the secret starting with `SEC`
3. Copy the **webhook URL**; with signatures, enter the secret as the signing secret

### Feishu / Lark

1. Group settings → Bots → Add bot → Custom bot
2. Copy the **webhook URL**
3. If signature verification is on, copy the secret into **Signing secret**

### Telegram

1. Message [@BotFather](https://t.me/BotFather) with `/newbot` and copy the **bot token**
2. Send your bot a message
3. Open `https://api.telegram.org/bot<Token>/getUpdates` and copy `chat.id` into **Chat ID** (a number for you, starting with `-` for groups)

If your server can't reach Telegram directly, set **API base** to a reverse proxy.

### Custom webhook

Push to your own service (n8n, Home Assistant and so on):

- `POST` JSON: `{ event, title, body, url, data, timestamp }`
- The `x-damail-event` header carries the event name
- With a secret set: `x-damail-signature: sha256=<HMAC-SHA256(secret, raw body)>`

See [REST API · Webhook](/docs/rest-api/#webhook) for the format and a verification example.

### Web Push (UnifiedPush)

Real-time notifications for Android and other clients without FCM. DaMail encrypts each message with the Web Push protocol (RFC 8030, 8291, 8292) and posts it to the address the client registered, for example through a [UnifiedPush](https://unifiedpush.org/) distributor such as [ntfy](https://ntfy.sh/).

- The channel is **created automatically** when the client registers; you can't add one by hand in the web app. Existing ones can be renamed, re-subscribed to events, enabled or disabled, tested and deleted
- Pick a distributor to receive the pushes: [ntfy](https://ntfy.sh/) works on any phone but keeps its own background connection; [gCompat-UP](https://codeberg.org/UnifiedPush/fcm-distributor) (`org.unifiedpush.distributor.fcm`) delivers through FCM on phones with Google Play services, with no extra background connection
- A client first calls `GET /api/admin/channels/webpush/vapid` with a web session to get the instance's VAPID public key, then creates the `webpush` channel; see [REST API · Web Push](/docs/rest-api/#web-push)
- The VAPID key pair is generated the first time it is needed and stored in the database with the private key encrypted. It is never rotated automatically, because that would invalidate every existing subscription
- The content is the same as for webhooks; above 3800 bytes, `data` is dropped first, then `body` is shortened
- When the push service answers 404 / 410 (app uninstalled or unsubscribed), the channel is deleted automatically
- The private-address rule below applies too: set `ALLOW_PRIVATE_WEBHOOKS=true` if the push service (a self-hosted ntfy, for example) is on an internal network

:::note[Private addresses]
Pushing to private addresses (`10.x`, `192.168.x`, `localhost` and so on) is blocked by default, so channels can't be used to probe your network. Set `ALLOW_PRIVATE_WEBHOOKS=true` if you really need to push to an internal service.
:::

## Events

| Group | Event | When |
|---|---|---|
| Incoming | `message.received` | New mail in the inbox (every message) |
| Incoming | `message.important` | New mail marked high priority by AI |
| Incoming | `message.verification` | A verification code arrived (including ones that land in junk) |
| Sending | `draft.pending` | The AI assistant, an inbox rule or an agent submitted mail for approval |
| Sending | `draft.sent` | Mail sent |
| Sending | `draft.failed` | Mail failed to send |
| Sending | `followup.due` | A [follow-up](/docs/automation/follow-ups/) is due and the sent mail has no reply yet |
| System | `account.error` | A mailbox connection went from OK to failing |
| Reports | `report.daily` | Daily mail report generated |
| Reports | `report.weekly` | Weekly mail report generated |

When an inbox rule calls a channel, webhooks receive the event name `rule.matched`, with the rule's ID and name in `data.rule`.

A channel with no events ticked is only used by inbox rules.

## Delivery

- **One push per message per channel**: if several events apply, the most specific wins (verification > important > new mail); a channel already notified by a rule isn't notified again by events
- **Disabled channels are skipped**: events and inbox rules don't push to them, and nothing is added to the delivery history
- **Retries**: failed pushes are retried after 30 seconds, 1 minute and 2 minutes — 4 attempts in total
- **Delivery history**: **Notifications → Delivery log** lists pushes across all channels, filterable by channel, status and event, with content and any error. Each channel also has its own **Delivery history**
- **Send test**: check that it arrives before saving

## Suggested setups

| Goal | Setup |
|---|---|
| Verification codes on your phone | Bark channel subscribed to `message.verification` |
| Important mail alerts | WeCom / DingTalk / Feishu group subscribed to `message.important` |
| Approving agent-written mail | Subscribe to `draft.pending`, then approve in the web app |
| Know when a mailbox drops | Subscribe to `account.error` (fires after an app password expires or a password changes) |
| Morning digest | Subscribe to `report.daily` |
| Alerts for one sender | An inbox rule matching the sender with a **Send notification** action |
