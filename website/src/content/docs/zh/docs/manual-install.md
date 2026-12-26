---
title: 不用 Docker 部署
description: 用自己的 PostgreSQL 和 Node.js 从源码部署 DaMail
---

推荐用 [Docker 部署](/zh/docs/quick-start/)：安装和升级都只要一条命令。服务器上不能用 Docker 时，再按这一页操作。

下面的命令以 Debian / Ubuntu 和 systemd 为例，其他系统请换成对应的包名和服务管理方式。

## 准备

| 依赖 | 要求 |
|---|---|
| Node.js | 22 或更高版本 |
| pnpm | 使用仓库 `package.json` 里 `packageManager` 写的版本，下面用 Corepack 自动选择 |
| PostgreSQL | 15 或更高版本，数据库编码必须是 UTF-8 |
| `pg_trgm` 扩展 | **必需**，用于搜索。它是 PostgreSQL 自带的扩展，但有些系统要单独装 |
| `git`、`openssl` | 下载代码、生成密钥 |

不需要 pgvector：Docker 部署用的数据库镜像里带了它，但 DaMail 没有用到。

安装 PostgreSQL：

```bash
sudo apt install postgresql git openssl
```

Debian / Ubuntu 的 `postgresql` 包已经包含 `pg_trgm`；Fedora / RHEL 还要装 `postgresql-contrib`。系统自带的 PostgreSQL 低于 15 时，请从 [PostgreSQL 官方软件源](https://www.postgresql.org/download/)安装。

检查版本和扩展，第二条应输出一行 `pg_trgm`：

```bash
node -v
sudo -u postgres psql -c "SELECT name, default_version FROM pg_available_extensions WHERE name = 'pg_trgm'"
```

## 1. 创建数据库

先生成一个数据库密码并记下来。只含字母和数字，写进连接地址时不用转义：

```bash
openssl rand -hex 24
```

创建账号（按提示输入刚才的密码）和数据库：

```bash
sudo -u postgres createuser --pwprompt damail
sudo -u postgres createdb --owner=damail --encoding=UTF8 --locale=C.UTF-8 --template=template0 damail
```

`damail` 账号必须是这个数据库的所有者。表结构和 `pg_trgm` 会在 DaMail 第一次启动时自动创建，不用手动执行 SQL。

`--locale` 不要设成 `C` 或 `POSIX`，否则中文等非英文内容用不上搜索索引，邮件多了以后搜索会很慢。建库后不能再改。

## 2. 下载并构建

```bash
sudo install -d -o "$USER" /opt/damail
git clone https://github.com/gopkg-dev/damail.git /opt/damail
cd /opt/damail
git checkout "$(git describe --tags --abbrev=0)"   # 切换到最新的正式版本
```

安装依赖并构建：

```bash
sudo corepack enable
pnpm install --frozen-lockfile
pnpm build
```

构建结果在 `server/dist` 和 `web/dist`。运行时只需要这两个目录和 Node.js，不需要 `node_modules`，所以也可以在别的电脑上构建，再把它们复制到服务器。

## 3. 填写配置

生成 `MASTER_KEY`：

```bash
openssl rand -hex 32
```

新建 `/etc/damail.env`：

```ini
DATABASE_URL=postgres://damail:数据库密码@127.0.0.1:5432/damail
MASTER_KEY=刚才生成的密钥
DATA_DIR=/var/lib/damail
WEB_DIST=/opt/damail/web/dist
HOST=127.0.0.1
PORT=8787
PUBLIC_URL=https://mail.example.com
# 通过 HTTPS 访问时设为 true；只在本机用 http 试用时设为 false
COOKIE_SECURE=true
NODE_ENV=production
```

文件里有密钥，只让 root 能读：

```bash
sudo chown root:root /etc/damail.env
sudo chmod 600 /etc/damail.env
```

| 变量 | 说明 |
|---|---|
| `DATA_DIR` | 保存原始邮件和附件的目录，默认是运行目录下的 `data` |
| `WEB_DIST` | 网页文件的目录，**必须填写**，否则打开网页会跳转到开发用的地址 |
| `HOST` | 监听地址。**不填会监听所有网卡**（`0.0.0.0`），用反向代理时应设为 `127.0.0.1` |
| `PORT` | 监听端口，默认 `8787` |

其他可选变量见[配置](/zh/docs/configuration/)。`POSTGRES_PASSWORD` 和 `DAMAIL_` 开头的变量只用于 Docker，这里不用填。

:::caution[务必备份 MASTER_KEY]
邮箱授权码用它加密保存。丢失后已保存的授权码无法解密，只能逐个重新填写。
:::

## 4. 启动并开机自启

创建运行 DaMail 的系统账号：

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin damail
```

新建 `/etc/systemd/system/damail.service`。`ExecStart` 里的 Node.js 路径换成 `command -v node` 输出的路径：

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

`StateDirectory` 会自动创建 `/var/lib/damail` 并设好权限。`ProtectHome` 会让服务读不到 `/home`，所以 Node.js 不能装在个人目录里（例如 nvm）。

启动并检查：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now damail
curl http://127.0.0.1:8787/healthz
```

然后按[快速开始](/zh/docs/quick-start/#3-配置反向代理)配置反向代理，打开您的域名创建管理员账号。

:::note[不用 systemd]
DaMail 不会自己读取 `.env` 文件。手动运行时要用 `--env-file` 指定：`node --env-file=damail.env server/dist/index.js`。
:::

## 升级

先[备份](#备份)，再切换到新版本、重新构建并重启。数据库迁移在启动时自动执行。

```bash
cd /opt/damail
git fetch --tags origin main
git checkout "$(git describe --tags --abbrev=0 origin/main)"
pnpm install --frozen-lockfile
pnpm build
sudo systemctl restart damail
```

不支持降级：新版本修改过数据库后，要退回旧版本只能恢复升级前的备份。

## 备份

需要备份三样：数据库、数据目录和 `/etc/damail.env`。

```bash
mkdir -p -m 700 damail-backup   # 只有当前用户能打开
sudo -u postgres pg_dump --format=custom damail > damail-backup/damail.dump
sudo tar -czf damail-backup/damail-data.tar.gz -C /var/lib damail
```

备份里有未加密的邮件，`/etc/damail.env` 里有 `MASTER_KEY`。请分开存放，注意事项见[备份](/zh/docs/quick-start/#备份)。

## 常见问题

先看日志：

```bash
sudo journalctl -u damail -n 50
```

| 现象 | 原因和处理 |
|---|---|
| `extension "pg_trgm" is not available` | 没装 `pg_trgm`。Fedora / RHEL 安装 `postgresql-contrib`，再重启 DaMail |
| `permission denied for database` | `damail` 不是数据库的所有者：`sudo -u postgres psql -c "ALTER DATABASE damail OWNER TO damail"` |
| `password authentication failed` | `DATABASE_URL` 里的密码不对，或者环境变量没有加载 |
| `ECONNREFUSED` | PostgreSQL 没有启动，或者地址、端口不对 |
| 打开网页跳转到 `localhost:5180` | 没有设置 `WEB_DIST` |
| 登录后又回到登录页 | 用 `http://` 访问时 `COOKIE_SECURE` 应为 `false` |
| 找不到 `corepack` | Node.js 25 起不再自带，先运行 `sudo npm install -g corepack` |

## 关于 embedded PostgreSQL

DaMail 没有内置数据库，也不提供 embedded PostgreSQL。它只需要一个 `DATABASE_URL`，所以用其他工具启动的 PostgreSQL 只要满足上面的要求就能连接。这种方式适合试用；长期使用请安装独立的 PostgreSQL，方便备份和升级。
