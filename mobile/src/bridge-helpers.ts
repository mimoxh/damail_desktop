import type {
  AccountStatusItem,
  FailedDraftItem,
  FollowupDueItem,
  MailNotificationItem,
  MailSnapshot,
  PendingDraftItem,
} from './types';

export interface UpstreamAccountSummary {
  id: number;
  name: string;
  email: string;
  enabled: boolean;
  status: string;
  lastError?: string | null;
}

export interface UpstreamStats {
  unreadTotal: number;
  inboxUnreadTotal?: number;
  importantUnread?: number;
  followUpsDue?: number;
  draftsTotal?: number;
}

export interface UpstreamThreadSummary {
  id: string;
  latestMessageId: number;
  lastDate?: string | null;
  subject: string | null;
  snippet: string | null;
  from: { name?: string | null; address?: string | null }[];
  unreadCount: number;
  accountIds?: number[];
  copyIds?: string[];
  risk?: 'suspicious' | 'dangerous' | null;
  followUp?: {
    id: number;
    status: 'waiting' | 'due' | 'replied' | 'dismissed';
    dueAt?: string | null;
    to?: { name?: string | null; address?: string | null }[];
  } | null;
  insight?: {
    category?: string | null;
    priority?: 'high' | 'normal' | 'low' | null;
    needsReply?: boolean;
    replyDismissed?: boolean;
    hasCode?: boolean;
  } | null;
}

export interface UpstreamDraftSummary {
  id: number;
  accountId?: number | null;
  fromAddress?: string | null;
  accountEmail?: string | null;
  subject: string;
  to: { name?: string | null; address?: string | null }[];
  source: string;
  status: string;
  note?: string | null;
  error?: string | null;
  updatedAt?: string | null;
}

export interface SnapshotResponseProbe {
  ok: boolean;
  status: number;
  networkError?: boolean;
}

export type SnapshotFetchVerdict = 'ok' | 'unauthorized' | 'network_error' | 'skip';

export function evaluateSnapshotFetchResponses(
  responses: SnapshotResponseProbe[],
): SnapshotFetchVerdict {
  if (responses.some((r) => r.status === 401)) return 'unauthorized';
  if (responses.some((r) => r.networkError || r.status === 0 || r.status >= 500)) {
    return 'network_error';
  }
  if (responses.every((r) => r.ok)) return 'ok';
  return 'skip';
}

function formatAddressList(list?: { name?: string | null; address?: string | null }[]): string {
  if (!list || !list.length) return '';
  return list
    .map((x) => (x.name && x.name.trim()) || (x.address && x.address.trim()) || '')
    .filter(Boolean)
    .slice(0, 3)
    .join(', ');
}

function parseTimestampMs(raw?: string | null): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function selectSendingAccountId(
  accounts: UpstreamAccountSummary[],
  searchParams: URLSearchParams,
): number | null {
  const fromQuery = Number(searchParams.get('account'));
  if (Number.isFinite(fromQuery) && fromQuery > 0) {
    const matched = accounts.find((a) => a.id === fromQuery && a.enabled);
    if (matched) return matched.id;
  }
  if (!accounts.length) return null;
  // The list follows the user's custom order; the default sender stays the earliest added mailbox, as in the web app
  const enabled = accounts.filter((a) => a.enabled);
  return Math.min(...(enabled.length ? enabled : accounts).map((a) => a.id));
}

export function buildMailSnapshot(input: {
  serverKey: string;
  locale?: string | null;
  accounts: UpstreamAccountSummary[];
  stats: UpstreamStats;
  unreadThreads: UpstreamThreadSummary[];
  pendingDrafts: UpstreamDraftSummary[];
  failedDrafts?: UpstreamDraftSummary[];
  waitingThreads?: UpstreamThreadSummary[];
  aiCodesByMessageId: Map<number, string[]>;
}): MailSnapshot {
  const accountById = new Map<number, UpstreamAccountSummary>();
  for (const acc of input.accounts) accountById.set(acc.id, acc);

  const unreadItems: MailNotificationItem[] = input.unreadThreads
    .filter((t) => t.unreadCount > 0)
    .map((t) => {
      const accountIds = t.accountIds ?? [];
      const primaryAcc = accountIds.length === 1 ? accountById.get(accountIds[0]!) : undefined;
      const isDangerous = t.risk === 'dangerous';
      const sender =
        formatAddressList(t.from) || (input.locale === 'en' ? 'Unknown Sender' : '未知发件人');
      return {
        messageId: t.latestMessageId,
        threadId: t.id,
        copyThreadIds: (t.copyIds ?? []).filter((cid) => cid && cid !== t.id),
        accountIds,
        accountName: primaryAcc?.name ?? null,
        accountEmail: primaryAcc?.email ?? null,
        from: sender,
        subject: t.subject?.trim() || '',
        snippet: t.snippet?.trim() || '',
        category: t.insight?.category ?? null,
        priority: isDangerous ? null : (t.insight?.priority ?? null),
        needsReply: isDangerous ? false : Boolean(t.insight?.needsReply && !t.insight?.replyDismissed),
        risk: t.risk ?? null,
        aiCodes: isDangerous ? [] : (input.aiCodesByMessageId.get(t.latestMessageId) ?? []),
        receivedAtMs: parseTimestampMs(t.lastDate),
      };
    });

  const pendingDrafts: PendingDraftItem[] = input.pendingDrafts.map((d) => {
    const acc = d.accountId ? accountById.get(d.accountId) : undefined;
    return {
      id: d.id,
      accountId: d.accountId ?? null,
      accountEmail: d.fromAddress || d.accountEmail || acc?.email || null,
      subject: d.subject?.trim() || '',
      toSummary: formatAddressList(d.to),
      source: d.source || 'mcp',
      note: d.note ?? null,
    };
  });

  const failedDrafts: FailedDraftItem[] = (input.failedDrafts ?? [])
    .filter((d) => d.status === 'failed')
    .map((d) => {
      const acc = d.accountId ? accountById.get(d.accountId) : undefined;
      return {
        id: d.id,
        accountId: d.accountId ?? null,
        accountEmail: d.fromAddress || d.accountEmail || acc?.email || null,
        subject: d.subject?.trim() || '',
        toSummary: formatAddressList(d.to),
        error: d.error ?? null,
        updatedAt: d.updatedAt ?? null,
      };
    });

  const dueFollowups: FollowupDueItem[] = (input.waitingThreads ?? [])
    .filter((t) => t.followUp?.status === 'due')
    .map((t) => {
      const accountIds = t.accountIds ?? [];
      const primaryAcc = accountIds.length === 1 ? accountById.get(accountIds[0]!) : undefined;
      return {
        followupId: t.followUp!.id,
        threadId: t.id,
        accountIds,
        accountName: primaryAcc?.name ?? null,
        accountEmail: primaryAcc?.email ?? null,
        subject: t.subject?.trim() || '',
        toSummary: formatAddressList(t.followUp!.to),
        dueAt: t.followUp!.dueAt ?? null,
      };
    });

  const accountStatuses: AccountStatusItem[] = input.accounts.map((acc) => ({
    id: acc.id,
    name: acc.name,
    email: acc.email,
    status: acc.enabled ? acc.status : 'disabled',
    lastError: acc.lastError ?? null,
  }));

  return {
    serverKey: input.serverKey,
    locale: input.locale ?? null,
    unreadTotal: input.stats.unreadTotal ?? 0,
    pendingApprovalTotal: pendingDrafts.length,
    unreadItems,
    pendingDrafts,
    failedDrafts,
    dueFollowups,
    accountStatuses,
  };
}
