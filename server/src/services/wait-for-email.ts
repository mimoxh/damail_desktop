import { and, desc, eq, gte, ilike, sql } from 'drizzle-orm';
import { accounts, folders, messages } from '../db/schema.js';
import { L } from '../i18n/index.js';
import { ActionError } from '../lib/action-error.js';
import { currentCaller } from '../lib/caller.js';
import { bus } from '../lib/events.js';
import { escapeLike } from '../lib/search-query.js';
import { inScope, type Scope } from './mail.js';
import { runSearch } from './search-timeout.js';

type WaitOptions = {
  account_id: number;
  after: string;
  from?: string;
  subject_contains?: string;
  rfc_message_id?: string;
  timeout_seconds?: number;
};

const unavailable = () => new ActionError(L('账户不存在或无权访问', 'Account not found or not accessible'), 404);

// 从本地收件箱取最新的匹配项。与同步通知的 isInbox 一致，Graph 的自建 Inbox 不算。
function checkInbox(opts: WaitOptions) {
  // Date 头只精确到秒，下限也取整到秒，否则会漏掉同一秒内发出的邮件
  const after = new Date(Math.floor(Date.parse(opts.after) / 1000) * 1000);
  return runSearch(true, async (conn) => {
    const match = conn
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(folders, eq(folders.id, messages.folderId))
      .where(
        and(
          eq(messages.accountId, opts.account_id),
          eq(folders.accountId, opts.account_id),
          sql`(${folders.specialUse} = '\\Inbox' OR (${accounts.protocol} = 'imap' AND ${folders.specialUse} IS NULL AND upper(${folders.path}) = 'INBOX'))`,
          gte(messages.date, after),
          opts.from ? sql`lower(${messages.fromAddress}) = lower(${opts.from})` : undefined,
          opts.subject_contains ? ilike(messages.subject, `%${escapeLike(opts.subject_contains)}%`) : undefined,
          opts.rfc_message_id ? eq(messages.messageId, opts.rfc_message_id) : undefined,
        ),
      )
      .orderBy(desc(messages.date), desc(messages.id))
      .limit(1);
    const [row] = await conn
      .select({ lastSyncAt: accounts.lastSyncAt, id: sql<number | null>`(${match})`.mapWith(Number) })
      .from(accounts)
      .where(eq(accounts.id, opts.account_id));
    if (!row) throw unavailable();
    return row;
  });
}

// 等待期间不占搜索名额或数据库连接，单独限制并发挂起的请求（含同一批中的多个调用）。
const waiting = new Set<{ key: string }>();

export async function waitForEmail(scope: Scope, opts: WaitOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!inScope(scope, opts.account_id)) throw unavailable();
  const caller = { key: currentCaller().key };
  if (waiting.size >= 64 || [...waiting].filter((w) => w.key === caller.key).length >= 4)
    throw new ActionError(L('等待收信的请求过多，请稍后再试', 'Too many pending email waits. Try again shortly.'), 429);

  const start = performance.now();
  const timeout = (opts.timeout_seconds ?? 20) * 1000;
  let changed = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    changed = true;
    wake?.();
  };
  // 先订阅再查库。通知只负责唤醒，不能只看事件里最多三封的预览，也不能在回调的调用方上下文里查询。
  waiting.add(caller);
  const unsubscribe = bus.subscribe((event) => {
    if (event.type === 'messages.new' && event.accountId === opts.account_id) notify();
  });
  signal.addEventListener('abort', notify, { once: true });
  let expired = timeout === 0;
  const timer = setTimeout(() => {
    expired = true;
    notify();
  }, timeout);
  try {
    for (;;) {
      signal.throwIfAborted();
      changed = false;
      const finalCheck = expired;
      const { id, lastSyncAt } = await checkInbox(opts);
      signal.throwIfAborted();
      if (id !== null || finalCheck) {
        return { matched: id !== null, message_id: id, last_sync_at: lastSyncAt?.toISOString() ?? null, waited_ms: Math.round(performance.now() - start) };
      }
      if (!changed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      wake = undefined;
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', notify);
    unsubscribe();
    waiting.delete(caller);
  }
}
