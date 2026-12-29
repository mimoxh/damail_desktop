/**
 * HarmonyOS override for `mobile/src/bridge-helpers.ts` (zero edits to `mobile/`).
 *
 * The mobile snapshot builder expects a legacy thread summary shape (`id`, `unreadCount`,
 * `from: []`, `followUp`) while DaMail's v0.7 server (and `desktop/src/bridge-helpers.ts`)
 * returns `threadId`, `unread: boolean`, `from: { name, address }`, `waiting.followUp`.
 * Without this adapter the mobile notification snapshot contains zero `unreadItems` and
 * new-mail notifications / OTP extraction never fire. We accept both shapes and emit the
 * mobile `MailSnapshot` contract (`mobile/src/types.ts`) consumed by the Rust tracker.
 */
import type {
  AccountStatusItem,
  FailedDraftItem,
  FollowupDueItem,
  MailNotificationItem,
  MailSnapshot,
  PendingDraftItem,
} from '@mobile/types';

export interface UpstreamAccountSummary {
  id: number;
  name: string;
  email: string;
  enabled: boolean;
  status: string;
  lastError?: string | null;
}

export interface UpstreamStats {
  unreadTotal?: number;
  inboxUnreadTotal?: number;
  importantUnread?: number;
  followUpsDue?: number;
  draftsTotal?: number;
}

type MailAddress = { name?: string | null; address?: string | null };

export interface UpstreamThreadSummary {
  // v0.7 server / desktop shape
  threadId?: string;
  unread?: boolean;
  copyThreadIds?: string[];
  waiting?: {
    messageId?: number;
    to?: MailAddress;
    sentAt?: string;
    baselineHours?: number | null;
    followUp?: { id: number; status: string; dueAt?: string | null } | null;
  } | null;
  // legacy mobile shape (still accepted)
  id?: string;
  unreadCount?: number;
  copyIds?: string[];
  followUp?: {
    id: number;
    status: string;
    dueAt?: string | null;
    to?: MailAddress[];
  } | null;

  latestMessageId: number;
  lastDate?: string | null;
  subject: string | null;
  snippet: string | null;
  from: MailAddress | MailAddress[] | null;
  accountIds?: number[];
  risk?: 'suspicious' | 'dangerous' | null;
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
  to: MailAddress[];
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

function formatAddressList(list?: MailAddress[] | MailAddress | null): string {
  if (!list) return '';
  const arr: MailAddress[] = Array.isArray(list) ? list : [list];
  return arr
    .map((x) => (x && ((x.name && x.name.trim()) || (x.address && x.address.trim()))) || '')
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
  const enabled = accounts.filter((a) => a.enabled);
  return Math.min(...(enabled.length ? enabled : accounts).map((a) => a.id));
}

function threadKey(t: UpstreamThreadSummary): string | undefined {
  return t.threadId ?? t.id;
}

function isThreadUnread(t: UpstreamThreadSummary): boolean {
  if (typeof t.unreadCount === 'number') return t.unreadCount > 0;
  return Boolean(t.unread);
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
    .filter((t) => isThreadUnread(t))
    .map((t) => {
      const accountIds = t.accountIds ?? [];
      const primaryAcc = accountIds.length === 1 ? accountById.get(accountIds[0]!) : undefined;
      const isDangerous = t.risk === 'dangerous';
      const sender =
        formatAddressList(t.from) || (input.locale === 'en' ? 'Unknown Sender' : '未知发件人');
      return {
        messageId: t.latestMessageId,
        threadId: threadKey(t) ?? '',
        copyThreadIds: (t.copyThreadIds ?? t.copyIds ?? []).filter((cid) => cid && cid !== threadKey(t)),
        accountIds,
        accountName: primaryAcc?.name ?? null,
        accountEmail: primaryAcc?.email ?? null,
        from: sender,
        subject: (t.subject ?? '').trim(),
        snippet: (t.snippet ?? '').trim(),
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
      subject: (d.subject ?? '').trim(),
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
        subject: (d.subject ?? '').trim(),
        toSummary: formatAddressList(d.to),
        error: d.error ?? null,
        updatedAt: d.updatedAt ?? null,
      };
    });

  const dueFollowups: FollowupDueItem[] = [];
  for (const t of input.waitingThreads ?? []) {
    const followUp = t.waiting?.followUp ?? t.followUp;
    if (!followUp || followUp.status !== 'due') continue;
    const accountIds = t.accountIds ?? [];
    const primaryAcc = accountIds.length === 1 ? accountById.get(accountIds[0]!) : undefined;
    const toSummary = t.waiting?.to
      ? formatAddressList(t.waiting.to)
      : formatAddressList(t.followUp?.to);
    dueFollowups.push({
      followupId: followUp.id,
      threadId: threadKey(t) ?? '',
      accountIds,
      accountName: primaryAcc?.name ?? null,
      accountEmail: primaryAcc?.email ?? null,
      subject: (t.subject ?? '').trim(),
      toSummary,
      dueAt: followUp.dueAt ?? null,
    });
  }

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
    unreadTotal: input.stats.unreadTotal ?? input.stats.inboxUnreadTotal ?? 0,
    pendingApprovalTotal: pendingDrafts.length,
    unreadItems,
    pendingDrafts,
    failedDrafts,
    dueFollowups,
    accountStatuses,
  };
}
