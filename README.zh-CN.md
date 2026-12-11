<div align="center">

<img src="website/public/favicon.svg" width="80" height="80" alt="DaMail logo" />

# DaMail Desktop

**[DaMail](https://github.com/gopkg-dev/damail) 非官方社区 Windows 桌面端**

在 Windows 上原生管理你的所有邮箱——免 Docker 本机开箱即用，也可随时连接自托管服务器，并安全接入 AI Agent。

[English](README.md) | **简体中文**

[![Release](https://img.shields.io/badge/release-desktop--v0.1.0-1677ff)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.1.0)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20x64-0078D6?logo=windows&logoColor=white)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.1.0)
[![Tauri v2](https://img.shields.io/badge/built%20with-Tauri%20v2-24C8DB?logo=tauri&logoColor=white)](desktop/README.md)
[![Upstream](https://img.shields.io/badge/upstream-gopkg--dev%2Fdamail%20v0.6.0-6e5494)](https://github.com/gopkg-dev/damail)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[下载安装包 (`desktop-v0.1.0`)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.1.0) · [桌面端架构说明](desktop/README.md) · [问题反馈](https://github.com/mimoxh/damail_desktop/issues) · [原版上游文档](https://damail.app/zh/docs/)

</div>

> [!NOTE]
> **致谢与定位声明**
>
> 本仓库（`mimoxh/damail_desktop`）基于上游开源项目 [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail)（MIT License，`Copyright (c) 2026 Karen`）构建，为**非官方社区 Windows 桌面端（Unofficial Community Windows Desktop Edition）**。
>
> 桌面端安装、窗口顶栏、系统托盘、原生通知、快捷键、本机服务或打包等相关问题，请统一提交至 [`mimoxh/damail_desktop/issues`](https://github.com/mimoxh/damail_desktop/issues)，**请勿向原版上游仓库提交桌面端问题**。

---

## 一键下载与环境要求

前往 GitHub Releases 获取最新 Windows 离线安装包：

- **最新版本：** [Releases (`desktop-v0.1.0`)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.1.0)
- **安装包：** `DaMail Desktop_0.1.0_x64-setup.exe`（约 46 MB，免 Docker 开箱即用）
- **系统要求：** Windows 10 / 11（64 位 x64），内置 Microsoft Edge WebView2

后续升级直接运行新版安装包覆盖安装即可，本机数据库、邮件存储、主密钥与偏好设置均会自动保留。

## 核心特性

1. **双模式运行（本机免 Docker 一体机 / 连接远程自托管服务器）**
   - **本机服务**：内置便携 PostgreSQL 17（含 `pg_trgm`）与 Node.js 22，仅绑定 `127.0.0.1`，无需安装 Docker 即可开箱使用。主密钥与登录会话经系统级加密（Windows DPAPI）保存，支持主密钥备份与导入恢复，并直出本地 `http://127.0.0.1:8787/mcp` 供 Claude、Cursor、Orca 等 AI 工具接入。
   - **远程服务器**：可随时无刷新切换连接局域网 NAS 或云端自托管 DaMail 服务器，按服务器地址独立隔离加密会话。
2. **原生 Windows 11 桌面体验**
   - 一体化 `32px` 窗口顶栏、关闭窗口驻留系统托盘、开机静默自启、自定义全局唤起快捷键。
   - Windows 11 原生交互式通知，支持后台一键**复制验证码**与**标为已读**（不抢占当前窗口焦点）、定时免打扰、按邮箱与 AI 重要邮件过滤，以及任务栏未读数字角标。
3. **上游零侵入架构**
   - 全部衍生客户端代码严格收敛在 `crates/damail-core/`、[`desktop/`](desktop/README.md) 与 `mobile/` 目录，上游 `server/` 与 `web/` 保持 **0 行改动**，可随时无冲突同步上游新特性。

更多架构设计、安全机制与发布规范请查看 [`desktop/README.md`](desktop/README.md)。

## 从源码构建与验证

**前置环境：** Windows 10 / 11（x64）、Node.js 22+、pnpm 12.6+、Rust（MSVC 工具链）、Edge WebView2。

```powershell
# 1. 克隆 desktop 分支并安装依赖
git clone -b desktop https://github.com/mimoxh/damail_desktop.git
cd damail_desktop
pnpm install
pnpm --dir desktop install

# 2. 准备并校验本机离线运行时（Node.js 22 + 便携 PostgreSQL 17 + 服务端产物，强制 SHA256 校验）
pnpm --dir desktop run prepare:runtime

# 3. 启动桌面端开发模式
pnpm run desktop:dev
```

运行类型检查与单元测试（上游 + 桌面端 TypeScript + Rust）：

```powershell
pnpm typecheck
pnpm --filter web test
pnpm --dir desktop run test
```

构建正式版程序与 Windows NSIS 安装包（执行 `tauri build`）：

```powershell
pnpm run desktop:build
# 等价于：pnpm --dir desktop run build
# （依次执行 prepare:runtime -> typecheck & vite build -> tauri build）
```

构建产物位于：`desktop/src-tauri/target/release/bundle/nsis/DaMail Desktop_<version>_x64-setup.exe`。

---

## 关于原版 DaMail

DaMail 是由 [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail) 维护的开源、自托管多邮箱聚合服务：把你名下的所有邮箱同步到一处，提供 AI 分析与自动化能力，再通过 MCP 和 REST API 按权限、可审计地交给 AI Agent 使用。

<sub>名字读作「哒咩」（日语 だめ，“不行”）：没有你点头（逐封批准，或亲手授予 <code>send</code> 权限），Agent 一封信也发不出去。</sub>

### 为什么是 DaMail

- **一个收件箱管所有邮箱**：支持 Gmail、Outlook、iCloud、QQ 邮箱、网易 163、腾讯企业邮、阿里企业邮以及任意 IMAP 邮箱，实时同步、会话归并、中文搜索，操作写回邮箱服务器。
- **AI 为你干活**：分类、判断优先级、写摘要，提取验证码、账单和待办。支持 Claude、OpenAI、任意 OpenAI 兼容接口或本地模型，默认关闭。
- **给 Agent 的只是你授予的权限**：Claude Code、Claude Desktop、Cursor、ChatGPT 等 Agent 使用按权限与邮箱范围签发的凭证；Agent 起草的邮件默认进入待审批。
- **数据在自己手里**：邮箱凭证由你自己的主密钥加密，HTML 邮件在沙箱中渲染并拦截远程图片，中间无第三方中转服务。

### 原版核心功能一览

| | |
|---|---|
| **邮件** | IMAP IDLE 实时推送、Microsoft Graph、列表快捷同步、会话归并、跨文件夹去重、中文搜索、富文本写信、按账号发件别名、签名、延迟发送可撤销、定时发送 |
| **钓鱼邮件检测（测试版）** | 默认使用本地离线规则，可选 AI 辅助判断。风险邮件集中展示，打开风险链接前会要求确认。 |
| **AI** | 邮件分析（分类、优先级、是否需回复与「无需回复」标记/恢复、摘要、关键信息提取）、AI 渠道自定义请求头、自定义标签推荐、自然语言搜索、带引用来源的站内助手、一键翻译、用量与费用统计 |
| **自动化** | 支持 AI 条件和试运行的收信规则，推送到 Bark / 企业微信 / 钉钉 / 飞书 / Telegram / Webhook，日报周报、邮件统计、等回复追踪与跟进提醒 |
| **订阅管理** | 按打开率找出很少打开的订阅邮件，一键退订（RFC 8058），不用打开发件方网站 |
| **开放接口** | MCP Server（Streamable HTTP）、REST API、按权限划分的 API Key、供 ChatGPT 等客户端使用的 MCP OAuth、HMAC 签名的 Webhook、审计日志 |

### 接入 AI Agent

1. 在 DaMail 的「设置 → API Key」创建一个 Key，勾选所需权限（`read`、`organize`、`draft`、`send`、`automation`）及可访问邮箱。
2. 将 MCP 地址填入你的客户端（本机模式直接填 `http://127.0.0.1:8787/mcp`，远程模式填你的服务器地址）：

**Claude Code**

```bash
claude mcp add --transport http damail http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer dm_xxx"
```

**Claude Desktop、Cursor、Orca 等 MCP 客户端**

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

### 远程自托管部署（Docker）

如需将 DaMail 部署在 Linux 服务器或 NAS 上（桌面端可随时切换远程模式直连），可使用原版 Docker 一键脚本：

```bash
curl -fsSL https://damail.app/install.sh | sh
```

完整原版文档请访问 **[damail.app/zh/docs](https://damail.app/zh/docs/)**。

### 工作原理

```mermaid
flowchart LR
  subgraph 邮箱服务商
    IMAP[IMAP / SMTP]
    Graph[Microsoft Graph]
  end
  subgraph DaMail
    Sync[同步与发送]
    Jobs[AI 分析 · 规则 · 报告]
    API[网页 · MCP · REST API]
  end
  DB[(PostgreSQL)]
  LLM[模型服务商<br/>或本地模型]
  Agents[Claude · ChatGPT · Cursor · Orca]
  Notify[桌面通知 · Bark · 企业微信<br/>钉钉 · 飞书 · Telegram · Webhook]

  IMAP <--> Sync
  Graph <--> Sync
  Sync --> DB
  Jobs <--> DB
  Jobs <--> LLM
  Jobs --> Notify
  API <--> DB
  Agents <-->|API Key / OAuth| API
```

## 开源许可与致谢

- 遵循 [MIT License](LICENSE)，完整保留原版上游版权声明（`Copyright (c) 2026 Karen`）。
- 衷心感谢上游项目 [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail) 作者与所有贡献者。
- 桌面端内置运行时与第三方依赖许可清单见 [`desktop/THIRD_PARTY_NOTICES.md`](desktop/THIRD_PARTY_NOTICES.md)。
