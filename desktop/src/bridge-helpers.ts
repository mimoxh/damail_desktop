import type {
  AccountStatusItem,
  FailedDraftItem,
  FollowupDueItem,
  MailNotificationItem,
  MailSnapshot,
  PendingDraftItem,
} from './types.ts';

/** Real upstream DaMail API response types verified against server/src/ & web/src/api.ts */
export interface UpstreamAccountSummary {
  id: number;
  name: string;
  email: string;
  color?: string | null;
  enabled: boolean;
  status?: 'connecting' | 'syncing' | 'idle' | 'error' | 'disabled' | string;
  lastError?: string | null;
  inboxUnread: number;
  messageCount: number;
}

export interface UpstreamStats {
  inboxUnreadTotal?: number;
  unreadTotal?: number;
  importantUnread?: number;
  followUpsDue?: number;
}

export interface UpstreamFollowUpBrief {
  id: number;
  status: 'open' | 'due' | 'replied' | 'done' | string;
  dueAt: string | null;
}

export interface UpstreamWaitingInfo {
  messageId: number;
  to: { name: string | null; address: string | null };
  sentAt: string;
  baselineHours: number | null;
  followUp: UpstreamFollowUpBrief | null;
}

export interface UpstreamThreadSummary {
  threadId: string;
  latestMessageId: number;
  subject: string;
  snippet: string;
  from: { name: string | null; address: string | null };
  lastDate?: string;
  unread: boolean;
  accountIds?: number[];
  copyThreadIds?: string[];
  risk?: 'suspicious' | 'dangerous';
  insight: {
    category: string;
    priority: string;
    needsReply: boolean;
    replyDismissed?: boolean;
    hasCode: boolean;
  } | null;
  waiting?: UpstreamWaitingInfo;
}

export interface UpstreamDraftSummary {
  id: number;
  accountId?: number;
  fromAddress?: string | null;
  accountEmail?: string;
  subject: string;
  status: string;
  source: string;
  note: string | null;
  error?: string | null;
  updatedAt?: string;
  to: Array<{ name?: string; address?: string }>;
  cc?: Array<{ name?: string; address?: string }>;
}

/** Pick the best sending account ID when creating a `mailto:` draft. */
export function selectSendingAccountId(
  accounts: UpstreamAccountSummary[],
  searchParams?: URLSearchParams,
): number | null {
  if (!accounts.length) return null;
  const paramId = Number(searchParams?.get('account'));
  if (Number.isInteger(paramId) && paramId > 0) {
    const matched = accounts.find((a) => a.id === paramId && a.enabled);
    if (matched) return matched.id;
  }
  // The list follows the user's custom order; the default sender stays the earliest added mailbox, as in the web app
  const enabled = accounts.filter((a) => a.enabled);
  return Math.min(...(enabled.length ? enabled : accounts).map((a) => a.id));
}

/** Compute total unread count consistently with DaMail's AppLayout (`inboxUnread` sum with stats fallback). */
export function computeTotalUnread(
  accounts: UpstreamAccountSummary[],
  stats?: UpstreamStats | null,
): number {
  if (typeof stats?.inboxUnreadTotal === 'number' && Number.isFinite(stats.inboxUnreadTotal)) {
    return Math.max(0, stats.inboxUnreadTotal);
  }
  return accounts.reduce((sum, acc) => sum + (Number.isFinite(acc.inboxUnread) ? Math.max(0, acc.inboxUnread) : 0), 0);
}

export interface SnapshotFetchProbe {
  ok: boolean;
  status: number;
  data: unknown | null;
  networkError: boolean;
}

/**
 * Evaluate core snapshot fetch responses before constructing or submitting a `MailSnapshot`.
 * Never construct fake empty-array snapshots when any core API fails, because doing so would
 * flash taskbar badges to zero or wipe per-account error deduplication state in Rust.
 */
export function evaluateSnapshotFetchResponses(
  core: readonly SnapshotFetchProbe[],
  extra: readonly SnapshotFetchProbe[] = [],
): 'ok' | 'unauthorized' | 'network_error' | 'skip' {
  for (const res of [...core, ...extra]) {
    if (res.status === 401) return 'unauthorized';
  }
  let sawFailure = false;
  let sawTransportOrServerFailure = false;
  for (const res of core) {
    if (!res.ok || res.data === null) {
      sawFailure = true;
      if (res.networkError || res.status >= 500) {
        sawTransportOrServerFailure = true;
      }
    }
  }
  if (!sawFailure) return 'ok';
  return sawTransportOrServerFailure ? 'network_error' : 'skip';
}

