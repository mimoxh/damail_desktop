import {
  buildMailSnapshot,
  isLocalLauncherLocation,
  nextHistoryState,
  selectSendingAccountId,
  type UpstreamAccountSummary,
  type UpstreamDraftSummary,
  type UpstreamStats,
  type UpstreamThreadSummary,
} from './bridge-helpers.ts';
import type { BridgeStatus, MailtoPayload, PendingBridgeAction, RecentOtpEntry } from './types.ts';

(function initDaMailDesktopBridge() {
  if (typeof window === 'undefined') return;
  if (isLocalLauncherLocation(window.location)) return;
  if (window.__DAMAIL_DESKTOP_BRIDGE__) return;
  window.__DAMAIL_DESKTOP_BRIDGE__ = true;

  const tauriInvoke = async <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const invoke = window.__TAURI__?.core?.invoke;
    if (!invoke) throw new Error('Tauri IPC unavailable');
    return invoke<T>(cmd, args);
  };

  let loggedIn = false;
  let eventSource: EventSource | null = null;
  let syncTimer: number | null = null;
  let syncInFlight = false;
  let consecutiveNetworkErrors = 0;
  let deferredMailto: MailtoPayload | null = null;
  let deferredCompose = false;
  let recentCodes: RecentOtpEntry[] = [];
  const aiCodesCache = new Map<number, string[]>();

  // ───────── Shadow DOM Toast, Offline Recovery Bar & Compact Desktop Pill ─────────

  let shadowRoot: ShadowRoot | null = null;
  let toastEl: HTMLDivElement | null = null;
  let toastTimer: number | null = null;
  let offlineBarEl: HTMLDivElement | null = null;
  let otpBtnEl: HTMLButtonElement | null = null;

  function ensureOverlayUi() {
    if (shadowRoot || !document.body) return;
    const host = document.createElement('div');
    host.id = 'damail-desktop-bridge-host';
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483000;pointer-events:none;';
    shadowRoot = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .wrap { display:flex; flex-direction:column; align-items:flex-end; gap:8px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif; }
      .toast { pointer-events:auto; max-width:340px; padding:10px 14px; border-radius:10px; background:rgba(15,23,42,0.94); color:#f8fafc; font-size:12.5px; line-height:1.45; box-shadow:0 10px 28px rgba(15,23,42,0.28); border:1px solid rgba(148,163,184,0.22); opacity:0; transform:translateY(6px); transition:all .18s ease; display:none; }
      .toast.show { display:block; opacity:1; transform:translateY(0); }
      .offline { pointer-events:auto; display:none; align-items:center; gap:8px; padding:8px 12px; border-radius:10px; background:#fef2f2; color:#991b1b; border:1px solid #fecaca; box-shadow:0 8px 22px rgba(153,27,27,0.14); font-size:12px; }
      .offline.show { display:inline-flex; }
      .offline button { background:#ffffff; border:1px solid #fca5a5; color:#991b1b; padding:3px 9px; border-radius:6px; font-weight:600; }
      .offline button:hover { background:#fee2e2; color:#7f1d1d; }
      .pill { pointer-events:auto; display:inline-flex; align-items:center; gap:6px; padding:5px 8px; border-radius:999px; background:rgba(255,255,255,0.92); color:#0f172a; border:1px solid rgba(15,23,42,0.12); box-shadow:0 6px 20px rgba(15,23,42,0.12); backdrop-filter:blur(10px); font-size:12px; }
      @media (prefers-color-scheme: dark) {
        .pill { background:rgba(30,41,59,0.9); color:#f1f5f9; border-color:rgba(148,163,184,0.24); }
      }
      button { appearance:none; border:none; background:transparent; color:inherit; font:inherit; cursor:pointer; padding:4px 8px; border-radius:999px; display:inline-flex; align-items:center; gap:5px; transition:background .15s ease; }
      button:hover { background:rgba(22,119,255,0.12); color:#1677ff; }
      .otp-btn { background:rgba(22,119,255,0.12); color:#1677ff; font-weight:600; display:none; }
      .otp-btn.visible { display:inline-flex; }
      .dot { width:6px; height:6px; border-radius:50%; background:#1677ff; display:inline-block; }
    `;

    const wrap = document.createElement('div');
    wrap.className = 'wrap';

    offlineBarEl = document.createElement('div');
    offlineBarEl.className = 'offline';
    const offlineText = document.createElement('span');
    offlineText.textContent = '与 DaMail 服务器断开连接';
    const retryBtn = document.createElement('button');
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => {
      void syncNow();
    });
    const switchBtn = document.createElement('button');
    switchBtn.textContent = '返回连接中心';
    switchBtn.addEventListener('click', () => {
      void tauriInvoke('bridge_report_load_error', {
        message: '工作区与 DaMail 服务器网络中断，已返回连接中心',
      });
    });
    offlineBarEl.append(offlineText, retryBtn, switchBtn);

    toastEl = document.createElement('div');
    toastEl.className = 'toast';

    const pill = document.createElement('div');
    pill.className = 'pill';

    otpBtnEl = document.createElement('button');
    otpBtnEl.className = 'otp-btn';
    otpBtnEl.title = '点击复制最近收到的验证码';
    otpBtnEl.addEventListener('click', async () => {
      const latest = recentCodes[0];
      if (!latest) return;
      try {
        await tauriInvoke('bridge_copy_text', { text: latest.code });
        showToast(`已复制验证码 ${latest.code}（来自 ${latest.from}）`);
      } catch {
        showToast('复制验证码失败');
      }
    });

    const settingsBtn = document.createElement('button');
    settingsBtn.innerHTML = '<span class="dot"></span><span>桌面设置</span>';
    settingsBtn.title = '打开 DaMail Desktop 连接与桌面设置';
    settingsBtn.addEventListener('click', () => {
      void tauriInvoke('bridge_open_launcher', { view: 'settings' });
    });

    pill.appendChild(otpBtnEl);
    pill.appendChild(settingsBtn);
    wrap.appendChild(offlineBarEl);
    wrap.appendChild(toastEl);
    wrap.appendChild(pill);
    shadowRoot.appendChild(style);
    shadowRoot.appendChild(wrap);
    document.body.appendChild(host);
    renderOtpChip();
  }

  function setOfflineBanner(visible: boolean) {
    ensureOverlayUi();
    if (!offlineBarEl) return;
    offlineBarEl.classList.toggle('show', visible);
  }

  function showToast(message: string, durationMs = 4200) {
    ensureOverlayUi();
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('show');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl?.classList.remove('show');
    }, durationMs);
  }

  function renderOtpChip() {
    if (!otpBtnEl) return;
    const latest = recentCodes[0];
    const fresh = latest && Date.now() - latest.receivedAtMs < 15 * 60 * 1000;
    if (latest && fresh) {
      otpBtnEl.textContent = `复制验证码 ${latest.code}`;
      otpBtnEl.classList.add('visible');
    } else {
      otpBtnEl.classList.remove('visible');
    }
  }

  // ───────── Same-origin Upstream API Calls ─────────

  async function apiGet<T>(path: string): Promise<T | null> {
    const res = await fetch(path, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { 'x-damail': '1' },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  }

  async function apiPost<T>(
    path: string,
    body: unknown,
  ): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
    const res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'x-damail': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: (payload as { error?: string }).error || `HTTP ${res.status}`,
      };
    }
    return { ok: true, status: res.status, data: payload as T };
  }

  // ───────── SPA Navigation (React Router v8 idx-safe) & Compose Integration ─────────

  function navigateSpa(targetPath: string) {
    if (window.location.pathname + window.location.search === targetPath) return;
    try {
      const nextState = nextHistoryState(window.history.state);
      window.history.pushState(nextState, '', targetPath);
      window.dispatchEvent(new PopStateEvent('popstate', { state: nextState }));
    } catch {
      window.location.assign(targetPath);
    }
  }

  async function waitForSelector<T extends Element>(selector: string, timeoutMs = 5000): Promise<T | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = document.querySelector<T>(selector);
      if (found) return found;
      await new Promise((r) => window.setTimeout(r, 140));
    }
    return null;
  }

  async function triggerPlainCompose() {
    if (!loggedIn) {
      deferredCompose = true;
      showToast('请先登录 DaMail，登录后将自动打开写信界面');
      return;
    }
    if (window.location.pathname !== '/mail') {
      navigateSpa('/mail');
    }
    const btn =
      (await waitForSelector<HTMLButtonElement>('.compose-button:not([disabled])', 2800)) ||
      (await waitForSelector<HTMLButtonElement>('nav.app-rail button.ant-btn-primary:not([disabled])', 1200));
    if (btn) {
      btn.click();
    } else {
      showToast('请先在 DaMail 中添加至少一个发件邮箱后再写信');
    }
  }

  async function triggerMailtoCompose(payload: MailtoPayload) {
    if (!loggedIn) {
      deferredMailto = payload;
      showToast('请先登录 DaMail，登录后将自动打开预填邮件草稿');
      return;
    }

    const accounts = await apiGet<UpstreamAccountSummary[]>('/api/v1/accounts');
    const accountId = selectSendingAccountId(accounts ?? [], new URLSearchParams(window.location.search));
    if (!accountId) {
      showToast('尚未配置发件邮箱，请先在「设置 → 邮箱账户」中添加邮箱');
      navigateSpa('/settings/accounts?add=1');
      return;
    }

    const created = await apiPost<{ id: number }>('/api/v1/drafts', {
      mode: 'new',
      accountId,
      to: payload.to,
      cc: payload.cc,
      bcc: payload.bcc,
      subject: payload.subject,
      body: payload.body,
    });

    if (!created.ok || !created.data?.id) {
      showToast(`无法创建预填草稿：${created.error ?? '未知错误'}`);
      return;
    }

    const draftId = created.data.id;
    navigateSpa('/outbox?tab=drafts');
    const subjectEl = await waitForSelector<HTMLElement>(`tr[data-row-key="${draftId}"] .outbox-subject`, 6000);
    if (subjectEl) {
      subjectEl.click();
    } else {
      showToast('已创建预填草稿，请在「草稿」列表中点击打开');
    }
  }

  async function drainPendingActions() {
    try {
      while (true) {
        const action = await tauriInvoke<PendingBridgeAction | null>('bridge_consume_pending_action');
        if (!action) break;
        switch (action.type) {
          case 'checkNow':
            await syncNow();
            break;
          case 'openPendingApprovals':
            navigateSpa('/outbox?tab=pending');
            break;
          case 'openThread':
            navigateSpa(`/mail?view=all&thread=${encodeURIComponent(action.threadId)}`);
            break;
          case 'openUnread':
            navigateSpa('/mail?view=unread');
            break;
          case 'compose':
            await triggerPlainCompose();
            break;
          case 'mailto':
            await triggerMailtoCompose(action.payload);
            break;
        }
      }
    } catch {
      // Ignore IPC denial or transient navigation race
    }
  }

  // ───────── Realtime SSE + Snapshot Sync ─────────

  function scheduleSync(delayMs = 700) {
    if (syncTimer) window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(() => {
      syncTimer = null;
      void syncNow();
    }, delayMs);
  }

  function ensureSse() {
    if (eventSource || !loggedIn) return;
    try {
      const es = new EventSource('/api/v1/events');
      eventSource = es;
      const trigger = () => scheduleSync(700);
      es.addEventListener('messages.new', trigger);
      es.addEventListener('messages.updated', trigger);
      es.addEventListener('drafts.updated', trigger);
      es.addEventListener('account.status', trigger);
      es.addEventListener('error', () => {
        if (es.readyState === EventSource.CLOSED) {
          es.close();
          if (eventSource === es) eventSource = null;
        }
      });
    } catch {
      eventSource = null;
    }
  }

  function closeSse() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  }

  async function syncNow() {
    if (syncInFlight) return;
    syncInFlight = true;
    try {
      const auth = await apiGet<{ needsSetup: boolean; user: { id: number; username: string } | null }>(
        '/api/auth/status',
      );
      consecutiveNetworkErrors = 0;
      setOfflineBanner(false);

      if (!auth || !auth.user) {
        loggedIn = false;
        closeSse();
        return;
      }

      const wasLoggedIn = loggedIn;
      loggedIn = true;
      ensureSse();

      if (!wasLoggedIn) {
        if (deferredMailto) {
          const pending = deferredMailto;
          deferredMailto = null;
          void triggerMailtoCompose(pending);
        } else if (deferredCompose) {
          deferredCompose = false;
          void triggerPlainCompose();
        }
      }

      const [accounts, stats, threadsResp, pendingDrafts] = await Promise.all([
        apiGet<UpstreamAccountSummary[]>('/api/v1/accounts'),
        apiGet<UpstreamStats>('/api/v1/stats'),
        apiGet<{ items: UpstreamThreadSummary[] }>('/api/v1/threads?view=unread&limit=20'),
        apiGet<UpstreamDraftSummary[]>('/api/v1/drafts?status=pending'),
      ]);

      const unreadThreads = threadsResp?.items ?? [];
      // Fetch AI extracted OTP codes ONLY for safe/non-dangerous threads flagged with `insight.hasCode`
      const needCodeIds = unreadThreads
        .filter((t) => t.risk !== 'dangerous' && t.insight?.hasCode && !aiCodesCache.has(t.latestMessageId))
        .slice(0, 5)
        .map((t) => t.latestMessageId);

      if (needCodeIds.length) {
        await Promise.all(
          needCodeIds.map(async (id) => {
            const detail = await apiGet<{
              security?: { verdict?: string } | null;
              insight?: { extracted?: { codes?: string[] } } | null;
            }>(`/api/v1/messages/${id}?format=text`);
            const isDangerous = detail?.security?.verdict === 'dangerous';
            const codes = isDangerous ? [] : (detail?.insight?.extracted?.codes ?? []);
            aiCodesCache.set(id, codes);
            if (aiCodesCache.size > 200) {
              const firstKey = aiCodesCache.keys().next().value;
              if (firstKey !== undefined) aiCodesCache.delete(firstKey);
            }
          }),
        );
      }

      const snapshot = buildMailSnapshot({
        serverKey: window.location.origin,
        accounts: accounts ?? [],
        stats,
        unreadThreads,
        pendingDrafts: pendingDrafts ?? [],
        aiCodesByMessageId: aiCodesCache,
      });

      const updatedCodes = await tauriInvoke<RecentOtpEntry[]>('bridge_sync_snapshot', { snapshot });
      if (Array.isArray(updatedCodes)) {
        recentCodes = updatedCodes;
        renderOtpChip();
      }
    } catch {
      consecutiveNetworkErrors += 1;
      if (consecutiveNetworkErrors >= 2 || !navigator.onLine) {
        setOfflineBanner(true);
      }
    } finally {
      syncInFlight = false;
    }
  }

  async function bootstrap() {
    ensureOverlayUi();
    try {
      const status = await tauriInvoke<BridgeStatus>('bridge_get_status');
      recentCodes = status.recentCodes ?? [];
      renderOtpChip();
    } catch {
      return;
    }

    if (window.__TAURI__?.event?.listen) {
      void window.__TAURI__.event.listen('desktop:pending-action', () => {
        void drainPendingActions();
      });
    }

    window.addEventListener('offline', () => setOfflineBanner(true));
    window.addEventListener('online', () => {
      scheduleSync(300);
    });

    await syncNow();
    await drainPendingActions();

    window.setInterval(() => {
      void syncNow();
      void drainPendingActions();
    }, 45_000);

    window.addEventListener('focus', () => {
      scheduleSync(400);
      void drainPendingActions();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void bootstrap(), { once: true });
  } else {
    void bootstrap();
  }
})();
