---
title: Quick start
description: Deploy DaMail with Docker Compose
---

## Requirements

- A server that stays on, with Docker and Docker Compose
- A domain and an HTTPS reverse proxy (Caddy, Nginx, …) — you can skip this to try it locally

If you can't use Docker on your server, see [Install without Docker](/docs/manual-install/).

:::tip[Where to host it]
Pick a region that can reach all your providers. Servers in mainland China cannot reach Gmail, while overseas servers may trigger login risk checks at QQ and 163. Hong Kong, Singapore or Japan work well for a mix of both.
:::

## One-line install

```bash
curl -fsSL https://damail.app/install.sh | sh
```

The script first asks which language to use for its messages (简体中文 or English). It then creates `damail/` in the current directory, downloads `docker-compose.yml`, writes a `.env` with a random `MASTER_KEY` and database password, then pulls the images, starts DaMail and waits until it is ready. Then open `http://localhost:8787` and create the admin account.

If you already have a domain, pass the public URL along:

```bash
curl -fsSL https://damail.app/install.sh | DAMAIL_PUBLIC_URL=https://mail.example.com sh
```

| Variable | Default | Notes |
|---|---|---|
| `DAMAIL_PUBLIC_URL` | `http://localhost:8787` | Public URL. If it starts with `https://`, `COOKIE_SECURE=true` is set for you |
| `DAMAIL_DIR` | `damail` | Install directory |
| `DAMAIL_PORT` | `8787` | Host port |
| `DAMAIL_BIND` | `127.0.0.1` | Listen address. Use `0.0.0.0` to serve directly without a reverse proxy |
| `DAMAIL_VERSION` | `latest` | Image version, such as `v0.1.0` |
| `DAMAIL_LANG` | asked | `zh` or `en` to skip the language prompt, for unattended installs |

- To read the script first: `curl -fsSLO https://damail.app/install.sh`, then `sh install.sh`
- An existing `.env` is never changed, so **running it again upgrades**
- If your user can't access Docker, use `sudo sh` instead of `sh`

**Back up `damail/.env`** once it's installed, then set up the reverse proxy in step 3 below. To install by hand instead, follow steps 1 and 2.

## 1. Download the config

```bash
mkdir damail && cd damail
curl -O https://raw.githubusercontent.com/gopkg-dev/damail/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/gopkg-dev/damail/main/.env.example
```

Edit `.env` and set at least:

```ini
# generate with: openssl rand -hex 32
MASTER_KEY=
POSTGRES_PASSWORD=use-a-strong-password
PUBLIC_URL=https://mail.example.com
# true when served over HTTPS
COOKIE_SECURE=true
```

:::caution[Back up MASTER_KEY]
Mailbox passwords are encrypted with it. If you lose it, stored passwords cannot be decrypted and every mailbox has to be re-entered.
:::

## 2. Start

```bash
docker compose pull && docker compose up -d
```

The image is `ghcr.io/gopkg-dev/damail` (linux/amd64, linux/arm64). Database migrations run on startup. By default it only listens on `127.0.0.1:8787`.

## 3. Reverse proxy

Proxy your domain to `http://127.0.0.1:8787` with HTTPS. **Turn off response buffering**, or live updates and MCP will stall.

Caddy:

```txt
mail.example.com {
  reverse_proxy 127.0.0.1:8787 {
    flush_interval -1
  }
}
```

Nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;
  proxy_read_timeout 1h;
}
```

## 4. Start using it

1. Open `https://mail.example.com` and create the admin account on first visit
2. Add mailboxes under **Settings → Accounts** — see [Mailboxes](/docs/mailboxes/)
3. For AI features, add a model under **AI → Models** — see [Models](/docs/ai/models/)
4. For agents, create a key under **Settings → API keys** — see [MCP](/docs/mcp/)

Signing out ends the account's sessions on **every device**, so the others have to sign in again. Changing the password signs out every device except the one you are using.

## Install as an app (PWA)

Open your DaMail instance over HTTPS to install it in a supported browser. Launching the installed DaMail icon opens the app in its own window.

