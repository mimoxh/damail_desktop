import { App } from 'antd';
import { openLiveSession } from '../lib/liveSession';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useRef } from 'react';
import { useNavigate } from 'react-router';
import { t } from '../i18n';
import { desktopPermission, notifyInbox, trackForeground } from '../lib/desktopNotifications';
import { useDesktopNotifications } from '../lib/theme';
import { api, type AccountSummary, type Category, type DraftSummary, type Folder, type Label, type PromptItem, type ProxyItem } from '../api';
import { setCategoryCatalog } from '../components/Insight';

export function useAccounts() {
  return useQuery({ queryKey: ['accounts'], queryFn: () => api<AccountSummary[]>('/api/v1/accounts') });
}

export function useFolders() {
  return useQuery({ queryKey: ['folders'], queryFn: () => api<Folder[]>('/api/v1/folders') });
}

export type Stats = {
  receivedToday: number;
  importantUnread: number;
  inboxUnreadTotal: number;
  followUpsDue: number;
  unreadTotal: number;
  starredTotal: number;
  sentTotal: number;
  junkTotal: number;
  archiveTotal: number;
  riskyTotal: number;
  riskyUnread: number;
  allTotal: number;
  waitingTotal: number;
  draftsTotal: number;
  // AI 分类 → 总数 / 未读，没有邮件的分类不在里面
  categories: Record<string, { total: number; unread: number }>;
  // 标签 id → 总数 / 未读
  labels: Record<string, { total: number; unread: number }>;
};

export function useStats() {
  return useQuery({ queryKey: ['stats'], queryFn: () => api<Stats>('/api/v1/stats') });
}

/** 标签列表（侧栏、邮件详情加标签、规则条件共用） */
export function useLabels() {
  return useQuery({ queryKey: ['labels'], queryFn: () => api<Label[]>('/api/v1/labels') });
}

/** 系统内置的分类（只读）；拿到后分类名称改用服务端的（含所有语言） */
export function useCategories() {
  return useQuery({
    queryKey: ['categories'],
    queryFn: async () => {
      const list = await api<Category[]>('/api/v1/categories');
      setCategoryCatalog(list);
      return list;
    },
    staleTime: Infinity,
  });
}

/** 系统内置的提示词（只读） */
export function usePrompts() {
  return useQuery({ queryKey: ['prompts'], queryFn: () => api<PromptItem[]>('/api/admin/prompts'), staleTime: Infinity });
}

export function useProxies() {
  return useQuery({ queryKey: ['proxies'], queryFn: () => api<ProxyItem[]>('/api/admin/proxies') });
}

/** 邮箱、OAuth 应用选代理用的下拉选项 */
export function useProxyOptions() {
  const proxies = useProxies();
  return (proxies.data ?? []).map((p) => ({ value: p.id, label: `${p.name}（${p.protocol}://${p.host}:${p.port}）` }));
}

export function usePendingDrafts() {
  return useQuery({ queryKey: ['drafts', 'pending'], queryFn: () => api<DraftSummary[]>('/api/v1/drafts?status=pending') });
}

/** 按状态列出草稿（逗号分隔多个状态）；草稿页和侧栏的数量共用这份缓存 */
export function useDraftList(status: string) {
  return useQuery({ queryKey: ['drafts', 'list', status], queryFn: () => api<DraftSummary[]>(`/api/v1/drafts?status=${status}`) });
}

/** 订阅服务端 SSE：有新邮件或状态变化时刷新相关查询 */
export function useLiveEvents(userId: number) {
  const qc = useQueryClient();
  const { notification } = App.useApp();
  const onBudget = useEffectEvent((raw: string) => {
    const { period, percent, reached } = JSON.parse(raw) as { period: 'daily' | 'monthly'; percent: number; reached: boolean };
    const labels = t.aiUsage.budget;
    notification.warning({
      key: `ai-budget-${period}`,
      title: labels.notification(labels[period], percent),
      description: reached ? labels.paused : labels.details,
      onClick: () => navigate('/ai/stats'),
      style: { cursor: 'pointer' },
    });
    void qc.invalidateQueries({ queryKey: ['ai-budget'] });
    void qc.invalidateQueries({ queryKey: ['ai-stats'] });
  });
  const desktop = useDesktopNotifications(userId) && desktopPermission() === 'granted';
  const previousDesktop = useRef(desktop);
  const navigate = useNavigate();
  const onInbox = useEffectEvent((signal: AbortSignal, data: string) => {
    if (desktop) void notifyInbox(userId, signal, data, t, navigate);
  });
  useEffect(() => {
    // 切换开关会替换连接。新连接就绪后补刷旧连接尚未刷新的查询和断开期间的变化。
    const switched = previousDesktop.current !== desktop;
    previousDesktop.current = desktop;
    const release = desktop ? trackForeground(userId) : undefined;
    let timer: number | undefined;
    const pending = new Set<string>();
    const schedule = (...keys: string[]) => {
      keys.forEach((k) => pending.add(k));
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        for (const k of pending) void qc.invalidateQueries({ queryKey: [k] });
        pending.clear();
      }, 600);
    };

    const stop = openLiveSession(userId, desktop, (es, signal, reconnect) => {
      if (switched || reconnect) es.addEventListener('ready', () => schedule('threads', 'thread', 'accounts', 'folders', 'stats', 'drafts', 'draft'));
      es.addEventListener('messages.new', (e) => {
        schedule('threads', 'thread', 'accounts', 'folders', 'stats');
        onInbox(signal, (e as MessageEvent).data);
      });
      es.addEventListener('ai.budget', (e) => onBudget((e as MessageEvent).data));
      es.addEventListener('messages.updated', () => schedule('threads', 'thread', 'accounts', 'folders', 'stats'));
      es.addEventListener('account.status', () => schedule('accounts', 'folders'));
      es.addEventListener('followups.updated', () => schedule('threads', 'thread', 'stats'));
      es.addEventListener('drafts.updated', (e) => {
        schedule('drafts', 'draft', 'stats');
        // 写信组件据此提示「已发送 / 发送失败」
        window.dispatchEvent(new CustomEvent('damail:draft', { detail: JSON.parse((e as MessageEvent).data) }));
      });
    }, () => {
      window.clearTimeout(timer);
      release?.();
      qc.clear();
      window.location.reload();
    });
    return () => {
      stop();
      release?.();
      window.clearTimeout(timer);
    };
  }, [qc, desktop, userId]);
}
