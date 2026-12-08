import { useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  buildMailSnapshot,
  selectSendingAccountId,
  type UpstreamAccountSummary,
  type UpstreamDraftSummary,
  type UpstreamStats,
  type UpstreamThreadSummary,
} from '../bridge-helpers';
import { desktopApi, hasTauri, listenDesktop } from '../desktop-api';
import type { MailtoPayload, PendingDesktopAction } from '../types';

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
 * Native React hook replacing the old injected bridge.js:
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

  const syncNow = useCallback(async () => {
    if (!hasTauri() || !loggedIn || !serverKey || syncInFlight.current) return;
    syncInFlight.current = true;
    try {
      const [accounts, stats, threadsResp, pendingDrafts] = await Promise.all([
        apiGet<UpstreamAccountSummary[]>('/api/v1/accounts'),
        apiGet<UpstreamStats>('/api/v1/stats'),
        apiGet<{ items: UpstreamThreadSummary[] }>('/api/v1/threads?view=unread&limit=20'),
        apiGet<UpstreamDraftSummary[]>('/api/v1/drafts?status=pending'),
      ]);

      if (!accounts && !stats && !threadsResp) {
        consecutiveErrors.current += 1;
        if (consecutiveErrors.current >= 2) setServerOffline(true);
        return;
      }

      consecutiveErrors.current = 0;
      setServerOffline(false);

      const unreadThreads = threadsResp?.items ?? [];
      const needCodeIds = unreadThreads
        .filter((t) => t.risk !== 'dangerous' && t.insight?.hasCode && !aiCodesCache.current.has(t.latestMessageId))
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
            aiCodesCache.current.set(id, codes);
            if (aiCodesCache.current.size > 200) {
              const firstKey = aiCodesCache.current.keys().next().value;
              if (firstKey !== undefined) aiCodesCache.current.delete(firstKey);
            }
          }),
        );
      }

      const snapshot = buildMailSnapshot({
        serverKey,
        accounts: accounts ?? [],
        stats,
        unreadThreads,
        pendingDrafts: pendingDrafts ?? [],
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
  }, [loggedIn, serverKey]);

  const triggerPlainCompose = useCallback(async () => {
    if (!loggedIn) {
      deferredCompose.current = true;
      message.info('请先登录 DaMail，登录后将自动打开写信界面');
      return;
    }
    navigate('/mail');
    const btn =
      (await waitForSelector<HTMLButtonElement>('.compose-button:not([disabled])', 2800)) ||
      (await waitForSelector<HTMLButtonElement>('nav.app-rail button.ant-btn-primary:not([disabled])', 1200));
    if (btn) btn.click();
    else message.warning('请先添加至少一个发件邮箱后再写信');
  }, [loggedIn, navigate, message]);

  const triggerMailtoCompose = useCallback(
    async (payload: MailtoPayload) => {
      if (!loggedIn) {
        deferredMailto.current = payload;
        message.info('请先登录 DaMail，登录后将自动打开预填邮件草稿');
        return;
      }

      const accounts = await apiGet<UpstreamAccountSummary[]>('/api/v1/accounts');
      const accountId = selectSendingAccountId(accounts ?? [], new URLSearchParams(window.location.search));
      if (!accountId) {
        message.warning('尚未配置发件邮箱，请先在「设置 → 邮箱账户」中添加邮箱');
        navigate('/settings/accounts?add=1');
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
        message.error(`无法创建预填草稿：${created.error ?? '未知错误'}`);
        return;
      }

      const draftId = created.data.id;
      await qc.invalidateQueries({ queryKey: ['drafts'] });
      navigate('/outbox?tab=drafts');
      const subjectEl = await waitForSelector<HTMLElement>(`tr[data-row-key="${draftId}"] .outbox-subject`, 6000);
      if (subjectEl) subjectEl.click();
      else message.info('已创建预填草稿，请在「草稿」列表中打开');
    },
    [loggedIn, navigate, qc, message],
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
            navigate('/outbox?tab=pending');
            break;
          case 'openThread':
            navigate(`/mail?view=all&thread=${encodeURIComponent(action.threadId)}`);
            break;
          case 'openUnread':
            navigate('/mail?view=unread');
            break;
          case 'openDesktopSettings':
            if (loggedIn) {
              navigate(
                action.tab === 'about' ? '/settings/desktop?section=about' : '/settings/desktop',
              );
            }
            break;
          case 'switchServer':
            onSwitchServer();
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
  }, [loggedIn, navigate, onSwitchServer, qc, syncNow, triggerMailtoCompose, triggerPlainCompose]);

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

  // Listen to Rust pending actions
  useEffect(() => {
    if (!hasTauri()) return;
    void drainActions();
    let unlisten: (() => void) | null = null;
    void listenDesktop('desktop:pending-action', () => {
      void drainActions();
      void onRefreshDesktopState();
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [drainActions, onRefreshDesktopState]);

  // Subscribe to same-origin SSE + gentle fallback poll when logged in
  useEffect(() => {
    if (!hasTauri() || !loggedIn || !serverKey) {
      setServerOffline(false);
      return;
    }

    let timer: number | null = null;
    const schedule = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void syncNow();
      }, 650);
    };

    void syncNow();

    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/v1/events');
      es.addEventListener('messages.new', schedule);
      es.addEventListener('messages.updated', schedule);
      es.addEventListener('drafts.updated', schedule);
      es.addEventListener('account.status', schedule);
    } catch {
      es = null;
    }

    const poll = window.setInterval(() => {
      void syncNow();
      void drainActions();
    }, 45_000);

    const onFocus = () => {
      schedule();
      void drainActions();
    };
    const onOffline = () => setServerOffline(true);
    const onOnline = () => schedule();

    window.addEventListener('focus', onFocus);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    return () => {
      if (timer) window.clearTimeout(timer);
      window.clearInterval(poll);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      es?.close();
    };
  }, [loggedIn, serverKey, syncNow, drainActions]);

  return { serverOffline, retrySync: syncNow };
}
