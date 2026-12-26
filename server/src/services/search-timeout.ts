import { sql } from 'drizzle-orm';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
import { config } from '../config.js';
import { db, pool } from '../db/index.js';
import { L } from '../i18n/index.js';
import { ActionError } from '../lib/action-error.js';
import { currentCaller } from '../lib/caller.js';
import { SearchGate, searchLimits } from './search-gate.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Conn = Pick<Tx, 'select' | 'execute'>;

export const searchGate = new SearchGate(searchLimits(pool.options.max ?? 10));

/** 57014：语句被取消，这里只会是超过了 statement_timeout */
function isCanceled(err: unknown): boolean {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) if (e.code === '57014') return true;
  return false;
}

/**
 * 执行搜索查询。limited 时限制同时执行的搜索数和数据库执行时间，给其他请求留出数据库连接。
 * 用 SET LOCAL 只在当前事务里生效，不影响连接池里的其他查询（同步、迁移等）。没有搜索词的普通列表传 false，不受限制。
 * run 里只能用传入的 conn，不能再调用 runSearch 或 db，否则可能互相等待名额或连接。
 */
export async function runSearch<T>(limited: boolean, run: (conn: Conn) => Promise<T>, tx?: PgTransactionConfig): Promise<T> {
  if (!limited && !tx) return run(db);
  if (limited) return searchGate.run(currentCaller(), () => query(true, run, tx));
  return query(false, run, tx);
}

async function query<T>(limited: boolean, run: (conn: Conn) => Promise<T>, tx?: PgTransactionConfig): Promise<T> {
  try {
    return await db.transaction(
      async (conn) => {
        if (limited) await conn.execute(sql`SELECT set_config('statement_timeout', ${String(config.searchTimeoutMs)}, true)`);
        return run(conn);
      },
      { accessMode: 'read only', ...tx },
    );
  } catch (err) {
    if (limited && isCanceled(err))
      throw new ActionError(
        L('搜索用时过长，已取消。请减少关键词，或加上邮箱、日期等条件缩小范围', 'The search took too long and was canceled. Use fewer keywords, or narrow it down by mailbox or date'),
        503,
      );
    throw err;
  }
}