- **Desktop Chrome / Edge**: use the install icon in the address bar or the browser's app installation menu.
- **Android Chrome**: choose **Add to Home screen** or **Install app** from the browser menu.
- **iPhone / iPad Safari**: open the Share menu and choose **Add to Home Screen**. Keep **Open as Web App** enabled if that option appears.

Local development also works over `http://localhost` or `http://127.0.0.1`. Access through a LAN IP address or domain requires HTTPS. The installed app still needs a network connection. Offline mail and background sync are unavailable.

## Android app (community)

[DaMail for Android](https://github.com/linusxiong/DaMail_Android) is an open-source native client built by the community. It is a third-party project that the DaMail team does not maintain, so please report problems with it in its own repository.

It needs Android 12 or later. Install it from [GitHub Releases](https://github.com/linusxiong/DaMail_Android/releases), Obtainium or its F-Droid repository, then sign in with the address of your instance and your DaMail account.

The app signs in with your DaMail password and gets the same access as the web app, so install it only if you trust it. If you lose the phone, change your password in the web app to sign it out, and delete its channel under **Notifications → Channels** so that it stops receiving notifications.

With DaMail v0.7.0 or later, the app can receive new mail notifications in real time over Web Push, even when it is in the background. What you need depends on the phone:

- **With Google Play services** (app version 1.3.1 or later): sign in and allow notifications. The app sets up push by itself, without another app
- **Without Google Play services**: install a [UnifiedPush](https://unifiedpush.org/) distributor such as [ntfy](https://ntfy.sh/), then open **Settings → Notifications** in the app, turn on **New mail** and tap **UnifiedPush**

In the web app, a channel named `DaMail Android · <phone model>` then appears under **Notifications → Channels**. Use **Send test** to check that it works.

On OnePlus and OPPO phones (ColorOS), also allow the app to auto-start in the system settings. Otherwise notifications stop when you swipe it away from the recent apps, until you open it again.

Your server must be able to reach the push service (Google FCM with Google Play services, or the ntfy server). Without push, the app checks for new mail about every 15 minutes. See [Web Push (UnifiedPush)](/docs/automation/notifications/#web-push-unifiedpush) for details.

## Desktop notifications

Open DaMail over HTTPS or on `localhost`. In **General → Appearance**, turn on **Desktop notifications** and allow notifications in your browser. The setting is off by default and saved separately for each user in this browser. Resetting the appearance leaves it unchanged.

Keep a DaMail tab or PWA window open. When you switch away, DaMail alerts you only to new unread Inbox messages from the last 3 days. Initial sync and sync cursor resets are silent.

An alert shows the sender and subject for a single message or a summary for a batch. Click it to open the conversation or Inbox. There is no background push after you close all DaMail windows and tabs.

## Backups

Back up the PostgreSQL volume (`db-data`), the DaMail data volume (`app-data`, raw messages and attachments) and your `.env`.

Volume backups contain unencrypted mail, so encrypt them before uploading them to cloud or other external storage. `.env` contains `MASTER_KEY`, so keep it apart from the volume backups. Anyone who has both can also decrypt your mailbox passwords and other saved credentials.

## Data encryption

| Storage | Data |
|---|---|
| Encrypted with `MASTER_KEY` | Mailbox passwords, app passwords and OAuth tokens; AI provider API keys and headers; proxy passwords; notification channel settings |
| Salted hash only | DaMail login passwords, which cannot be recovered |
| Not encrypted | Subjects, message bodies, contacts and drafts in the database; raw messages (`raw`) and draft attachments (`uploads`) in the data directory |

DaMail has to read your mail to sync, search and display it, so the key must be on the same machine as the app. Encrypting mail inside DaMail would therefore not stop someone who controls the server. To protect mail content:

- **Encrypt the disk** with LUKS on Linux, BitLocker on Windows or FileVault on macOS. This protects your data if a drive or computer is lost. Make sure the Docker volumes are on the encrypted disk.
- **Restrict access.** Default Docker volumes can usually be read only by administrators. If you map `/data` to a folder of your own, set its permissions so that only administrators and the account DaMail runs as (UID 1000 in the official image) can open it.
