import type { MailNotificationItem, MailSnapshot, PendingDraftItem } from './types.ts';

/** Real upstream DaMail API response types verified against server/src/ & web/src/api.ts */
export interface UpstreamAccountSummary {
  id: number;
  name: string;
  email: string;
  enabled: boolean;
  inboxUnread: number;
  messageCount: number;
}

export interface UpstreamStats {
  inboxUnreadTotal?: number;
  unreadTotal?: number;
}

export interface UpstreamThreadSummary {
  threadId: string;
  latestMessageId: number;
  subject: string;
  snippet: string;
  from: { name: string | null; address: string | null };
  unread: boolean;
  insight: {
    category: string;
    priority: string;
    needsReply: boolean;
    hasCode: boolean;
  } | null;
}

export interface UpstreamDraftSummary {
  id: number;
  subject: string;
  status: string;
  source: string;
  note: string | null;
  to: Array<{ name?: string; address?: string }>;
  cc?: Array<{ name?: string; address?: string }>;
}

/** Detect whether a URL belongs to the built-in local launcher UI rather than a remote DaMail server. */
export function isLocalLauncherLocation(loc: { protocol: string; hostname: string; port?: string }): boolean {
  if (loc.protocol === 'tauri:') return true;
  const host = loc.hostname.toLowerCase();
  if (host === 'tauri.localhost') return true;
  if ((host === 'localhost' || host === '127.0.0.1') && loc.port === '1420') return true;
  return false;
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
  aiCodesByMessageId: Map<number, string[]>;
}): MailSnapshot {
  const unreadTotal = computeTotalUnread(input.accounts, input.stats);

  const unreadItems: MailNotificationItem[] = input.unreadThreads
    .filter((t) => t.unread)
    .slice(0, 20)
    .map((t) => ({
      messageId: t.latestMessageId,
      threadId: t.threadId,
      from: (t.from?.name || t.from?.address || '(未知发件人)').trim(),
      subject: t.subject || '(无主题)',
      snippet: t.snippet || '',
      category: t.insight?.category ?? null,
      aiCodes: input.aiCodesByMessageId.get(t.latestMessageId) ?? [],
    }));

  const pendingDrafts: PendingDraftItem[] = input.pendingDrafts
    .filter((d) => d.status === 'pending')
    .map((d) => ({
      id: d.id,
      subject: d.subject || '(无主题)',
      toSummary: (d.to ?? [])
        .map((r) => r.name || r.address || '')
        .filter(Boolean)
        .slice(0, 3)
        .join(', '),
      source: d.source || 'api',
      note: d.note ?? null,
    }));

  return {
    serverKey: input.serverKey,
    unreadTotal,
    pendingApprovalTotal: pendingDrafts.length,
    unreadItems,
    pendingDrafts,
  };
}

/** Extract high-confidence 4-8 character OTP verification codes in the browser side as well. */
export function extractOtpPreview(text: string): string | null {
  const before =
    /(?:验证码|校验码|动态码|安全码|确认码|登录码|verification\s*code|security\s*code|login\s*code|passcode|one[- ]time\s*(?:password|code)|otp)[^\nA-Za-z0-9]{0,24}(?:is|为|是|:|：)?\s*([A-Z0-9]{4,8})\b/i;
  const m1 = before.exec(text);
  if (m1 && /\d/.test(m1[1]) && !/[a-z]/.test(m1[1])) return m1[1];

  const after =
    /\b(\d{4,8})\s*(?:is\s+(?:your\s+)?(?:verification|security|login|one[- ]time)\s*code|是(?:您|你)的(?:验证码|安全码|校验码|动态码))/i;
  const m2 = after.exec(text);
  if (m2) return m2[1];

  return null;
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
