# DaMail HarmonyOS MVP（单 HAP · mobile/src + desktop/src 双壳 · 零侵入复用）

本目录是把 `damail_desktop` 适配到 HarmonyOS（手机 / 平板 / 2in1）的独立工程：**一个 HAP** 同时承载
`mobile/src`（手机 5-Tab 壳）与 `desktop/src + web/src`（2in1/宽屏完整桌面布局），通过 `damail-core`
回环网关 + N-API 桥接 + ArkTS 系统能力实现完整远程 DaMail 闭环。`server/`、`web/`、`mobile/`、
`desktop/` 源码零改动。

## 架构一览

```
ArkWeb (WebView)
 ├─ /             → 激活 shell 的 index.html（mobile 或 desktop，由 ArkTS 按设备类型/窗口宽度切换）
 ├─ /__probe/     → 隐藏 debug 自检页（5 项硬指标，不占正式首页）
 ├─ 静态资源       ← disk assets（启动时从 rawfile/web/** 复制到沙箱 files/web-assets）
 ├─ /api/*, SSE, /healthz, /mcp/* → damail-core 回环网关（127.0.0.1:<port>）→ 远程 DaMail 上游
 └─ window.dmNative（ArkWeb 同步 methodList！）
      ├─ invoke(cmd, argsJson, requestId) → ArkTS 路由 → N-API libdamail_bridge.so
      ├─ getHarmonyInfo / reportSummary / ensureGatewayAlive / simulateGatewayDrop / ...
      └─ window.__dmResolve / __dmEmit / __dmResolve 回调窗

harmony/rust_bridge (Rust cdylib, ohrs + napi-ohos 1.2, aarch64-unknown-linux-ohos)
 ├─ gateway 启动/自愈（damail-core::gateway） + DiskAssets 静态资源（mobile/desktop/probe）
 ├─ 远程命令面：mobile 18 命令 + desktop 远程命令（save/delete/activate/disconnect/profile、
 │  probe、settings、updates、snapshot→通知、pending action、mailto、download 准备…）
 ├─ 凭据：Asset Store Kit 32B 主密钥（ArkTS 读取后传入）→ DMCOOK2 AES-256-GCM cookies.dat；
 │  无密钥时启动失败，绝不降级为明文或 .cookie-master-key 文件密钥
 ├─ 通知引擎：damail-core::notifications（快照差分/免打扰/OTP），产出 effects 交给 ArkTS 发布
 ├─ 隐藏探针 mock upstream（仅 `/__probe/` 进入时切为 active upstream，退出恢复真实配置）
 └─ 单元测试：Asset 主密钥失败不降级、Cookie/配置 origin 隔离、安全头矩阵、SSE/流式/PNG、自愈、通知链路

harmony/entry (ArkTS Stage, deviceTypes: phone/tablet/2in1, 权限 ohos.permission.INTERNET)
 ├─ common/HarmonyHost.ets  Asset 主密钥（querySync 带 RETURN_TYPE=ALL；AUTH_TYPE NONE +
 │                         DEVICE_FIRST_UNLOCKED）、rawfile 递归复制、shell 选择、safe-area
 ├─ common/HarmonyNotifier.ets  wantAgent（卡片/非静默按钮 START_ABILITY，复制/已读按钮
 │                         SEND_COMMON_EVENT 私有事件）、actionButtons、通知原位更新/取消、剪贴板、缓存待处理激活
 ├─ entryability/EntryAbility.ets  onCreate 启动网关 + 注册静默事件订阅；onCreate/onNewWant 解析通知 Want
 │                         （冷启动经 harmonyBootstrapUrl(nextPath) 直达目标页）；onForeground；
 │                         windowSizeChange 切换 mobile/desktop；2in1 沉浸式标题栏
 └─ pages/Index.ets        ArkWeb（domStorage/javaScriptAccess/fileAccess=false/mixedMode=None）
     ├─ dmNative JS 桥：invoke → harmonyInvoke（sync methodList）+ effects 执行
     ├─ effects：HarmonyNotifier 发布通知（requestEnableNotification、SlotType.SERVICE_INFORMATION、
     │           actionButtons/wantAgent、setBadgeNumber）、pasteboard、__dmEmit 事件、DocumentViewPicker + fileIo 附件保存
     ├─ 外链/ mailto:：onLoadIntercept → startAbility(viewData) / dispatch_mailto
     └─ 启动失败页：Asset 不可用等错误直接展示并拒绝继续（不降级）

harmony/web-shell (Vite 工程，复用 web/src、mobile/src、desktop/src)
 ├─ vite.config.ts         mode=mobile|desktop；@web/@mobile/@desktop 别名；@tauri-apps/api/core|event
 │                         → 同步 JS 垫片；本地模块 override（见下）；产物写入 rawfile/web/<shell>/
 ├─ src/entries/           mobile-entry.tsx / desktop-entry.tsx（原样 import 上游 main.tsx）
 ├─ src/shims/             tauri-core.ts（invoke → dmNative.invoke + Promise）、tauri-event.ts（listen/__dmEmit）
 ├─ src/overrides/         mobile-bridge-helpers.ts：适配 v0.7 服务端 thread 摘要形状（threadId/unread/
 │                         from{} / waiting.followUp），否则 mobile 通知快照永远为空；
 │                         DesktopSettingsPage.tsx：隐藏托盘/开机自启/全局快捷键，保留通知/更新/关于
 └─ src/harmony-*.css      仅追加：隐藏 Win32 标题栏三键、注入 --dm-harmony-top-inset 等

harmony/probe-web/          隐藏自检页源文件（由 scripts/build-web.sh 复制到 rawfile/web/probe）
harmony/mock-server/        本地 mock DaMail 上游（零依赖 Node；auth、threads、cid PNG、SSE、流式 chat）
```

