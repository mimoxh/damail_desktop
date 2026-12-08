import './styles.css';
import { validateServerUrlInput } from './bridge-helpers.ts';
import type {
  CloseBehavior,
  DesktopUpdateInfo,
  LauncherState,
  ServerProbeResult,
  ServerProfile,
} from './types.ts';

async function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!window.__TAURI__?.core?.invoke) {
    throw new Error('当前不在 DaMail Desktop 运行环境中');
  }
  return window.__TAURI__.core.invoke<T>(cmd, args);
}

type TabKey = 'servers' | 'settings' | 'about';

let state: LauncherState | null = null;
let activeTab: TabKey = 'servers';
let editingProfileId: string | null = null;
let formName = '';
let formUrl = '';
let formNote = '';
let probeResult: ServerProbeResult | null = null;
let probing = false;
let connectingId: string | null = null;
let updateInfo: DesktopUpdateInfo | null = null;
let checkingUpdate = false;
let toastMsg: string | null = null;
let toastTimer: number | null = null;

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg: string) {
  toastMsg = msg;
  render();
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastMsg = null;
    render();
  }, 3600);
}

function resetProfileForm(profile?: ServerProfile) {
  editingProfileId = profile?.id ?? null;
  formName = profile?.name ?? '';
  formUrl = profile?.url ?? '';
  formNote = profile?.note ?? '';
  probeResult = null;
}

async function loadState(syncTab = false) {
  try {
    state = await invoke<LauncherState>('get_launcher_state');
    if (syncTab) {
      if (state.view === 'settings' || state.view === 'about' || state.view === 'servers') {
        activeTab = state.view;
      }
    }
    render();
  } catch (err) {
    const app = document.getElementById('app');
    if (app) {
      app.innerHTML = `<div style="padding:32px;font-family:sans-serif"><h2>无法初始化 DaMail Desktop</h2><p>${esc(String(err))}</p></div>`;
    }
  }
}

async function handleProbe() {
  const checked = validateServerUrlInput(formUrl);
  if (!checked.ok) {
    probeResult = {
      ok: false,
      normalizedUrl: formUrl,
      isDamail: false,
      latencyMs: 0,
      needsSetup: null,
      loggedIn: false,
      username: null,
      httpStatus: null,
      error: checked.error,
    };
    render();
    return;
  }
  probing = true;
  probeResult = null;
  render();
  try {
    probeResult = await invoke<ServerProbeResult>('probe_server', { url: checked.url });
    if (probeResult.ok) {
      formUrl = probeResult.normalizedUrl;
    }
  } catch (e) {
    probeResult = {
      ok: false,
      normalizedUrl: checked.url,
      isDamail: false,
      latencyMs: 0,
      needsSetup: null,
      loggedIn: false,
      username: null,
      httpStatus: null,
      error: String(e),
    };
  } finally {
    probing = false;
    render();
  }
}

async function handleSaveProfile(connectAfter = false) {
  const checked = validateServerUrlInput(formUrl);
  if (!checked.ok) {
    showToast(checked.error);
    return;
  }
  const name = formName.trim() || new URL(checked.url).host;
  try {
    const updatedCfg = await invoke<LauncherState['config']>('save_profile', {
      input: {
        id: editingProfileId,
        name,
        url: checked.url,
        note: formNote.trim(),
      },
    });
    const saved =
      (editingProfileId ? updatedCfg.profiles.find((p) => p.id === editingProfileId) : null) ??
      updatedCfg.profiles[updatedCfg.profiles.length - 1];
    resetProfileForm();
    await loadState(false);
    showToast('服务器配置已保存');
    if (connectAfter && saved) {
      await handleConnect(saved.id);
    }
  } catch (e) {
    showToast(String(e));
  }
}

async function handleConnect(id: string) {
  connectingId = id;
  render();
  try {
    const res = await invoke<ServerProbeResult>('connect_profile', { id });
    if (!res.ok) {
      await loadState(false);
      showToast(res.error || '连接失败，请检查服务器状态');
    }
  } catch (e) {
    showToast(String(e));
    await loadState(false);
  } finally {
    connectingId = null;
    render();
  }
}

