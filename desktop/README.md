# DaMail Desktop (Windows · 非官方社区桌面端)

[English README](../README.md) · [简体中文 README](../README.zh-CN.md) · [下载 `desktop-v0.6.0`](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.6.0) · [问题反馈](https://github.com/mimoxh/damail_desktop/issues)

> [!NOTE]
> **社区非官方衍生声明**：本桌面客户端由 [`mimoxh/damail_desktop`](https://github.com/mimoxh/damail_desktop) 独立维护，基于上游开源项目 [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail)（MIT License，`Copyright (c) 2026 Karen`）构建。  
> 桌面端安装、窗口顶栏、托盘、通知、快捷键、本机服务、WebView 或打包相关问题请统一提交至 [`mimoxh/damail_desktop/issues`](https://github.com/mimoxh/damail_desktop/issues)，**请勿向原版上游仓库提交桌面端问题**。

---

## 下载与环境要求

- **正式版下载**：前往 [Releases (`desktop-v0.6.0`)](https://github.com/mimoxh/damail_desktop/releases/tag/desktop-v0.6.0) 下载包含本机服务的 `DaMail Desktop_0.6.0_x64-setup.exe`，或下载独立程序 `damail-desktop.exe` 连接远程服务器。
- **适用系统**：Windows 10 / 11（64 位 x64），依赖系统内置 Microsoft Edge WebView2。

## 架构概览

- **本地内置前端 + Rust 本机回环安全代理网关**：
  - `desktop/` 通过 Vite 路径别名直接复用 `../web/src` 的 React 19 + Ant Design 6 组件、主题引擎（浅色 / 深色 / 跟随系统、8 套 `--mh-accent` 主题色、圆角 / 边框 / 玻璃效果 / 组件大小）与中/英国际化资源，离线内置打包进客户端，启动即开界面；
  - Rust 端在固定本机回环端口（默认持久复用，冲突时自动回退可用端口，确保 `localStorage` 外观偏好跨重启保留）启动异步 `hyper` + `reqwest` 安全代理网关：每次启动随机生成 `HttpOnly; SameSite=Strict` 网关会话 Cookie，配合 `Origin` / `Sec-Fetch-Site` 校验、并发连接上限、严格 CSP 与 `X-Content-Type-Options: nosniff` 隔离本机其他浏览器访问；
  - 关闭 `withGlobalTauri`，前端统一通过 `@tauri-apps/api` 模块通信；OAuth 授权窗口运行在零 IPC 权限受限子窗口中并在启动/退出时清扫临时 Cookie；
  - `/api/*` 与 `/healthz` 透明反向代理至当前激活的本机或远程 DaMail 服务，SSE 实时流（`/api/v1/events`）逐块透传并支持指数退避重连与静默超时重建。
- **双模式无缝切换（本机服务 / 远程服务器）**：
  - **本机服务（Standalone）**：内置便携 PostgreSQL 17（启用 `pg_trgm` 与自动日志轮转）+ Node.js 22 LTS + 上游服务端 ESM 打包产物，仅绑定 `127.0.0.1`，**免 Docker 开箱即用**；内置进程存活巡检（Watchdog）、Windows Job Object 生命周期绑定、本地服务日志 64KB 尾部流式读取与自动轮转、`--shutdown-engine` 静默停机、DPAPI 加密主密钥备份与导入恢复，以及本地 MCP 地址（`http://127.0.0.1:8787/mcp`）直连；
  - **远程服务器（Remote）**：支持随时无刷新切换局域网 NAS 或云端 DaMail 服务器，支持多服务器配置管理、连通性探测、HTTP 风险确认及按源独立隔离的 Windows DPAPI 加密会话持久化。
- **上游零侵入架构**：全部桌面端代码收敛在 `desktop/`，`server/`、`web/` 与 `.github/workflows/` 保持 **0 文件、0 行改动**，可随时无冲突同步 `upstream/main`。

## 核心特性一览

1. **原生 Windows 11 一体化窗口顶栏**：
   - 无系统白边框（`decorations: false`、`shadow: true`）配合 Win11 DWM 原生圆角与界面视觉融合；
   - 固定 `32px`（`--desktop-titlebar-height`）顶栏与 `46×32px` 贴边三键，支持最大化状态跨重启恢复、失焦降对比度与 Windows 11 官方关闭红（`#c42b1c`）。
2. **连接与登录同页合一**：
   - 延续上游 `AuthPage` 视觉风格，顶栏一键切换「本机服务」与「远程服务器」；
   - 本地加密会话有效时一键进入收件箱，全新服务自动切换管理员初始化流程，所有提示与错误遵循当前中/英语言。
3. **设置与通知内生融入**：
   - **本机桌面通知**（`/notify/desktop`）：融入左侧「通知」模块顶部，提供通知开关、提示音、任务栏未读数字角标、定时免打扰、新邮件提醒范围（全部 / AI 重要邮件）、验证码提醒与自动复制、每邮箱独立开关及事件提醒；内置未读高水位判新机制，避免旧未读误报与误覆写剪贴板；
   - **服务连接**（`/settings/connection`）：当前连接状态与延迟探测、本机服务启停/重启/端口设置/实时运行日志/MCP 地址/数据目录与主密钥备份导入、多远程服务器管理；
   - **桌面设置**（`/settings/desktop`）：开机自启、开机隐藏托盘、关闭窗口驻留托盘、全局唤起快捷键、版本更新检查与关于/更新日志（指向 `mimoxh/damail_desktop`）。
4. **Windows 11 原生交互式通知、任务栏角标与安全护栏**：
   - 启动时免 UAC 注册每用户 `AppUserModelId`，支持中/英双语交互式通知与后台静默快捷操作（「复制验证码」「标为已读」不抢焦点）；
   - Win32 `ITaskbarList3::SetOverlayIcon` 动态绘制任务栏未读数字角标；跳过高危钓鱼邮件（`risk === 'dangerous'`）的验证码提取与复制；
   - 跨源外链由系统默认浏览器打开；NSIS 安装钩子以 `-- "%1"` 注册每用户 `mailto:` 协议，升级/卸载前先优雅执行 `--shutdown-engine`。

---

## 目录结构

```text
desktop/
├── src/                  # React 19 + AntD 6 桌面壳与设置页（复用 ../web/src）
├── public/               # 静态资源（theme-boot.js 等，兼容严格 CSP）
├── runtime/              # 本机服务优雅退出引导脚本 (standalone-bootstrap.mjs)
├── scripts/              # 运行时准备与版本信息脚本 (prepare-standalone-runtime.mjs 等)
├── test/                 # 前端与文案/契约单元测试 (node:test)
└── src-tauri/            # Tauri v2 + Rust 后端（网关/本机引擎/通知/托盘/DPAPI/NSIS）
```

## 从源码构建与验证

前置环境：Windows 10 / 11（x64）、Node.js 22+、**pnpm 12.6+**、Rust（MSVC 工具链）、Edge WebView2。

```powershell
# 1. 安装依赖（根目录与桌面端）
pnpm install
pnpm --dir desktop install

# 2. 准备并校验本机离线运行时（Node 22 + 便携 PG17 + 上游服务端打包，强制 SHA256 校验）
pnpm --dir desktop run prepare:runtime

# 3. 启动开发模式（前端固定监听 127.0.0.1:1420）
pnpm run desktop:dev

# 4. 运行全量类型检查与单元测试（上游 + 桌面端 TS + Rust）
pnpm typecheck
pnpm --filter web test
pnpm --dir desktop run test
```

构建正式版程序与 Windows 离线 NSIS 安装包（执行 `tauri build`）：

```powershell
# 如需强制重新准备运行时，可先执行：pnpm --dir desktop run prepare:runtime -- --force
pnpm run desktop:build
# 或在 desktop 目录执行：pnpm --dir desktop run build
```

正式产物位于：
- 可执行文件：`desktop/src-tauri/target/release/damail-desktop.exe`
- Windows 离线 NSIS 安装包：`desktop/src-tauri/target/release/bundle/nsis/DaMail Desktop_<version>_x64-setup.exe`

## 发布规范（Release）

1. **零侵入核验**：发布前必须确认 `git diff main -- server web .github` 严格为空。
2. **供应链强校验**：`prepare-standalone-runtime.mjs` 强制校核 Node 与 PostgreSQL 安装包的 64 位 SHA256，并在 `resources/standalone/manifest.json` 记录 `nodeSha256`、`pgSha256`、`serverBundleSha256` 与 `bootstrapSha256`，随包附带 `node/LICENSE`、`pgsql/COPYRIGHT` 与 `THIRD_PARTY_NOTICES.md`。
3. **纯净正式包构建**：禁止开启 `smoke-test` feature，使用 `pnpm run desktop:build` 构建正式产物。
4. **GitHub Release 约定**：
   - Tag 格式严格使用 `desktop-vX.Y.Z`（例如 `desktop-v0.6.0`），与 `desktop/package.json`、`desktop/src-tauri/Cargo.toml` 及 `tauri.conf.json` 版本号保持一致，并避开上游 `v*` Docker workflow；
   - Release 必须上传 `*_x64-setup.exe` 安装包资产，客户端内置更新检测与更新日志页面据此识别桌面端正式版本；
   - 如需在本地隔离数据目录验收正式包，可通过环境变量 `DAMAIL_DESKTOP_DATA_DIR=<本地绝对路径>` 指定临时目录（自动拒绝远程 UNC 网络路径）。

## 开源许可与致谢

- 遵循 [MIT License](../LICENSE)，完整保留根目录 `LICENSE`（`Copyright (c) 2026 Karen`）。
- 桌面端依赖与内置运行时许可清单见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