/** Build a normalized MailSnapshot for Rust notification/tray processing. */
export function buildMailSnapshot(input: {
  serverKey: string;
  locale?: string;
  accounts: UpstreamAccountSummary[];
  stats?: UpstreamStats | null;
  unreadThreads: UpstreamThreadSummary[];
  pendingDrafts: UpstreamDraftSummary[];
  failedDrafts?: UpstreamDraftSummary[];
  waitingThreads?: UpstreamThreadSummary[];
  aiCodesByMessageId: Map<number, string[]>;
}): MailSnapshot {
  const zh = !input.locale || input.locale.toLowerCase().startsWith('zh');
  const unknownSender = zh ? '(未知发件人)' : '(Unknown sender)';
  const noSubject = zh ? '(无主题)' : '(No subject)';
  const unreadTotal = computeTotalUnread(input.accounts, input.stats);
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));

  const unreadItems: MailNotificationItem[] = input.unreadThreads
    .filter((t) => t.unread)
    .slice(0, 20)
    .map((t) => {
      const risk = t.risk ?? null;
      const accountIds = Array.isArray(t.accountIds) ? t.accountIds : [];
      const primaryAccount = accountIds.length > 0 ? accountById.get(accountIds[0]) : undefined;
      const parsedMs = t.lastDate ? Date.parse(t.lastDate) : Number.NaN;
      const receivedAtMs = Number.isFinite(parsedMs) ? Math.trunc(parsedMs) : null;
      return {
        messageId: t.latestMessageId,
        threadId: t.threadId,
        copyThreadIds: Array.isArray(t.copyThreadIds) ? t.copyThreadIds : [],
        accountIds,
        accountName: primaryAccount?.name ?? null,
        accountEmail: primaryAccount?.email ?? null,
        from: (t.from?.name || t.from?.address || unknownSender).trim(),
        subject: t.subject || noSubject,
        snippet: t.snippet || '',
        category: t.insight?.category ?? null,
        priority: t.insight?.priority ?? null,
        needsReply: Boolean(t.insight?.needsReply && !t.insight?.replyDismissed),
        risk,
        // Mirror upstream guardInsight: never pass OTP codes for dangerous phishing mail
        aiCodes: risk === 'dangerous' ? [] : (input.aiCodesByMessageId.get(t.latestMessageId) ?? []),
        receivedAtMs,
      };
    });

  const formatToSummary = (to?: Array<{ name?: string; address?: string }>) =>
    (to ?? [])
      .map((r) => r.name || r.address || '')
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');

  const pendingDrafts: PendingDraftItem[] = input.pendingDrafts
    .filter((d) => d.status === 'pending')
    .map((d) => ({
      id: d.id,
      accountId: d.accountId ?? null,
      accountEmail:
        d.fromAddress || d.accountEmail || (d.accountId ? accountById.get(d.accountId)?.email ?? null : null),
      subject: d.subject || noSubject,
      toSummary: formatToSummary(d.to),
      source: d.source || 'api',
      note: d.note ?? null,
    }));

  const failedDrafts: FailedDraftItem[] = (input.failedDrafts ?? [])
    .filter((d) => d.status === 'failed')
    .map((d) => ({
      id: d.id,
      accountId: d.accountId ?? null,
      accountEmail:
        d.fromAddress || d.accountEmail || (d.accountId ? accountById.get(d.accountId)?.email ?? null : null),
      subject: d.subject || noSubject,
      toSummary: formatToSummary(d.to),
      error: d.error ?? null,
      updatedAt: d.updatedAt ?? null,
    }));

  const dueFollowups: FollowupDueItem[] = (input.waitingThreads ?? [])
    .filter((t) => t.waiting?.followUp?.status === 'due')
    .map((t) => {
      const fu = t.waiting!.followUp!;
      const accountIds = Array.isArray(t.accountIds) ? t.accountIds : [];
      const primaryAccount = accountIds.length > 0 ? accountById.get(accountIds[0]) : undefined;
      const to = t.waiting?.to;
      return {
        followupId: fu.id,
        threadId: t.threadId,
        accountIds,
        accountName: primaryAccount?.name ?? null,
        accountEmail: primaryAccount?.email ?? null,
        subject: t.subject || noSubject,
        toSummary: (to?.name || to?.address || '').trim(),
        dueAt: fu.dueAt ?? null,
      };
    });

  const accountStatuses: AccountStatusItem[] = input.accounts.map((a) => ({
    id: a.id,
    name: a.name,
    email: a.email,
    status: a.status ?? (a.enabled ? 'idle' : 'disabled'),
    lastError: a.lastError ?? null,
  }));

  return {
    serverKey: input.serverKey,
    locale: input.locale ?? null,
    unreadTotal,
    pendingApprovalTotal: pendingDrafts.length,
    unreadItems,
    pendingDrafts,
    failedDrafts,
    dueFollowups,
    accountStatuses,
  };
}

/** Unified placeholder for server URL inputs across Login and Server Connection pages. */
export const SERVER_URL_PLACEHOLDER = 'https://mail.example.com';

/** Check whether a hostname refers to the local loopback interface. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host.endsWith('.localhost');
}

/** Return true when a server URL uses unencrypted `http://` to a non-loopback remote host. */
export function isInsecureRemoteHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/** Validate a server URL client-side before sending to Rust probe. */
export function validateServerUrlInput(
  raw: string,
  zh = true,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: zh ? '请输入服务器地址' : 'Please enter a server URL' };
  if (/[\s\x00-\x1f]/.test(trimmed)) {
    return {
      ok: false,
      error: zh
        ? '服务器地址不能包含空格或控制字符'
        : 'Server URL cannot contain spaces or control characters',
    };
  }

  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  const looksLikeHostPort = /^[^/:]+:\d+(\/.*)?$/.test(trimmed);
  const candidate = trimmed.includes('://')
    ? trimmed
    : hasExplicitScheme && !looksLikeHostPort
      ? trimmed
      : `http://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        error: zh ? '仅支持 http:// 或 https:// 协议' : 'Only http:// and https:// URLs are supported',
      };
    }
    if (!parsed.hostname) {
      return {
        ok: false,
        error: zh ? '请输入有效的主机名或 IP' : 'Please enter a valid host name or IP address',
      };
    }
    if (parsed.username || parsed.password) {
      return {
        ok: false,
        error: zh ? '不支持在地址中内嵌账号密码' : 'Embedded credentials in URLs are not supported',
      };
    }
    parsed.hash = '';
    parsed.search = '';
    return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
  } catch {
    return {
      ok: false,
      error: zh ? '服务器地址格式不正确' : 'Invalid server URL format',
    };
  }
}
