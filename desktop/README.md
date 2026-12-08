# DaMail Desktop (Windows · 社区原生一体化衍生客户端)

> **社区非官方衍生声明**：本桌面客户端由 [`mimoxh/damail_desktop`](https://github.com/mimoxh/damail_desktop) 社区仓库独立维护，基于上游开源项目 [`gopkg-dev/damail`](https://github.com/gopkg-dev/damail)（MIT License，`Copyright (c) 2026 Karen`）衍生构建。  
> 桌面端安装、窗口程序栏、托盘、通知、快捷键、WebView 或打包相关问题请提交至 [mimoxh/damail_desktop/issues](https://github.com/mimoxh/damail_desktop/issues)，**请勿向原版上游仓库提交桌面壳问题**。

---

## 架构定位：真·原生一体化（模式 C · Phase 1 MVP）

- **本地内置前端 + Rust 本地回环安全代理网关**：
  - `desktop/` 通过 Vite 路径别名与去重配置直接复用 `../web/src` 的 React 19 + Ant Design 6 组件、主题引擎（浅色/深色/跟随系统、8 套 `--mh-accent` 主题色、圆角/边框/玻璃效果/组件大小）与国际化资源，直接内置打包进桌面程序，启动即秒开界面、零白屏、无整页跨站跳转闪烁；
  - Rust 端在 `127.0.0.1:0` 启动异步本地回环网关（`hyper` + `reqwest` streaming）：以每次启动随机生成的 `HttpOnly; SameSite=Strict` 网关会话 Cookie 与 `Origin`/`Sec-Fetch-Site` 校验隔离本机其他浏览器访问（跨源一律 `403`）；
  - `/api/*` 与 `/healthz` 透明反向代理至当前激活的远程 DaMail 服务器，SSE 实时流（`/api/v1/events`）无缓冲逐块流式透传，同源附件下载天然携带会话无 `401`；
  - **Windows DPAPI 加密持久化 Cookie 仓**：每个服务器节点独立使用 Win32 `CryptProtectData`/`CryptUnprotectData` 加密保存 `dm_session` 会话，重启自动免登录秒进收件箱，多节点互不串味。
- **Phase 2（架构槽位已预留）**：在配置模型（`ConnectionMode::Standalone`）与一体化登录页/设置页中诚实预留「本机独立运行（免 Docker 内置服务与便携 PG17 Sidecar）」槽位。
- **零上游侵入铁律**：全部桌面端代码收敛在 `desktop/`，`server/` 与 `web/` 保持 **0 行改动**，确保随时可无冲突同步 `upstream/main`。

## 核心特性一览

1. **像素级 Windows 11 Segoe Fluent 一体化程序栏**：
   - 无系统白边框（`decorations: false`、`shadow: true`）配合 Win11 DWM 原生圆角（`DwmSetWindowAttribute` 窗口化圆角 / 最大化直角）；
   - 固定 `32px` 融合顶栏，右上角 `46×32px` 贴边三键采用 `.5px` 对齐的 `10×10` 1px 矢量 SVG，实时联动最大化/向下还原双窗框切换、窗口失焦降对比度及 Windows 11 官方关闭红（`#c42b1c`）。
2. **连接与登录同页合一**：
   - 100% 沿用上游 `AuthPage` 左侧点阵底纹、手绘动态信封线稿、打字机标题与下划线表单胶囊按钮；
   - 第一项输入或下拉选择服务器地址，防抖自动探测（支持 `http`→`https` 301 最终落地地址修正）；若本地 DPAPI Cookie 仓存在有效会话，一步点击「直接进入邮箱」免密秒进；全新服务端自动切为初始化管理员模式。
3. **无外挂悬浮球，设置与通知 100% 内生融入**：
   - 在主界面左侧「通知」模块顶部原生融入 **本机桌面通知**（`/notify/desktop`），与上游「通知渠道」「推送记录」自然并列：支持通知总控、提示音开关、任务栏数字角标、一键发送测试通知、免打扰与每日定时静音时段（支持跨午夜/同日）、新邮件 AI 智能过滤（全部 / 仅 AI 重要邮件 / 关闭）、多邮箱独立静音开关、全事件订阅（验证码、待审批发信、发送失败、跟进提醒到期、邮箱连接异常）以及本机最近 30 条通知记录（切服/登出/401 自动彻底清空）；
   - 在「设置 → 桌面客户端」分组下保持两项清爽入口：
     - **服务连接**（`/settings/connection`）：当前服务器状态与延迟测速、多服务器节点管理与一键无刷新切换、Phase 2 本机模式预留；
     - **桌面设置**（`/settings/desktop`）：Windows 开机自启/静默托盘/关闭行为、桌面通知摘要直达入口、全局快捷键及社区衍生更新检查。
4. **Windows 11 原生系统通知、任务栏角标与安全红线**：
   - 启动时免 UAC 注册每用户 `HKCU\Software\Classes\AppUserModelId\app.damail.desktop.community`，便携版与安装版均可直接构建严格 XML 转义的 Windows 11 `ToastGeneric` 交互式原生通知（含 `<text placement="attribution">` 邮箱/分类归属行与提示音开关）；
   - 支持通知卡片原生快捷按钮：验证码「复制验证码」与邮件/验证码「标为已读」均在后台静默执行（直接调用上游 `POST /api/v1/threads/batch` 并刷新角标与缓存），绝不抢占当前浏览器输入框焦点；系统托盘右键菜单提供「免打扰模式」双向实时同步与「桌面通知...」直达入口；
   - 通过 Win32 `ITaskbarList3::SetOverlayIcon` 动态绘制高 DPI 清晰的圆润任务栏未读数字角标（`1`–`99` / `99+`），每次绘制严格释放 `HBITMAP`/`HICON` 零 GDI 泄漏；
   - 严格跳过危险钓鱼邮件（`risk === 'dangerous'`）的验证码提取与自动复制；
   - 跨源外链由 Win32 `ShellExecuteW` 交由系统默认浏览器打开，完整保留邮件正文沙箱与钓鱼链接二次确认弹窗；OAuth 弹窗运行在零 Tauri IPC 权限受限子窗口中并无缝回流同源 `BroadcastChannel('damail.oauth')`；
   - `nsis/hooks.nsh` 以 `-- "%1"` 注册每用户 `mailto:` 协议，正式 Release 包完全剔除测试参数（`smoke-test` feature 默认关闭）。

---

## 本地开发与 Windows 打包

前置环境：Node.js 22+、pnpm 10+、Rust（MSVC 工具链）、Windows 10/11（内置 Edge WebView2）。

```powershell
# 1. 安装桌面端依赖
pnpm --dir desktop install

# 2. 启动开发模式
pnpm run desktop:dev

# 3. 运行桌面端类型检查与全部单元测试（TypeScript + Rust）
pnpm run desktop:test

# 4. 构建纯净 Windows 生产版本与 NSIS 安装包
pnpm run desktop:build
```

打包产物位于：
- 可执行文件：`desktop/src-tauri/target/release/damail-desktop.exe`
- Windows NSIS 安装包：`desktop/src-tauri/target/release/bundle/nsis/DaMail Desktop_0.1.0_x64-setup.exe`

## 开源许可与致谢

- 遵循 MIT License，完整保留根目录 `LICENSE`（`Copyright (c) 2026 Karen`）。
- 桌面端依赖许可清单见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
