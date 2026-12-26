---
title: 快速开始
description: 用 Docker Compose 部署 DaMail
---

## 准备

- 一台能长期运行的服务器，装好 Docker 和 Docker Compose
- 一个域名和 HTTPS 反向代理（Caddy / Nginx 等）；只在本机试用可以跳过

服务器上不能用 Docker 时，见[不用 Docker 部署](/zh/docs/manual-install/)。

:::tip[服务器放在哪里]
国内服务器连不上 Gmail；海外服务器登录 QQ / 163 可能触发异地登录风控。国内外邮箱混用时，建议放在香港、新加坡或日本。
:::

## 一键安装

```bash
curl -fsSL https://damail.app/install.sh | sh
```

运行后先选择安装过程的提示语言（简体中文 / English），然后脚本会在当前目录下创建 `damail/`，下载 `docker-compose.yml`，生成带随机 `MASTER_KEY` 和数据库密码的 `.env`，然后拉取镜像、启动并等待服务就绪。完成后打开 `http://localhost:8787` 创建管理员账号。

已经有域名时，把对外地址一起传进去：

```bash
curl -fsSL https://damail.app/install.sh | DAMAIL_PUBLIC_URL=https://mail.example.com sh
```

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DAMAIL_PUBLIC_URL` | `http://localhost:8787` | 对外访问地址；以 `https://` 开头时自动设置 `COOKIE_SECURE=true` |
| `DAMAIL_DIR` | `damail` | 安装目录 |
| `DAMAIL_PORT` | `8787` | 宿主机端口 |
| `DAMAIL_BIND` | `127.0.0.1` | 监听地址；不经反向代理直接对外时设为 `0.0.0.0` |
| `DAMAIL_VERSION` | `latest` | 镜像版本，如 `v0.1.0` |
| `DAMAIL_LANG` | 询问 | `zh` 或 `en`，跳过语言选择（无人值守安装时使用） |

- 想先看脚本再运行：`curl -fsSLO https://damail.app/install.sh`，看完再 `sh install.sh`
- 已有 `.env` 时脚本不会改动它，**再运行一次就是升级**
- 当前用户没有 Docker 权限时，用 `sudo sh` 代替 `sh`

装好后**务必备份 `damail/.env`**，再从下面第 3 步配置反向代理。不想用脚本的话，按第 1、2 步手动安装。

## 1. 下载配置

```bash
mkdir damail && cd damail
curl -O https://raw.githubusercontent.com/gopkg-dev/damail/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/gopkg-dev/damail/main/.env.example
```

编辑 `.env`，至少填好这几项：

```ini
# openssl rand -hex 32 生成
MASTER_KEY=
POSTGRES_PASSWORD=换成一个强密码
PUBLIC_URL=https://mail.example.com
# 通过 HTTPS 访问时设为 true
COOKIE_SECURE=true
```

:::caution[务必备份 MASTER_KEY]
邮箱授权码用它加密保存。丢失后已保存的授权码无法解密，只能逐个重新填写。
:::

## 2. 启动

```bash
docker compose pull && docker compose up -d
```

镜像来自 `ghcr.io/gopkg-dev/damail`（linux/amd64、linux/arm64）。数据库迁移在启动时自动执行。默认只监听 `127.0.0.1:8787`。

## 3. 配置反向代理

把域名代理到 `http://127.0.0.1:8787`，并开启 HTTPS。反向代理**必须关闭缓冲**，否则实时刷新和 MCP 会卡住。

Caddy：

```txt
mail.example.com {
  reverse_proxy 127.0.0.1:8787 {
    flush_interval -1
  }
}
```

Nginx：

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

## 4. 开始使用

1. 打开 `https://mail.example.com`，第一次访问时创建管理员账号
2. 在「设置 → 邮箱管理」添加邮箱，见[接入邮箱](/zh/docs/mailboxes/)
3. 需要 AI 功能时，在「智能 → 模型配置」配置模型，见[模型配置](/zh/docs/ai/models/)
4. 给 Agent 用：在「设置 → API Key」创建 Key，见 [MCP 接入](/zh/docs/mcp/)

退出登录会让这个账号在**所有设备**上下线，其他设备需要重新登录。修改密码后，当前设备保持登录，其他设备下线。

## 安装为应用（PWA）

通过 HTTPS 打开您的 DaMail 后，可以在支持的浏览器中将它安装为应用。安装后，使用 DaMail 图标启动，会以独立窗口打开。

