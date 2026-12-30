import type { Query, QueryClient } from '@tanstack/react-query';

export type MailEvent = { accountId: number };

/**
 * 会话列表会不会受某个邮箱里邮件变化的影响。会话不跨邮箱，所以只看其他邮箱的列表不用刷新；
 * 但会话跨文件夹（列表里的未读、星标按整个会话算），不能按文件夹排除。认不出的列表都算受影响
 */
export function listAffected(queryKey: readonly unknown[], accountId: number, folderAccount: (folderId: number) => number | undefined) {
  const filter = queryKey[1] as { accountId?: string | null; folderId?: string | null } | undefined;
  if (queryKey[0] !== 'threads' || !filter || typeof filter !== 'object') return true;
  if (filter.accountId && Number(filter.accountId) !== accountId) return false;
  const owner = filter.folderId ? folderAccount(Number(filter.folderId)) : undefined;
  return owner === undefined || owner === accountId;
}

type Pending = { at: number; accounts: Set<number> | null };

/**
 * 合并短时间内的服务端事件，再刷新相关查询，跳过不需要的：
 * - 收到事件之后才发出的请求已经包含这次变化。自己标已读、归档时，操作完成会刷新一次，服务端又会推来事件
 * - 只看其他邮箱的会话列表
 */
export function createLiveRefresh(qc: QueryClient, delay = 600, now = () => performance.now()) {
  const fetchedAt = new WeakMap<Query, number>();
  const unsubscribe = qc.getQueryCache().subscribe((e) => {
    // 加载下一页不会更新前面几页，不算刷新
    if (e.type === 'updated' && e.action.type === 'fetch' && !e.action.meta?.fetchMore) fetchedAt.set(e.query, now());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<string, Pending>();
  const folderAccount = (id: number) => qc.getQueryData<{ id: number; accountId: number }[]>(['folders'])?.find((f) => f.id === id)?.accountId;

  const flush = () => {
    for (const [key, { at, accounts }] of pending) {
      void qc.invalidateQueries({
        queryKey: [key],
        predicate: (q) => {
          const fresh = (fetchedAt.get(q) ?? -Infinity) > at && !q.state.isInvalidated && q.state.status !== 'error';
          return !fresh && (!accounts || [...accounts].some((id) => listAffected(q.queryKey, id, folderAccount)));
        },
      });
    }
    pending.clear();
  };

  return {
    /** accountId 是发生变化的邮箱，不确定时不传 */
    schedule(keys: string[], accountId?: number) {
      for (const key of keys) {
        const prev = pending.get(key);
        const accounts = accountId === undefined || prev?.accounts === null ? null : new Set([...(prev?.accounts ?? []), accountId]);
        pending.set(key, { at: now(), accounts });
      }
      clearTimeout(timer);
      timer = setTimeout(flush, delay);
    },
    stop() {
      clearTimeout(timer);
      unsubscribe();
    },
  };
}
