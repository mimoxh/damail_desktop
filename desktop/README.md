# DaMail Desktop (Windows · 社区衍生客户端)

> **社区非官方衍生声明**：本桌面客户端由 [`mimoxh/damail_desktop`](https://github.com/mimoxh/damail_desktop) 社区仓库独立维护，基于上游开源项目 [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail)（MIT License，`Copyright (c) 2026 Karen`）衍生构建。  
> 桌面端安装、托盘、通知、快捷键、WebView 或打包相关问题请提交至 [mimoxh/damail_desktop/issues](https://github.com/mimoxh/damail_desktop/issues)，**请勿向原版上游仓库提交桌面壳问题**。

---

## 架构定位：模式 C（Tauri v2 双模渐进架构）

- **Phase 1（当前 MVP）**：基于 **Tauri v2（Rust + Edge WebView2）** 构建轻量 Windows 桌面端，连接你自托管的远程 / NAS / Docker DaMail 服务器，完整复用原版同源 Cookie 会话、沙箱邮件渲染与钓鱼链接二次确认（PR #18），并叠加全套 Windows 原生桌面能力。
- **Phase 2（架构槽位已预留）**：在配置模型（`ConnectionMode::Standalone`）与引导页中预留「本机独立运行（免 Docker 内置服务与便携数据库 Sidecar）」槽位，待后续阶段迭代落盘。
- **零上游侵入原则**：全部桌面端源码独立收敛在 `desktop/` 目录，对上游 `server/` 与 `web/` 保持 **0 行源码修改**，确保随时可无冲突同步上游更新。

## 核心功能一览（Phase 1 MVP）

1. **双模连接中心与故障诊断**：
   - 多服务器 Profile 管理（名称、URL、备注、最近连接状态）、一键切换；
   - Rust 后端严格校验 URL（仅允许 `http://` / `https://`，拒绝 `file:` / `javascript:` / `data:`）并执行真实 HTTP 连通性探测（`/api/auth/status` 与 `/healthz`）；
   - 服务器离线或断网时自动停留在本地连接诊断界面，提供清晰报错原因、「重试连接」与「切换服务器」，杜绝白屏卡死。
2. **Windows 原生托盘、单实例与窗口记忆**：
   - 集成 `tauri-plugin-single-instance`，重复启动或 `mailto:` 唤起时自动激活已有主窗口并转发参数；
   - 关闭按钮 `×` 默认最小化到系统托盘常驻（可在设置中切换为直接退出）；
   - 记忆并恢复窗口位置/尺寸/最大化状态，内置多显示器脱屏坐标越界自动纠偏保护；
   - 托盘图标支持未读（红点）与待审批发信（琥珀点）动态角标、Tooltip 实时同步及 Windows 任务栏 Overlay 徽标。
3. **DaMail 特色原生通知与验证码助手**：
   - 订阅同源 SSE（`/api/v1/events`）并辅以低频兜底同步，实时感知新邮件与待审批发信；
   - **增量去重游标**：首次启动或切换服务器仅建立基线，绝不批量弹出历史存量未读；
   - **验证码（OTP）增强**：优先读取 DaMail AI 抽取的 `insight.extracted.codes`，同时支持本地高置信度中英文验证码识别；支持最近验证码一键复制及可选「自动复制到剪贴板」；
   - **AI Agent 待审批发信强提醒**：针对 DaMail 核心“哒咩”安全门禁，高优先级提醒并直达 `/outbox?tab=pending`。
4. **系统集成与最小权限安全红线**：
   - 开机自启（`tauri-plugin-autostart`，默认 `--minimized` 静默驻留托盘）；
   - 全局唤起/隐藏热键（默认 `Alt+Shift+M`，支持自定义，冲突时优雅降级提示、绝不 panic）；
   - RFC 6068 `mailto:` URI 解析与 NSIS 每用户协议注册（`HKCU`，免 UAC），自动预填收件人/抄送/密送/主题/正文并呼出 DaMail 原生写信窗口；
   - **严格 Origin 白名单**：自定义 Rust IPC 命令双重校验（Tauri 动态远程 Capability + 运行时 Origin 白名单），绝不向远程 WebView 暴露文件系统或任意命令执行权限；
   - **外链强制隔离**：在 `on_navigation` 与 `on_new_window` 层拦截非当前 DaMail Server Origin 的外部 `http(s)` 链接并交由 Windows 默认浏览器打开，完整保留邮件正文内钓鱼风险链接二次确认弹窗。

---

## 本地开发与 Windows 打包

前置环境：Node.js 22+、pnpm 10+、Rust（MSVC 工具链）、Windows 10/11（内置 Edge WebView2）。

```powershell
# 1. 安装桌面端依赖
pnpm --dir desktop install

# 2. 启动开发模式（热重载本地引导页 + Tauri 窗口）
pnpm run desktop:dev

# 3. 运行桌面端类型检查与全部单元测试（TypeScript + Rust）
pnpm run desktop:test

# 4. 构建 Windows 生产版本与 NSIS 安装包
pnpm run desktop:build
```

打包产物位于：
- 可执行文件：`desktop/src-tauri/target/release/damail-desktop.exe`
- Windows NSIS 安装包：`desktop/src-tauri/target/release/bundle/nsis/DaMail Desktop_<version>_x64-setup.exe`

---

## 双远端上游同步规范

推荐配置双远端保持与上游无冲突同步：

```bash
git remote add upstream https://github.com/gopkg-dev/damail.git
git fetch upstream
git checkout main
git merge --ff-only upstream/main # 或 rebase 桌面提交到最新 upstream/main
```

因为 `server/` 与 `web/` 保持 0 行侵入，同步上游时几乎不会产生合并冲突。

## 开源许可与致谢

- 本项目遵循 MIT License，完整保留根目录 `LICENSE`（`Copyright (c) 2026 Karen`）。
- 桌面端依赖许可清单见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