- **桌面 Chrome / Edge**：使用地址栏的安装图标，或浏览器菜单中的「安装应用」入口。
- **Android Chrome**：在浏览器菜单中选择「添加到主屏幕」或「安装应用」。
- **iPhone / iPad Safari**：打开分享菜单，选择「添加到主屏幕」；若出现「作为网页 App 打开」选项，请保持开启。

本机开发可使用 `http://localhost` 或 `http://127.0.0.1`。通过局域网 IP 或域名访问时，请配置 HTTPS。安装后的应用仍需联网，暂不支持离线邮件和后台同步。

## 安卓应用（社区）

[DaMail for Android](https://github.com/linusxiong/DaMail_Android) 是社区开发的开源原生客户端。它是第三方项目，不由 DaMail 团队维护，使用中的问题请到它自己的仓库反馈。

需要 Android 12 或更高版本。可以从 [GitHub Releases](https://github.com/linusxiong/DaMail_Android/releases)、Obtainium 或它的 F-Droid 仓库安装，然后填写实例地址，用 DaMail 账号登录。

应用使用 DaMail 账号密码登录，拥有和网页版相同的权限，请确认信任后再安装。手机丢失时，请在网页上修改密码，让它下线，并在「通知 → 通知渠道」里删除它的渠道，避免它继续收到通知。

DaMail v0.7.0 及以上版本支持通过 Web Push 向它实时推送新邮件通知，应用在后台时也能收到。设置方法取决于手机：

- **有 Google Play 服务**（应用 1.3.1 及以上版本）：登录并允许通知即可。应用会自动设置好推送，不需要另装应用
- **没有 Google Play 服务**：先安装一个 [UnifiedPush](https://unifiedpush.org/) 分发器，例如 [ntfy](https://ntfy.sh/)，再到应用的「设置 → 通知」中打开「新邮件」，点「UnifiedPush」

之后网页的「通知 → 通知渠道」里会出现名为 `DaMail Android · <机型>` 的渠道，可以点「发送测试」确认能收到。

一加和 OPPO 手机（ColorOS）还需要在系统设置里允许应用「自启动」，否则把它从最近任务里划掉后就收不到通知，直到再次打开应用。

服务器需要能访问推送服务（有 Google Play 服务时是 Google FCM，用 ntfy 时是 ntfy 服务器）。没有推送时，应用大约每 15 分钟检查一次新邮件。详见 [Web Push（UnifiedPush）](/zh/docs/automation/notifications/#web-pushunifiedpush)。

## 桌面通知

通过 HTTPS 或 `localhost` 打开 DaMail，在「基础设置 → 外观设置」中开启「桌面通知」，并在浏览器中允许通知。开关默认关闭，按用户保存在当前浏览器中。恢复默认外观不会改变通知设置。

请保持 DaMail 标签页或 PWA 窗口打开。切换到其他标签页或窗口后，DaMail 只提醒收件箱中近 3 天的未读新邮件。首次同步和重建同步游标时不会弹出通知。

单封邮件显示发件人和主题，同一批多封邮件合并为一条提醒。点击通知可打开对应会话或收件箱。关闭所有 DaMail 标签页和窗口后，没有后台推送。

## 备份

需要备份的是：PostgreSQL 数据卷（`db-data`）、DaMail 数据卷（`app-data`，原始邮件和附件）以及 `.env`。

数据卷的备份里有未加密的邮件，上传到网盘等外部存储前请先加密。`.env` 里有 `MASTER_KEY`，请和数据卷的备份分开存放：两者都泄露时，保存的邮箱密码等凭证也能被解密。

## 数据加密

| 保存方式 | 数据 |
|---|---|
| 用 `MASTER_KEY` 加密 | 邮箱密码、授权码和 OAuth 令牌，AI 服务的 API Key 和请求头，代理密码，通知渠道配置 |
| 只保存加盐哈希 | DaMail 登录密码，无法还原 |
| 不加密 | 数据库里的邮件标题、正文、联系人和草稿，数据目录里的原始邮件（`raw`）和草稿附件（`uploads`） |

DaMail 需要在后台收信、搜索和显示附件，密钥只能和程序放在同一台机器上，所以由 DaMail 加密邮件也防不住能控制这台服务器的人。要保护邮件内容，建议：

- **加密磁盘**：Linux 用 LUKS，Windows 用 BitLocker，macOS 用 FileVault，防止硬盘或电脑丢失后数据被读取。请确认 Docker 数据卷也在加密的磁盘上。
- **限制访问**：默认的 Docker 数据卷一般只有管理员能读。如果把 `/data` 映射到自己的文件夹，请设置文件夹权限，只让 DaMail 的运行账号（官方镜像是 UID 1000）和管理员访问。