async function handleRetryActive() {
  const targetId = state?.diagnostic?.profileId ?? state?.config.activeProfileId;
  if (!targetId) return;
  await handleConnect(targetId);
}

async function handleDeleteProfile(id: string) {
  try {
    await invoke('delete_profile', { id });
    if (editingProfileId === id) resetProfileForm();
    await loadState(false);
    showToast('已删除服务器配置');
  } catch (e) {
    showToast(String(e));
  }
}

async function handleUpdateSettings(patch: Record<string, unknown>) {
  try {
    await invoke('update_desktop_settings', { patch });
    await loadState(false);
    showToast('桌面设置已保存');
  } catch (e) {
    showToast(String(e));
  }
}

async function handleAutostartToggle(enabled: boolean) {
  try {
    await invoke('set_autostart_enabled', { enabled });
    await loadState(false);
    showToast(enabled ? '已开启 Windows 开机自启' : '已关闭 Windows 开机自启');
  } catch (e) {
    showToast(String(e));
    await loadState(false);
  }
}

async function handleShortcutSave(enabled: boolean, shortcut: string) {
  try {
    await invoke('register_global_shortcut', { enabled, shortcut });
    await loadState(false);
    showToast(enabled ? `全局快捷键已更新为 ${shortcut}` : '已关闭全局快捷键');
  } catch (e) {
    await loadState(false);
    showToast(String(e));
  }
}

async function handleCheckUpdates() {
  checkingUpdate = true;
  render();
  try {
    updateInfo = await invoke<DesktopUpdateInfo>('check_desktop_updates');
  } catch (e) {
    updateInfo = {
      currentVersion: state?.desktopVersion ?? '0.1.0',
      repo: state?.desktopRepo ?? 'mimoxh/damail_desktop',
      latestVersion: null,
      hasUpdate: false,
      releaseUrl: state?.desktopReleasesUrl ?? null,
      releaseNotes: null,
      error: String(e),
    };
  } finally {
    checkingUpdate = false;
    render();
  }
}

async function openExternal(url: string) {
  try {
    await invoke('open_external_url', { url });
  } catch (e) {
    showToast(String(e));
  }
}

