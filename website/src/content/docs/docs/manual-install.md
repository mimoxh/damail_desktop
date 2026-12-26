---
title: Install without Docker
description: Run DaMail from source with your own PostgreSQL and Node.js
---

We recommend [installing with Docker](/docs/quick-start/), where setup and upgrades take one command. Use this page if you can't run Docker on your server.

The commands below are for Debian / Ubuntu with systemd. On other systems, use the matching package names and service manager.

## Requirements

| Dependency | Version |
|---|---|
| Node.js | 22 or later |
| pnpm | The version in `packageManager` in the repository's `package.json`. The steps below use Corepack to pick it for you |
| PostgreSQL | 15 or later, with a UTF-8 database |
| `pg_trgm` extension | **Required** for search. It ships with PostgreSQL, but some systems package it separately |
| `git`, `openssl` | To download the code and generate keys |

You don't need pgvector. The database image used by the Docker setup includes it, but DaMail doesn't use it.

Install PostgreSQL:

```bash
sudo apt install postgresql git openssl
```

On Debian / Ubuntu the `postgresql` package already includes `pg_trgm`. On Fedora / RHEL, also install `postgresql-contrib`. If your system ships a PostgreSQL older than 15, install it from the [official PostgreSQL repositories](https://www.postgresql.org/download/).

Check the version and the extension. The second command should print a `pg_trgm` row:

```bash
node -v
sudo -u postgres psql -c "SELECT name, default_version FROM pg_available_extensions WHERE name = 'pg_trgm'"
```

## 1. Create the database

Generate a database password and keep a note of it. It contains only letters and digits, so it needs no escaping in the connection URL:

```bash
openssl rand -hex 24
```

Create the role (enter that password when asked) and the database:

```bash
sudo -u postgres createuser --pwprompt damail
sudo -u postgres createdb --owner=damail --encoding=UTF8 --locale=C.UTF-8 --template=template0 damail
```

The `damail` role must own this database. DaMail creates the tables and enables `pg_trgm` the first time it starts, so there is no SQL to run by hand.

Don't set `--locale` to `C` or `POSIX`. Chinese and other non-English text would then bypass the search index, and searches get slow as mail builds up. You can't change this after the database is created.

## 2. Download and build

```bash
sudo install -d -o "$USER" /opt/damail
git clone https://github.com/gopkg-dev/damail.git /opt/damail
cd /opt/damail
git checkout "$(git describe --tags --abbrev=0)"   # switch to the latest release
```

Install the dependencies and build:

```bash
sudo corepack enable
pnpm install --frozen-lockfile
pnpm build
```

The output is in `server/dist` and `web/dist`. DaMail needs only those two folders and Node.js at runtime, not `node_modules`, so you can also build on another computer and copy them to the server.

## 3. Configure

Generate a `MASTER_KEY`:

```bash
openssl rand -hex 32
```

Create `/etc/damail.env`:

```ini
DATABASE_URL=postgres://damail:your-database-password@127.0.0.1:5432/damail
MASTER_KEY=the-key-you-just-generated
DATA_DIR=/var/lib/damail
WEB_DIST=/opt/damail/web/dist
HOST=127.0.0.1
PORT=8787
PUBLIC_URL=https://mail.example.com
# true when served over HTTPS; false if you are only trying it locally over http
COOKIE_SECURE=true
NODE_ENV=production
```

The file contains secrets, so let only root read it:

```bash
sudo chown root:root /etc/damail.env
sudo chmod 600 /etc/damail.env
```

| Variable | Description |
|---|---|
| `DATA_DIR` | Where raw messages and attachments are stored. Defaults to `data` in the working directory |
| `WEB_DIST` | Folder with the web app. **Required**: without it, opening DaMail redirects to a development address |
| `HOST` | Listen address. **If unset, DaMail listens on all interfaces** (`0.0.0.0`). Use `127.0.0.1` behind a reverse proxy |
| `PORT` | Listen port, `8787` by default |

See [Configuration](/docs/configuration/) for the optional variables. `POSTGRES_PASSWORD` and the variables starting with `DAMAIL_` are only for Docker, so leave them out here.

:::caution[Back up MASTER_KEY]
Mailbox passwords are encrypted with it. If you lose it, stored passwords cannot be decrypted and every mailbox has to be re-entered.
:::

## 4. Run it as a service

Create a system account for DaMail:

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin damail
```

Create `/etc/systemd/system/damail.service`. In `ExecStart`, use the Node.js path that `command -v node` prints:

```ini
[Unit]
Description=DaMail
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=damail
EnvironmentFile=/etc/damail.env
WorkingDirectory=/opt/damail
ExecStart=/usr/bin/node server/dist/index.js
Restart=always
RestartSec=5
StateDirectory=damail
StateDirectoryMode=0700
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
```

`StateDirectory` creates `/var/lib/damail` with the right permissions. `ProtectHome` hides `/home` from the service, so Node.js can't be installed in a home directory (nvm does this, for example).

Start it and check that it's up:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now damail
curl http://127.0.0.1:8787/healthz
```

Then set up the reverse proxy as described in the [quick start](/docs/quick-start/#3-reverse-proxy), open your domain and create the admin account.

:::note[Without systemd]
DaMail does not read `.env` files by itself. When you start it by hand, pass the file with `--env-file`: `node --env-file=damail.env server/dist/index.js`.
:::

## Upgrade

[Back up](#backups) first, then switch to the new version, rebuild and restart. Database migrations run on startup.

```bash
cd /opt/damail
git fetch --tags origin main
git checkout "$(git describe --tags --abbrev=0 origin/main)"
pnpm install --frozen-lockfile
pnpm build
sudo systemctl restart damail
```

Downgrading is not supported. Once a new version has changed the database, the only way back is to restore the backup you made before upgrading.

## Backups

Back up three things: the database, the data directory and `/etc/damail.env`.

```bash
mkdir -p -m 700 damail-backup   # only you can open it
sudo -u postgres pg_dump --format=custom damail > damail-backup/damail.dump
sudo tar -czf damail-backup/damail-data.tar.gz -C /var/lib damail
```

The backups contain unencrypted mail, and `/etc/damail.env` contains `MASTER_KEY`, so store them apart. See [Backups](/docs/quick-start/#backups) for the details.

## Troubleshooting

Start with the logs:

```bash
sudo journalctl -u damail -n 50
```

| Symptom | Cause and fix |
|---|---|
| `extension "pg_trgm" is not available` | `pg_trgm` isn't installed. On Fedora / RHEL, install `postgresql-contrib`, then restart DaMail |
| `permission denied for database` | `damail` doesn't own the database: `sudo -u postgres psql -c "ALTER DATABASE damail OWNER TO damail"` |
| `password authentication failed` | The password in `DATABASE_URL` is wrong, or the environment variables weren't loaded |
| `ECONNREFUSED` | PostgreSQL isn't running, or the address or port is wrong |
| Opening DaMail redirects to `localhost:5180` | `WEB_DIST` isn't set |
| Signing in takes you back to the sign-in page | `COOKIE_SECURE` must be `false` when you use `http://` |
| `corepack` not found | Node.js 25 and later no longer include it. Run `sudo npm install -g corepack` first |

## About embedded PostgreSQL

DaMail has no built-in database and doesn't provide an embedded PostgreSQL. All it needs is a `DATABASE_URL`, so it can use a PostgreSQL started by another tool as long as it meets the requirements above. That works well for a trial. For long-term use, install PostgreSQL separately so it's easier to back up and upgrade.
