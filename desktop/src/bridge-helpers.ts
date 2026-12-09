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
  unread: boolean;
  accountIds?: number[];
  copyThreadIds?: string[];
  risk?: 'suspicious' | 'dangerous';
  insight: {
    category: string;
    priority: string;
    needsReply: boolean;
    hasCode: boolean;
  } | null;
  waiting?: UpstreamWaitingInfo;
}

export interface UpstreamDraftSummary {
  id: number;
  accountId?: number;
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

/** Strictly detect whether a URL belongs to the built-in local launcher UI rather than a remote server. */
export function isLocalLauncherLocation(loc: { protocol: string; hostname: string; port?: string }): boolean {
  const host = loc.hostname.toLowerCase();
  const port = loc.port ?? '';
  if (loc.protocol === 'tauri:') return host === 'localhost' && port === '';
  if (host === 'tauri.localhost') return port === '';
  if ((host === 'localhost' || host === '127.0.0.1') && port === '1420') return true;
  return false;
}

/** Preserve React Router v8 `history.state` shape and increment `idx` safely on SPA pushState. */
export function nextHistoryState(currentState: unknown): Record<string, unknown> {
  const base =
    currentState && typeof currentState === 'object' && !Array.isArray(currentState)
      ? { ...(currentState as Record<string, unknown>) }
      : {};
  const prevIdx = typeof base.idx === 'number' && Number.isFinite(base.idx) ? base.idx : -1;
  return {
    usr: null,
    ...base,
    idx: prevIdx + 1,
  };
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
  const enabled = accounts.find((a) => a.enabled);
  return (enabled ?? accounts[0]).id;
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

/** Build a normalized MailSnapshot for Rust notification/tray processing. */
export function buildMailSnapshot(input: {
  serverKey: string;
  accounts: UpstreamAccountSummary[];
  stats?: UpstreamStats | null;
  unreadThreads: UpstreamThreadSummary[];
  pendingDrafts: UpstreamDraftSummary[];
  failedDrafts?: UpstreamDraftSummary[];
  waitingThreads?: UpstreamThreadSummary[];
  aiCodesByMessageId: Map<number, string[]>;
}): MailSnapshot {
  const unreadTotal = computeTotalUnread(input.accounts, input.stats);
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));

  const unreadItems: MailNotificationItem[] = input.unreadThreads
    .filter((t) => t.unread)
    .slice(0, 20)
    .map((t) => {
      const risk = t.risk ?? null;
      const accountIds = Array.isArray(t.accountIds) ? t.accountIds : [];
      const primaryAccount = accountIds.length > 0 ? accountById.get(accountIds[0]) : undefined;
      return {
        messageId: t.latestMessageId,
        threadId: t.threadId,
        copyThreadIds: Array.isArray(t.copyThreadIds) ? t.copyThreadIds : [],
        accountIds,
        accountName: primaryAccount?.name ?? null,
        accountEmail: primaryAccount?.email ?? null,
        from: (t.from?.name || t.from?.address || '(未知发件人)').trim(),
        subject: t.subject || '(无主题)',
        snippet: t.snippet || '',
        category: t.insight?.category ?? null,
        priority: t.insight?.priority ?? null,
        needsReply: Boolean(t.insight?.needsReply),
        risk,
        // Mirror upstream guardInsight: never pass OTP codes for dangerous phishing mail
        aiCodes: risk === 'dangerous' ? [] : (input.aiCodesByMessageId.get(t.latestMessageId) ?? []),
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
      accountEmail: d.accountEmail ?? (d.accountId ? accountById.get(d.accountId)?.email ?? null : null),
      subject: d.subject || '(无主题)',
      toSummary: formatToSummary(d.to),
      source: d.source || 'api',
      note: d.note ?? null,
    }));

  const failedDrafts: FailedDraftItem[] = (input.failedDrafts ?? [])
    .filter((d) => d.status === 'failed')
    .map((d) => ({
      id: d.id,
      accountId: d.accountId ?? null,
      accountEmail: d.accountEmail ?? (d.accountId ? accountById.get(d.accountId)?.email ?? null : null),
      subject: d.subject || '(无主题)',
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
        subject: t.subject || '(无主题)',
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
    unreadTotal,
    pendingApprovalTotal: pendingDrafts.length,
    unreadItems,
    pendingDrafts,
    failedDrafts,
    dueFollowups,
    accountStatuses,
  };
}

function isValidCodeToken(token: string): boolean {
  return /^[A-Z0-9]{4,8}$/.test(token) && /\d/.test(token);
}

function hasDisqualifyingNeighbors(text: string, start: number, end: number): boolean {
  const prev = start > 0 ? text[start - 1] : '';
  const next = end < text.length ? text[end] : '';
  const next2 = end + 1 < text.length ? text[end + 1] : '';

  if (prev && /[#\-/.$¥€A-Za-z0-9]/.test(prev)) return true;
  if (next && /[A-Za-z0-9年月日%]/.test(next)) return true;
  if (next && /[\-/.]/.test(next) && /\d/.test(next2)) return true;
  return false;
}

/**
 * Extract high-confidence 4-8 character OTP verification codes in the browser side,
 * matching Rust `extract_high_confidence_otp` rules strictly.
 */
export function extractOtpPreview(text: string): string | null {
  const before =
    /(?:验证码|校验码|动态码|安全码|确认码|登录码|verification\s*code|security\s*code|login\s*code|passcode|one[- ]time\s*(?:password|code)|otp)(?:[ \t]*(?:is|为|是))?[ \t]*[:：]?[ \t]*[\[(【「'"]{0,2}([A-Z0-9]{4,8})/gi;
  for (const m of text.matchAll(before)) {
    const token = m[1];
    const start = (m.index ?? 0) + m[0].length - token.length;
    const end = start + token.length;
    if (isValidCodeToken(token) && !hasDisqualifyingNeighbors(text, start, end)) {
      return token;
    }
  }

  const after =
    /(\d{4,8})[ \t]*(?:is[ \t]+(?:your[ \t]+)?(?:verification|security|login|one[- ]time)[ \t]*code|是(?:您|你)的(?:验证码|安全码|校验码|动态码))/gi;
  for (const m of text.matchAll(after)) {
    const token = m[1];
    const start = m.index ?? 0;
    const end = start + token.length;
    if (isValidCodeToken(token) && !hasDisqualifyingNeighbors(text, start, end)) {
      return token;
    }
  }

  return null;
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
export function validateServerUrlInput(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '请输入服务器地址' };
  if (/[\s\x00-\x1f]/.test(trimmed)) return { ok: false, error: '服务器地址不能包含空格或控制字符' };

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
      return { ok: false, error: '仅支持 http:// 或 https:// 协议' };
    }
    if (!parsed.hostname) {
      return { ok: false, error: '请输入有效的主机名或 IP' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: '不支持在地址中内嵌账号密码' };
    }
    parsed.hash = '';
    parsed.search = '';
    return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
  } catch {
    return { ok: false, error: '服务器地址格式不正确' };
  }
}