function renderServersTab(s: LauncherState): string {
  const profiles = s.config.profiles;
  const activeId = s.config.activeProfileId;

  const diagnosticHtml = s.diagnostic
    ? `
      <div class="alert alert-danger">
        <div><strong>无法连接到 DaMail 服务器：</strong>${esc(s.diagnostic.profileName ? `${s.diagnostic.profileName} (${s.diagnostic.url})` : s.diagnostic.url)}</div>
        <div>${esc(s.diagnostic.message)}</div>
        <div class="row">
          ${
            s.diagnostic.profileId
              ? `<button class="btn btn-primary btn-sm" data-action="retry-active" ${connectingId ? 'disabled' : ''}>${connectingId ? '正在重试...' : '重试连接'}</button>`
              : ''
          }
          <button class="btn btn-sm" data-action="focus-form">切换或添加其他服务器</button>
        </div>
      </div>
    `
    : '';

  const probeHtml = probeResult
    ? probeResult.ok
      ? `<div class="alert alert-success">连接正常：已识别为 DaMail 服务（响应耗时 ${probeResult.latencyMs}ms${
          probeResult.needsSetup ? ' · 首次使用需初始化管理员' : probeResult.loggedIn ? ` · 已登录 ${esc(probeResult.username ?? '')}` : ' · 待登录'
        }）</div>`
      : `<div class="alert alert-danger">连通性测试失败：${esc(probeResult.error ?? '未知错误')}</div>`
    : '';

  const profilesHtml = profiles.length
    ? `<div class="profile-list">
        ${profiles
          .map((p) => {
            const isActive = p.id === activeId;
            const isBusy = connectingId === p.id;
            return `
              <div class="profile-item ${isActive ? 'is-active' : ''}">
                <div class="profile-meta">
                  <div class="profile-name">
                    <span>${esc(p.name)}</span>
                    ${isActive ? '<span class="badge badge-blue">当前激活</span>' : ''}
                    ${p.lastStatus?.startsWith('ok') ? `<span class="badge badge-green">${esc(p.lastStatus)}</span>` : ''}
                  </div>
                  <div class="profile-url">${esc(p.url)}</div>
                  ${p.note ? `<div class="profile-note">${esc(p.note)}</div>` : ''}
                </div>
                <div class="row">
                  <button class="btn btn-primary btn-sm" data-connect-id="${esc(p.id)}" ${connectingId ? 'disabled' : ''}>
                    ${isBusy ? '连接中...' : isActive ? '进入邮箱' : '切换并连接'}
                  </button>
                  <button class="btn btn-sm" data-edit-id="${esc(p.id)}">编辑</button>
                  <button class="btn btn-danger btn-sm" data-delete-id="${esc(p.id)}">删除</button>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>`
    : `<div class="notice-box">尚未保存任何 DaMail 服务器配置。请在下方填写你的 NAS / Docker / 自建服务器地址，测试连通后一键进入。</div>`;

  return `
    <div class="page-header">
      <div>
        <h1>连接中心</h1>
        <p>选择运行模式并管理你的自托管 DaMail 服务器配置（模式 C · Phase 1 MVP）。</p>
      </div>
    </div>

    ${diagnosticHtml}

    <div class="mode-grid">
      <div class="mode-card active">
        <div class="mode-head">
          <span class="mode-name">模式一：连接远程 / NAS 服务器</span>
          <span class="badge badge-blue">当前可用</span>
        </div>
        <p class="mode-desc">
          同源加载你自建的 DaMail 服务（NAS / Docker / VPS），完整保留 Cookie 会话、沙箱邮件渲染与钓鱼检测，并叠加 Windows 托盘、通知、验证码快捷复制与 mailto 写信。
        </p>
      </div>
      <div class="mode-card reserved">
        <div class="mode-head">
          <span class="mode-name">模式二：本机独立运行</span>
          <span class="badge badge-amber">Phase 2 规划中</span>
        </div>
        <p class="mode-desc">
          架构槽位已预留（端口 ${s.config.standalone.port}）：未来版本将支持免 Docker 内置服务与本地便携数据库 Sidecar，开箱即用本地 MCP。当前阶段请使用模式一连接已有 DaMail 实例。
        </p>
      </div>
    </div>

    <div class="card">
      <div class="row-between" style="margin-bottom:12px;">
        <div>
          <h2 class="card-title">已保存的服务器 Profile</h2>
          <p class="card-desc" style="margin-bottom:0;">支持管理多个实例（如家里 NAS、公司内网、云服务器），切换时自动重置通知基线避免历史消息刷屏。</p>
        </div>
      </div>
      ${profilesHtml}
    </div>

    <div class="card" id="profile-form-card">
      <h2 class="card-title">${editingProfileId ? '编辑服务器配置' : '添加 DaMail 服务器'}</h2>
      <p class="card-desc">仅允许 http:// 或 https:// 协议。建议先执行连通性探测确认目标确为可达的 DaMail 服务。</p>
      <div class="form-grid">
        <div class="field">
          <label for="pf-name">配置名称</label>
          <input id="pf-name" class="input" type="text" placeholder="例如：家里 NAS / 公司邮箱" value="${esc(formName)}" />
        </div>
        <div class="field">
          <label for="pf-url">服务器地址（URL）</label>
          <input id="pf-url" class="input" type="text" placeholder="http://192.168.1.10:8787 或 https://mail.example.com" value="${esc(formUrl)}" />
        </div>
        <div class="field full">
          <label for="pf-note">备注（可选）</label>
          <input id="pf-note" class="input" type="text" placeholder="例如：群晖 Docker · 局域网直连" value="${esc(formNote)}" />
        </div>
      </div>
      ${probeHtml ? `<div style="margin-top:12px;">${probeHtml}</div>` : ''}
      <div class="row" style="margin-top:14px;">
        <button class="btn" data-action="probe" ${probing ? 'disabled' : ''}>${probing ? '探测中...' : '测试连通性'}</button>
        <button class="btn" data-action="save-only">仅保存配置</button>
        <button class="btn btn-primary" data-action="save-connect" ${connectingId ? 'disabled' : ''}>保存并连接</button>
        ${editingProfileId ? '<button class="btn" data-action="cancel-edit">取消编辑</button>' : ''}
      </div>
    </div>
  `;
}

function renderSettingsTab(s: LauncherState): string {
  const n = s.config.notifications;
  const sc = s.config.shortcuts;

  const recentCodesHtml = s.recentCodes.length
    ? `<div class="otp-list">
        ${s.recentCodes
          .map(
            (c) => `
            <div class="otp-item">
              <div>
                <div class="otp-code">${esc(c.code)}</div>
                <div class="setting-hint">${esc(c.from)} · ${esc(c.subject)}</div>
              </div>
              <button class="btn btn-sm" data-copy-code="${esc(c.code)}">复制验证码</button>
            </div>
          `,
          )
          .join('')}
      </div>`
    : `<div class="notice-box">暂无最近捕获的验证码。登录 DaMail 后，新到达的验证码邮件会自动出现在此处，支持一键复制。</div>`;

  return `
    <div class="page-header">
      <div>
        <h1>桌面设置</h1>
        <p>配置 Windows 托盘驻留、开机自启、全局唤起快捷键、原生通知与验证码助手。</p>
      </div>
    </div>

    <div class="card">
      <h2 class="card-title">窗口与系统集成</h2>
      <div class="setting-row">
        <div>
          <div class="setting-label">点击关闭按钮（×）时的行为</div>
          <div class="setting-hint">默认隐藏到 Windows 系统托盘常驻运行，确保后台持续接收新邮件与待审批提醒。</div>
        </div>
        <select id="set-close-behavior" class="select" style="width:210px;">
          <option value="minimizeToTray" ${s.config.closeBehavior === 'minimizeToTray' ? 'selected' : ''}>最小化到系统托盘</option>
          <option value="exit" ${s.config.closeBehavior === 'exit' ? 'selected' : ''}>直接退出程序</option>
        </select>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">Windows 开机自启动</div>
          <div class="setting-hint">登录 Windows 时自动启动 DaMail Desktop（配合下方静默选项控制是否自动隐藏到托盘）。</div>
        </div>
        <label class="switch">
          <input id="set-autostart" type="checkbox" ${s.autostartActual ? 'checked' : ''} />
          <span>${s.autostartActual ? '已开启' : '未开启'}</span>
        </label>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">开机自启时静默驻留托盘</div>
          <div class="setting-hint">开启后，随 Windows 登录自启时不弹出主窗口，直接静默驻留系统托盘接收提醒。</div>
        </div>
        <label class="switch">
          <input id="set-start-minimized" type="checkbox" ${s.config.startMinimized ? 'checked' : ''} />
          <span>${s.config.startMinimized ? '静默启动' : '显示窗口'}</span>
        </label>
      </div>

      <div class="setting-row">
        <div style="flex:1;">
          <div class="setting-label">全局唤起 / 隐藏主窗口快捷键</div>
          <div class="setting-hint">默认 Alt+Shift+M；若被其他软件占用会自动提示，不会影响程序运行。</div>
          ${s.shortcutError ? `<div class="alert alert-warning" style="margin-top:8px;">${esc(s.shortcutError)}</div>` : ''}
        </div>
        <div class="row">
          <label class="switch">
            <input id="set-shortcut-enabled" type="checkbox" ${sc.enabled ? 'checked' : ''} />
            <span>启用</span>
          </label>
          <input id="set-shortcut-key" class="input" style="width:155px;" type="text" value="${esc(sc.toggleWindow)}" placeholder="Alt+Shift+M" />
          <button class="btn btn-sm btn-primary" data-action="save-shortcut">应用</button>
        </div>
      </div>
    </div>

    <div class="card">
      <h2 class="card-title">Windows 原生通知与验证码增强</h2>
      <p class="card-desc">启动或切换服务器时仅建立基线游标，绝不批量弹出历史未读通知。</p>

      <div class="setting-row">
        <div>
          <div class="setting-label">启用桌面通知</div>
          <div class="setting-hint">总开关，关闭后将不再触发任何 Windows 系统弹窗。</div>
        </div>
        <label class="switch"><input id="n-enabled" type="checkbox" ${n.enabled ? 'checked' : ''} /></label>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">免打扰模式（DND）</div>
          <div class="setting-hint">暂停桌面弹窗但保持未读角标与游标同步，关闭免打扰后不会补弹历史通知。</div>
        </div>
        <label class="switch"><input id="n-dnd" type="checkbox" ${n.doNotDisturb ? 'checked' : ''} /></label>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">新邮件到达提醒</div>
          <div class="setting-hint">检测到新到达的未读邮件时发送 Windows 原生通知。</div>
        </div>
        <label class="switch"><input id="n-new-mail" type="checkbox" ${n.newMail ? 'checked' : ''} /></label>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">AI Agent 待审批发信强提醒（“哒咩”安全门禁）</div>
          <div class="setting-hint">当 MCP / API / AI 助手提交待审批草稿时优先发出高辨识度通知并高亮托盘角标。</div>
        </div>
        <label class="switch"><input id="n-pending" type="checkbox" ${n.pendingApproval ? 'checked' : ''} /></label>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">验证码邮件醒目提醒</div>
          <div class="setting-hint">优先使用 DaMail AI 提取的验证码字段，并辅以本地高置信度规则识别 4~8 位验证码。</div>
        </div>
        <label class="switch"><input id="n-otp" type="checkbox" ${n.otpAlert ? 'checked' : ''} /></label>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">收到验证码时自动复制到剪贴板</div>
          <div class="setting-hint">可选增强：开启后，新到达的验证码邮件会自动将验证码写入 Windows 剪贴板。</div>
        </div>
        <label class="switch"><input id="n-autocopy" type="checkbox" ${n.autoCopyOtp ? 'checked' : ''} /></label>
      </div>
    </div>

    <div class="card">
      <h2 class="card-title">最近验证码快捷面板</h2>
      <p class="card-desc">在 DaMail 主界面右下角也可随时一键复制最新收到的验证码。</p>
      ${recentCodesHtml}
    </div>
  `;
}

function renderAboutTab(s: LauncherState): string {
  const updateBox = updateInfo
    ? updateInfo.error
      ? `<div class="alert alert-info">${esc(updateInfo.error)}</div>`
      : updateInfo.hasUpdate
        ? `<div class="alert alert-success">
            <div><strong>发现桌面端新版本：${esc(updateInfo.latestVersion ?? '')}</strong>（当前版本 v${esc(updateInfo.currentVersion)}）</div>
            <div class="row">
              <button class="btn btn-primary btn-sm" data-external="${esc(updateInfo.releaseUrl ?? s.desktopReleasesUrl)}">前往 GitHub Releases 下载</button>
            </div>
          </div>`
        : `<div class="alert alert-success">当前已是最新桌面版本（v${esc(updateInfo.currentVersion)} · 仓库 ${esc(updateInfo.repo)}）。</div>`
    : '';

  return `
    <div class="page-header">
      <div>
        <h1>关于 DaMail Desktop</h1>
        <p>社区非官方 Windows 桌面衍生客户端 · 开源合规与独立反馈渠道说明。</p>
      </div>
    </div>

    <div class="card">
      <div class="row-between" style="margin-bottom:12px;">
        <div>
          <h2 class="card-title">DaMail Desktop v${esc(s.desktopVersion)}</h2>
          <p class="card-desc" style="margin-bottom:0;">基于 Tauri v2（Rust + Edge WebView2）构建的轻量 Windows 桌面端。</p>
        </div>
        <span class="badge badge-blue">社区非官方衍生版</span>
      </div>

      <div class="notice-box" style="margin-bottom:14px;">
        <strong>独立衍生声明：</strong>本客户端由社区仓库 <strong>${esc(s.desktopRepo)}</strong> 独立维护，基于上游开源项目
        <strong>gopkg-dev/damail</strong>（MIT License，<code>Copyright (c) 2026 Karen</code>）二次衍生，仅负责 Windows 桌面壳封装与原生体验增强，
        并非上游官方客户端。桌面客户端相关的安装、托盘、通知、热键或 WebView 问题请务必向本衍生仓库反馈，<strong>请勿提交至上游服务端仓库</strong>。
      </div>

      <div class="row">
        <button class="btn btn-primary" data-action="check-updates" ${checkingUpdate ? 'disabled' : ''}>
          ${checkingUpdate ? '正在检查桌面版更新...' : '检查桌面版更新'}
        </button>
        <button class="btn" data-external="${esc(s.desktopIssuesUrl)}">桌面端问题反馈（GitHub Issues）</button>
        <button class="btn" data-external="${esc(s.desktopReleasesUrl)}">桌面端发布页</button>
        <button class="btn" data-external="${esc(s.upstreamRepoUrl)}">致谢上游 gopkg-dev/damail</button>
      </div>

      ${updateBox ? `<div style="margin-top:14px;">${updateBox}</div>` : ''}
    </div>

    <div class="card">
      <h2 class="card-title">安全边界与开源许可</h2>
      <ul style="margin:8px 0 0;padding-left:20px;color:var(--text-secondary);font-size:13px;">
        <li><strong>零上游侵入：</strong>服务端与 Web 源码保持纯净，所有桌面逻辑收敛于 <code>desktop/</code>。</li>
        <li><strong>严格同源白名单：</strong>远程 WebView 仅在严格匹配用户已保存服务器 Origin 时可调用窄桥接命令，不暴露文件系统或任意命令执行权限。</li>
        <li><strong>外链强制隔离：</strong>所有非当前 DaMail Server 的外部链接一律由 Windows 默认浏览器打开，完整保留上游钓鱼链接二次确认保护。</li>
        <li><strong>MIT 许可：</strong>完整保留上游 <code>LICENSE</code>（Copyright (c) 2026 Karen）及 <code>desktop/THIRD_PARTY_NOTICES.md</code> 第三方声明。</li>
      </ul>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root || !state) return;

  const s = state;
  const activeProfile = s.config.profiles.find((p) => p.id === s.config.activeProfileId) ?? null;

  const mainBody =
    activeTab === 'servers'
      ? renderServersTab(s)
      : activeTab === 'settings'
        ? renderSettingsTab(s)
        : renderAboutTab(s);

  root.innerHTML = `
    <div class="shell">
      <aside class="sidebar">
        <div class="brand">
          <svg class="brand-icon" viewBox="0 0 64 64" fill="none" aria-hidden="true">
            <defs>
              <linearGradient id="dm-grad" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#5a9bff"/>
                <stop offset="1" stop-color="#1677ff"/>
              </linearGradient>
            </defs>
            <rect width="64" height="64" rx="18" fill="url(#dm-grad)"/>
            <rect x="14" y="19" width="36" height="26" rx="5" fill="#fff"/>
            <path d="M16 22.5 32 34l16-11.5" stroke="#1677ff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <div>
            <div class="brand-title">DaMail Desktop</div>
            <div class="brand-sub">v${esc(s.desktopVersion)} · <span class="badge badge-slate">社区版</span></div>
          </div>
        </div>

        <nav class="nav">
          <button class="nav-btn ${activeTab === 'servers' ? 'active' : ''}" data-tab="servers">
            <span>连接中心</span>
            <span class="badge badge-slate">${s.config.profiles.length}</span>
          </button>
          <button class="nav-btn ${activeTab === 'settings' ? 'active' : ''}" data-tab="settings">
            <span>桌面设置</span>
            ${s.recentCodes.length ? `<span class="badge badge-blue">OTP ${s.recentCodes.length}</span>` : ''}
          </button>
          <button class="nav-btn ${activeTab === 'about' ? 'active' : ''}" data-tab="about">
            <span>关于与合规</span>
          </button>
        </nav>

        <div class="sidebar-footer">
          <div>未读邮件：<strong>${s.unreadTotal}</strong> · 待审批：<strong>${s.pendingApprovalTotal}</strong></div>
          ${
            activeProfile
              ? `<button class="btn btn-primary btn-sm" data-connect-id="${esc(activeProfile.id)}" ${connectingId ? 'disabled' : ''}>返回 ${esc(activeProfile.name)}</button>`
              : '<div>尚未连接 DaMail 服务器</div>'
          }
        </div>
      </aside>

      <main class="content">
        <div class="container">${mainBody}</div>
      </main>
    </div>
    ${toastMsg ? `<div class="toast-bar">${esc(toastMsg)}</div>` : ''}
  `;

  bindEvents();
}