## 构建

```bash
# 0) 依赖：rustup target add aarch64-unknown-linux-ohos；cargo install ohrs；pnpm；DevEco Studio 26.0.1
export DEVECO_SDK_HOME=/Applications/DevEco-Studio.app/Contents/sdk
export OHOS_NDK_HOME=$DEVECO_SDK_HOME/default/openharmony
export JAVA_HOME=/Applications/DevEco-Studio.app/Contents/jbr/Contents/Home
export PATH="/Applications/DevEco-Studio.app/Contents/tools/ohpm/bin:/Applications/DevEco-Studio.app/Contents/tools/hvigor/bin:$PATH"

# 1) Vite 双壳 + 探针资源 → rawfile/web/{mobile,desktop,probe}
bash harmony/scripts/build-web.sh
# 2) Rust 桥 → entry/libs/arm64-v8a/libdamail_bridge.so + index.d.ts
bash harmony/scripts/build-bridge.sh
# 3) HAP（debug 或 release）
cd harmony && ohpm install --all
hvigorw assembleHap --mode module -p product=default -p module=entry@default -p buildMode=debug --no-daemon
hvigorw assembleHap --mode module -p product=default -p module=entry@default -p buildMode=release --no-daemon
# 或一键：bash harmony/scripts/build-all.sh debug|release
```

产物：`harmony/entry/build/default/outputs/default/entry-default-unsigned.hap`（`build-profile.json5`
保持 `signingConfigs: []`；从未写入任何个人证书/密码）。

## 在 DevEco / 模拟器运行

1. DevEco Studio 26.0.1 → Open `harmony/`（首次打开会识别 `entry/libs` 与 `rawfile/web`）。
2. 命令行启动模拟器：
   - 手机：`/Applications/DevEco-Studio.app/Contents/tools/emulator/Emulator -start "Mate 90 Pro"`
   - 2in1：`... -start "MateBook Pro"`
   - 等 `hdc list targets` 出现 `127.0.0.1:5555`（约 30–60s；若提示设备锁屏，先在模拟器界面点掉系统弹窗）。
3. 安装（HarmonyOS 7.0.0(26.0.1) 模拟器允许未签名 debug HAP）：
   `hdc install harmony/entry/build/default/outputs/default/entry-default-unsigned.hap`
   真机/正式发布才需要 DevEco 登录华为账号勾选 `Automatically generate signature`
   （提交前 `git checkout -- harmony/build-profile.json5`，勿提交本机签名）。
4. 本地 mock 上游 + 反向端口转发：
   ```bash
   node harmony/mock-server/server.mjs --port 8787   # 账号 demo / demo123
   hdc rport tcp:8787 tcp:8787
   # 手机/2in1 虚拟机内可访问 http://10.0.2.2:8787（非回环 http，触发明文提示）或 http://127.0.0.1:8787
   ```
5. 应用首屏 → 输入服务器地址 `http://10.0.2.2:8787` → 登录 `demo / demo123`。

## 验收功能点

- **手机（Mate 90 Pro）**：`mobile/src` 5-Tab（概览/邮件/草稿/助手/设置）；服务器连接→登录→邮件列表→
  详情（无脚本 sandbox iframe + `cid:` 内联 PNG）→ SSE 新邮件系统通知 + 角标 → AI 流式对话 →
  附件 `DocumentViewPicker` 保存 → 外链/剪贴板 → 隐藏自检页 `/__probe/` 5/5 →
  强杀重开 Asset 主密钥 + 会话持久化 → HOME 退后台 / `aa start` 回前台 `ensureGatewayAlive`。
