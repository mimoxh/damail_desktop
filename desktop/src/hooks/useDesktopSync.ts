import { useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { getLocale } from '@web/i18n';
import {
  buildMailSnapshot,
  evaluateSnapshotFetchResponses,
  selectSendingAccountId,
  type UpstreamAccountSummary,
  type UpstreamDraftSummary,
  type UpstreamStats,
  type UpstreamThreadSummary,
} from '../bridge-helpers';
import { handleDesktopUnauthorizedSession, subscribeDesktopUnauthorized } from '../cache-helpers';
import { resolveDesktopSettingsActionRoute } from '../desktop-nav';
import { desktopApi, hasTauri, listenDesktop } from '../desktop-api';
import type { MailtoPayload, PendingDesktopAction } from '../types';

interface ApiGetResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  networkError: boolean;
}

async function apiGet<T>(path: string): Promise<ApiGetResult<T>> {
  try {
    const res = await fetch(path, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { 'x-damail': '1' },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null, networkError: false };
    }
    const data = (await res.json()) as T;
    return { ok: true, status: res.status, data, networkError: false };
  } catch {
    return { ok: false, status: 0, data: null, networkError: true };
  }
}

async function apiPost<T>(
  path: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-damail': '1', 'content-type': 'application/json' },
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

async function waitForSelector<T extends Element>(selector: string, timeoutMs = 5000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = document.querySelector<T>(selector);
    if (found) return found;
    await new Promise((r) => window.setTimeout(r, 120));
  }
  return null;
}

/**
 * Native React hook:
 * - Streams real-time SSE events via `/api/v1/events` through our loopback gateway
 * - Reports unread counts, pending Agent approvals, and phishing-guarded OTPs to Rust tray/notifications
 * - Handles tray menu actions, WinRT toast activation callbacks, and `mailto:` protocol drafts
 * - Tracks server connectivity for the native inline reconnect banner
 */