function bindEvents() {
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = (btn.dataset.tab as TabKey) || 'servers';
      render();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-connect-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.connectId;
      if (id) void handleConnect(id);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-edit-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.editId;
      const found = state?.config.profiles.find((p) => p.id === id);
      if (found) {
        resetProfileForm(found);
        render();
        document.getElementById('profile-form-card')?.scrollIntoView({ behavior: 'smooth' });
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-delete-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.deleteId;
      if (id) void handleDeleteProfile(id);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-copy-code]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.dataset.copyCode;
      if (!code) return;
      try {
        await invoke('copy_code_from_launcher', { text: code });
        showToast(`已复制验证码 ${code}`);
      } catch (e) {
        showToast(String(e));
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-external]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.external;
      if (url) void openExternal(url);
    });
  });

  const nameInput = document.getElementById('pf-name') as HTMLInputElement | null;
  const urlInput = document.getElementById('pf-url') as HTMLInputElement | null;
  const noteInput = document.getElementById('pf-note') as HTMLInputElement | null;
  nameInput?.addEventListener('input', () => {
    formName = nameInput.value;
  });
  urlInput?.addEventListener('input', () => {
    formUrl = urlInput.value;
  });
  noteInput?.addEventListener('input', () => {
    formNote = noteInput.value;
  });

  document.querySelector('[data-action="probe"]')?.addEventListener('click', () => void handleProbe());
  document.querySelector('[data-action="save-only"]')?.addEventListener('click', () => void handleSaveProfile(false));
  document.querySelector('[data-action="save-connect"]')?.addEventListener('click', () => void handleSaveProfile(true));
  document.querySelector('[data-action="cancel-edit"]')?.addEventListener('click', () => {
    resetProfileForm();
    render();
  });
  document.querySelector('[data-action="retry-active"]')?.addEventListener('click', () => void handleRetryActive());
  document.querySelector('[data-action="focus-form"]')?.addEventListener('click', () => {
    document.getElementById('pf-url')?.focus();
  });
  document.querySelector('[data-action="check-updates"]')?.addEventListener('click', () => void handleCheckUpdates());

  // Settings tab listeners
  const closeSel = document.getElementById('set-close-behavior') as HTMLSelectElement | null;
  closeSel?.addEventListener('change', () => {
    void handleUpdateSettings({ closeBehavior: closeSel.value as CloseBehavior });
  });

  const autostartCb = document.getElementById('set-autostart') as HTMLInputElement | null;
  autostartCb?.addEventListener('change', () => {
    void handleAutostartToggle(autostartCb.checked);
  });

  const startMinCb = document.getElementById('set-start-minimized') as HTMLInputElement | null;
  startMinCb?.addEventListener('change', () => {
    void handleUpdateSettings({ startMinimized: startMinCb.checked });
  });

  document.querySelector('[data-action="save-shortcut"]')?.addEventListener('click', () => {
    const enabled = (document.getElementById('set-shortcut-enabled') as HTMLInputElement | null)?.checked ?? false;
    const key = (document.getElementById('set-shortcut-key') as HTMLInputElement | null)?.value ?? '';
    void handleShortcutSave(enabled, key);
  });

  const bindNotifToggle = (id: string, field: keyof LauncherState['config']['notifications']) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    el?.addEventListener('change', () => {
      if (!state) return;
      void handleUpdateSettings({
        notifications: {
          ...state.config.notifications,
          [field]: el.checked,
        },
      });
    });
  };
  bindNotifToggle('n-enabled', 'enabled');
  bindNotifToggle('n-dnd', 'doNotDisturb');
  bindNotifToggle('n-new-mail', 'newMail');
  bindNotifToggle('n-pending', 'pendingApproval');
  bindNotifToggle('n-otp', 'otpAlert');
  bindNotifToggle('n-autocopy', 'autoCopyOtp');
}

if (window.__TAURI__?.event?.listen) {
  void window.__TAURI__.event.listen('desktop:launcher-view', (ev) => {
    const view = String(ev.payload ?? 'servers');
    if (view === 'servers' || view === 'settings' || view === 'about') {
      activeTab = view;
    }
    void loadState(false);
  });
}

void loadState(true);