- **2in1（MateBook Pro）**：识别 `2in1` → `desktop/src` + `web/src` 完整桌面布局；沉浸式标题栏
  （`setWindowDecorVisible(false)`，系统窗口三键保留、Win32 三键 CSS 隐藏），
  标题栏空白处、品牌与服务器按钮均可拖曳移动窗口（页面手势 → `dmNative.startWindowDrag` → `startMoving()`；窗口最外缘仍是系统缩放热区），双击标题栏（按钮除外）最大化/还原（`dmNative.toggleWindowMaximize`）；快捷键
  `Ctrl/Cmd+R` 刷新、`Ctrl/Cmd+Q` 退出、`Ctrl/Cmd+K` 或 `/` 聚焦搜索、`mailto:` 唤起写信；
  `standaloneSupported:false` 隐藏本机引擎，`DesktopSettingsPage` override 隐藏托盘/自启/全局快捷键；
  同样跑通 mock 闭环、通知与自检页。
- **通知交互（GitHub #2）**：新邮件/验证码/测试通知均携带 `wantAgent` 与 `actionButtons`：
  点击卡片或非静默按钮走 `START_ABILITY` → `EntryAbility`（`onCreate`/`onNewWant`）→ `activate_notification`，
  后台/最小化时拉起并聚焦主窗口（2in1 从最小化恢复），冷启动按 `nextPath` 直达目标页（如 `/mail?view=unread`；
  `open-thread` 入队 pending action 由首屏 drain 打开会话）；
  「复制验证码」通过 `SEND_COMMON_EVENT`（`publisherBundleName` 限定本应用）在后台写入系统剪贴板并原位更新通知为
  「✓ 验证码已复制到剪贴板」，不抢占焦点，日志仅记录长度、不输出验证码明文；
  「标为已读」静默调用 `/api/v1/threads/batch` + `/api/v1/stats`、更新角标并清理通知（测试通知静默清理）。
  鸿蒙中文测试通知文案为「鸿蒙系统通知测试」，不再出现 "Windows 11"。

### 调试与证据采集

```bash
hdc shell pidof com.damail.harmony.probe
hdc fport tcp:9222 localabstract:webview_devtools_remote_<pid>
curl http://127.0.0.1:9222/json   # ArkWeb DevTools（debug 构建自动开启：setWebDebuggingAccess(BuildProfile.DEBUG)；release 为 false，不开放）
hdc shell "hilog -x | grep -E 'DamailHarmony' | grep -v chromium"
hdc shell snapshot_display -f /data/local/tmp/x.jpeg && hdc file recv /data/local/tmp/x.jpeg /tmp/x.jpeg
```

- 隐藏自检页：`location.href='/__probe/'`（或 DevTools 直接跳转），跑完 5 项后 `window.__dmProbeState`
  可取完整断言 JSON；`dmNative` 在 ArkWeb 上全部为 **同步 methodList**（`asyncMethodList` 无法返回
  值，Promise 只会解析到 0）。
- 关键 hilog：`Asset master key loaded from Asset Store Kit`、`gateway started`、
  `NOTIFICATION_PUBLISHED`、`NOTIFICATION_ACTION_RECEIVED`、`NOTIFICATION_COPY_OTP_CLIPBOARD_OK`、
  `NOTIFICATION_MARK_READ_OK`、`NOTIFICATION_CANCELLED`、`NOTIFICATION_WANT`、`BADGE_SET`、
  `ATTACHMENT_SAVED`、`EXTERNAL_URL_OPENED`、`PROBE_SUMMARY`（验证码/正文不写入日志）。

## 测试

```bash
# damail-core（含新增空 feature test-hooks，仅探针/测试启用）
cd crates/damail-core && cargo test --no-default-features --features mobile-rustls
# rust_bridge 17 个单测（Asset 失败不降级、origin 隔离、安全矩阵、自愈、通知/按钮/后台已读/SSE 等）
cd harmony/rust_bridge && cargo test --lib
# Vite 双壳
cd harmony/web-shell && pnpm run build
```

## 备注

- `crates/damail-core` 唯一改动：`Cargo.toml` 增加空 feature `test-hooks = []`；`gateway.rs` 的
  `simulate_listener_drop` 改为 `#[cfg(any(test, feature = "test-hooks"))]`（默认关闭；仅
  `harmony/rust_bridge` 开启用于隐藏自检页与自愈单测），默认构建行为不变。
- 签名：`build-profile.json5` 保持 `signingConfigs: []`；仓库无任何证书/密码。
- 已知限制：不含 Push Kit 离线推送（仅前台/存活期本地通知）；不提供托盘常驻/开机自启/全局热键；
  「复制验证码」「标为已读」等静默按钮经 `SEND_COMMON_EVENT` 投递，要求应用进程仍在后台存活
  （HarmonyOS NEXT 第三方应用无后台服务；进程被强杀后静默按钮不触发，卡片与「打开邮件/前往审批」等
  非静默按钮仍可冷启动）；未在真机与真实远端 DaMail 上验证。