export function useDesktopSync(opts: {
  loggedIn: boolean;
  serverKey: string | null;
  onRefreshDesktopState: () => Promise<void>;
  onSwitchServer: () => void;
}) {
  const { loggedIn, serverKey, onRefreshDesktopState, onSwitchServer } = opts;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { message } = App.useApp();

  const [serverOffline, setServerOffline] = useState(false);
  const aiCodesCache = useRef(new Map<number, string[]>());
  const syncInFlight = useRef(false);
  const consecutiveErrors = useRef(0);
  const deferredMailto = useRef<MailtoPayload | null>(null);
  const deferredCompose = useRef(false);

  // Stabilize frequently recreated parent/router callbacks & reactive flags via refs so Tauri
  // listeners and SSE EventSource are never torn down and recreated on state updates (M-6).
  const loggedInRef = useRef(loggedIn);
  loggedInRef.current = loggedIn;
  const serverKeyRef = useRef(serverKey);
  serverKeyRef.current = serverKey;
  const onRefreshDesktopStateRef = useRef(onRefreshDesktopState);
  onRefreshDesktopStateRef.current = onRefreshDesktopState;
  const onSwitchServerRef = useRef(onSwitchServer);
  onSwitchServerRef.current = onSwitchServer;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const messageRef = useRef(message);
  messageRef.current = message;

  // Immediately wipe per-message OTP cache and offline counter on every server switch
  useEffect(() => {
    aiCodesCache.current.clear();
    consecutiveErrors.current = 0;
    setServerOffline(false);
  }, [serverKey]);

  // Reset sync caches whenever any layer (React Query or sync loop) detects a 401 session expiry
  useEffect(() => {
    return subscribeDesktopUnauthorized(() => {
      consecutiveErrors.current = 0;
      setServerOffline(false);
      aiCodesCache.current.clear();
    });
  }, []);

  const handleUnauthorizedSession = useCallback(async () => {
    await handleDesktopUnauthorizedSession(qc, {
      clearNativeSession: hasTauri() ? () => desktopApi.clearActiveSession() : undefined,
    });
    await onRefreshDesktopStateRef.current();
  }, [qc]);

  const syncNow = useCallback(async () => {
    const activeLoggedIn = loggedInRef.current;
    const activeServerKey = serverKeyRef.current;
    if (!hasTauri() || !activeLoggedIn || !activeServerKey || syncInFlight.current) return;
    syncInFlight.current = true;
    try {
      const [accountsRes, statsRes, threadsRes, pendingDraftsRes, failedDraftsRes] = await Promise.all([
        apiGet<UpstreamAccountSummary[]>('/api/v1/accounts'),
        apiGet<UpstreamStats>('/api/v1/stats'),
        apiGet<{ items: UpstreamThreadSummary[] }>('/api/v1/threads?view=unread&limit=20'),
        apiGet<UpstreamDraftSummary[]>('/api/v1/drafts?status=pending'),
        apiGet<UpstreamDraftSummary[]>('/api/v1/drafts?status=failed'),
      ]);

      // Discard stale in-flight fetches if the user switched server or signed out mid-request.
      if (!loggedInRef.current || serverKeyRef.current !== activeServerKey) {
        return;
      }

      const verdict = evaluateSnapshotFetchResponses([
        accountsRes,
        statsRes,
        threadsRes,
        pendingDraftsRes,
        failedDraftsRes,
      ]);

      // HTTP 401 means session expired/revoked — never misreport as offline; fall back cleanly to login
      if (verdict === 'unauthorized') {
        await handleUnauthorizedSession();
        return;
      }

      // On ANY core endpoint failure, skip submitting a snapshot rather than constructing fake `[]`
      // zeros that would flash the taskbar badge or wipe account-error deduplication state (m-12).
      if (verdict === 'network_error') {
        consecutiveErrors.current += 1;
        if (consecutiveErrors.current >= 2) setServerOffline(true);
        return;
      }
      if (verdict === 'skip') {
        return;
      }

      const accounts = accountsRes.data!;
      const stats = statsRes.data!;
      const threadsResp = threadsRes.data!;
      const pendingDrafts = pendingDraftsRes.data!;
      const failedDrafts = failedDraftsRes.data!;

      consecutiveErrors.current = 0;
      setServerOffline(false);

      // Fetch waiting threads only when followUpsDue > 0 (or stats didn't specify followUpsDue)
      let waitingThreads: UpstreamThreadSummary[] = [];
      if (stats.followUpsDue === undefined || stats.followUpsDue > 0) {
        const waitingRes = await apiGet<{ items: UpstreamThreadSummary[] }>('/api/v1/threads?view=waiting&limit=50');
        if (waitingRes.status === 401) {
          await handleUnauthorizedSession();
          return;
        }
        if (!waitingRes.ok || !waitingRes.data) {
          return;
        }
        waitingThreads = waitingRes.data.items ?? [];
      }

      const unreadThreads = threadsResp.items ?? [];
      const needCodeIds = unreadThreads
        .filter((t) => t.risk !== 'dangerous' && t.insight?.hasCode && !aiCodesCache.current.has(t.latestMessageId))
        .slice(0, 5)
        .map((t) => t.latestMessageId);

      if (needCodeIds.length) {
        let saw401 = false;
        await Promise.all(
          needCodeIds.map(async (id) => {
            const detailRes = await apiGet<{
              security?: { verdict?: string } | null;
              insight?: { extracted?: { codes?: string[] } } | null;
            }>(`/api/v1/messages/${id}?format=text`);
            if (detailRes.status === 401) {
              saw401 = true;
              return;
            }
            if (!detailRes.ok) return;
            const detail = detailRes.data;
            const isDangerous = detail?.security?.verdict === 'dangerous';
            const codes = isDangerous ? [] : (detail?.insight?.extracted?.codes ?? []);
            aiCodesCache.current.set(id, codes);
            if (aiCodesCache.current.size > 200) {
              const firstKey = aiCodesCache.current.keys().next().value;
              if (firstKey !== undefined) aiCodesCache.current.delete(firstKey);
            }
          }),
        );
        if (saw401) {
          await handleUnauthorizedSession();
          return;
        }
      }

      if (!loggedInRef.current || serverKeyRef.current !== activeServerKey) {
        return;
      }

      const snapshot = buildMailSnapshot({
        serverKey: activeServerKey,
        locale: getLocale(),
        accounts,
        stats,
        unreadThreads,
        pendingDrafts,
        failedDrafts,
        waitingThreads,
        aiCodesByMessageId: aiCodesCache.current,
      });

      await desktopApi.syncMailSnapshot(snapshot);
    } catch {
      consecutiveErrors.current += 1;
      if (consecutiveErrors.current >= 2 || !navigator.onLine) {
        setServerOffline(true);
      }
    } finally {
      syncInFlight.current = false;
    }
  }, [handleUnauthorizedSession]);

  const triggerPlainCompose = useCallback(async () => {
    const zh = getLocale() === 'zh-CN';
    if (!loggedInRef.current) {
      deferredCompose.current = true;
      messageRef.current.info(
        zh ? '请先登录 DaMail，登录后将自动打开写信界面' : 'Sign in to DaMail first; compose will open automatically.',
      );
      return;
    }
    navigateRef.current('/mail');
    // Side panel, or the icon rail when the panel is collapsed or the window is narrower than 1024px
    const btn = await waitForSelector<HTMLButtonElement>(
      '.compose-button:not([disabled]), nav.app-rail button.ant-btn-primary:not([disabled])',
      4000,
    );
    if (btn) btn.click();
    else {
      messageRef.current.warning(
        zh ? '请先添加至少一个发件邮箱后再写信' : 'Add at least one email account before composing.',
      );
    }
  }, []);

  const triggerMailtoCompose = useCallback(
    async (payload: MailtoPayload) => {
      const zh = getLocale() === 'zh-CN';
      if (!loggedInRef.current) {
        deferredMailto.current = payload;
        messageRef.current.info(
          zh
            ? '请先登录 DaMail，登录后将自动打开预填邮件草稿'
            : 'Sign in to DaMail first; the prefilled draft will open automatically.',
        );
        return;
      }

      const accountsRes = await apiGet<UpstreamAccountSummary[]>('/api/v1/accounts');
      if (accountsRes.status === 401) {
        await handleUnauthorizedSession();
        return;
      }
      const accountId = selectSendingAccountId(accountsRes.data ?? [], new URLSearchParams(window.location.search));
      if (!accountId) {
        messageRef.current.warning(
          zh
            ? '尚未配置发件邮箱，请先在「设置 → 邮箱账户」中添加邮箱'
            : 'No email account configured yet. Add one under Settings -> Email Accounts.',
        );
        navigateRef.current('/settings/accounts?add=1');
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
      if (created.status === 401) {
        await handleUnauthorizedSession();
        return;
      }
      if (!created.ok || !created.data?.id) {
        messageRef.current.error(
          zh
            ? `无法创建预填草稿：${created.error ?? '未知错误'}`
            : `Failed to create prefilled draft: ${created.error ?? 'Unknown error'}`,
        );
        return;
      }

      const draftId = created.data.id;
      await qc.invalidateQueries({ queryKey: ['drafts'] });
      navigateRef.current('/outbox?tab=drafts');
      const subjectEl = await waitForSelector<HTMLElement>(`tr[data-row-key="${draftId}"] .outbox-subject`, 6000);
      if (subjectEl) subjectEl.click();
      else {
        messageRef.current.info(
          zh ? '已创建预填草稿，请在「草稿」列表中打开' : 'Prefilled draft created; open it from Drafts.',
        );
      }
    },
    [handleUnauthorizedSession, qc],
  );

  const drainActions = useCallback(async () => {
    if (!hasTauri()) return;
    try {
      while (true) {
        const action: PendingDesktopAction | null = await desktopApi.consumePendingAction();
        if (!action) break;
        switch (action.type) {
          case 'checkNow':
            await qc.invalidateQueries();
            await syncNow();
            break;
          case 'openPendingApprovals':
            navigateRef.current('/outbox?tab=pending');
            break;
          case 'openThread':
            navigateRef.current(`/mail?view=all&thread=${encodeURIComponent(action.threadId)}`);
            break;
          case 'openUnread':
            navigateRef.current('/mail?view=unread');
            break;
          case 'openDesktopSettings':
            if (loggedInRef.current) {
              navigateRef.current(resolveDesktopSettingsActionRoute(action.tab));
            }
            break;
          case 'openPath':
            if (
              loggedInRef.current &&
              typeof action.path === 'string' &&
              action.path.startsWith('/') &&
              !action.path.startsWith('//')
            ) {
              navigateRef.current(action.path);
            }
            break;
          case 'switchServer':
            onSwitchServerRef.current();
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
      // Ignore transient races
    }
  }, [qc, syncNow, triggerMailtoCompose, triggerPlainCompose]);

  // Execute deferred mailto/compose as soon as user logs in
  useEffect(() => {
    if (!loggedIn) return;
    if (deferredMailto.current) {
      const payload = deferredMailto.current;
      deferredMailto.current = null;
      void triggerMailtoCompose(payload);
    } else if (deferredCompose.current) {
      deferredCompose.current = false;
      void triggerPlainCompose();
    }
  }, [loggedIn, triggerMailtoCompose, triggerPlainCompose]);

  // Listen to Rust pending actions, tray/config state changes, and background Toast mutations.
  // Registered once per QueryClient lifetime with strict `disposed` cleanup guards (M-6, M-17).
  useEffect(() => {
    if (!hasTauri()) return;
    let disposed = false;
    void drainActions();
    let unlistenAction: (() => void) | null = null;
    let unlistenState: (() => void) | null = null;
    let unlistenMutated: (() => void) | null = null;

    void listenDesktop('desktop:pending-action', () => {
      void drainActions();
      void onRefreshDesktopStateRef.current();
    }).then((fn) => {
      if (disposed) fn();
      else unlistenAction = fn;
    });

    void listenDesktop('desktop:state-changed', () => {
      void onRefreshDesktopStateRef.current();
    }).then((fn) => {
      if (disposed) fn();
      else unlistenState = fn;
    });

    void listenDesktop('desktop:mail-mutated', () => {
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['thread'] });
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      void qc.invalidateQueries({ queryKey: ['stats'] });
      void qc.invalidateQueries({ queryKey: ['folders'] });
      void syncNow();
    }).then((fn) => {
      if (disposed) fn();
      else unlistenMutated = fn;
    });

    return () => {
      disposed = true;
      unlistenAction?.();
      unlistenState?.();
      unlistenMutated?.();
    };
  }, [drainActions, qc, syncNow]);

  // Subscribe to same-origin SSE with exponential backoff reconnect + silent-disconnect watchdog,
  // rebuilt ONLY when `[loggedIn, serverKey]` actually changes (M-6, m-13).
  const syncNowRef = useRef(syncNow);
  syncNowRef.current = syncNow;
  const drainActionsRef = useRef(drainActions);
  drainActionsRef.current = drainActions;

  useEffect(() => {
    if (!hasTauri() || !loggedIn || !serverKey) {
      setServerOffline(false);
      return;
    }

    let disposed = false;
    let timer: number | null = null;
    let retryTimer: number | null = null;
    let es: EventSource | null = null;
    let retries = 0;
    let hasConnectedOnce = false;
    let lastSeen = Date.now();

    const markSeen = () => {
      lastSeen = Date.now();
    };

    const schedule = () => {
      if (disposed) return;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void syncNowRef.current();
      }, 650);
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      if (retryTimer) window.clearTimeout(retryTimer);
      const delayMs = Math.min(30_000, 1000 * 2 ** retries);
      retries = Math.min(retries + 1, 6);
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };

    const connect = () => {
      if (disposed) return;
      es?.close();
      es = null;
      markSeen();
      try {
        const nextEs = new EventSource('/api/v1/events');
        es = nextEs;
        const onDomainEvent = () => {
          markSeen();
          schedule();
        };
        nextEs.addEventListener('open', markSeen);
        nextEs.addEventListener('ping', markSeen);
        nextEs.addEventListener('message', markSeen);
        nextEs.addEventListener('ready', () => {
          markSeen();
          if (hasConnectedOnce || retries > 0) {
            schedule();
          }
          hasConnectedOnce = true;
          retries = 0;
        });
        nextEs.addEventListener('messages.new', onDomainEvent);
        nextEs.addEventListener('messages.updated', onDomainEvent);
        nextEs.addEventListener('drafts.updated', onDomainEvent);
        nextEs.addEventListener('followups.updated', onDomainEvent);
        nextEs.addEventListener('account.status', onDomainEvent);
        nextEs.addEventListener('error', () => {
          if (disposed || es !== nextEs) return;
          nextEs.close();
          es = null;
          scheduleReconnect();
        });
      } catch {
        es = null;
        scheduleReconnect();
      }
    };

    void syncNowRef.current();
    connect();

    // Upstream sends `ping` every 25s; rebuild silently stalled half-open sockets after 75s.
    const sseWatchdog = window.setInterval(() => {
      if (disposed) return;
      if (es && es.readyState !== EventSource.CLOSED && Date.now() - lastSeen > 75_000) {
        es.close();
        es = null;
        scheduleReconnect();
      }
    }, 15_000);

    const poll = window.setInterval(() => {
      void syncNowRef.current();
      void drainActionsRef.current();
    }, 45_000);

    const onFocus = () => {
      schedule();
      void drainActionsRef.current();
    };
    const onOffline = () => setServerOffline(true);
    const onOnline = () => {
      schedule();
      if (!es && !retryTimer) {
        retries = 0;
        connect();
      }
    };

    window.addEventListener('focus', onFocus);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
      if (retryTimer) window.clearTimeout(retryTimer);
      window.clearInterval(sseWatchdog);
      window.clearInterval(poll);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      es?.close();
      es = null;
    };
  }, [loggedIn, serverKey]);

  return { serverOffline, retrySync: syncNow };
}
