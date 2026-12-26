/**
 * 服务器上消失的邮件。
 *
 * IMAP 只能靠“搜索结果里没有”判断邮件已删除或移走，但有的服务器（见过 QQ 邮箱）会暂时漏报一部分邮件，
 * 过一阵才重新列出，两种情况当时分不出来。所以本地照常移除，另外保留一段时间的邮件 ID、会话、标签和分析结果
 * （不含正文和附件）：同一个 UID 重新出现时重新下载并恢复，也不再当成新邮件提醒和执行规则。
 */
import { and, eq, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { messages, removedMessages, type RemovedMessage } from '../db/schema.js';
import { errorMessage } from '../lib/db-errors.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** 观察到的漏报在两小时内恢复，留足余量 */
export const REMOVED_KEEP_MS = 7 * 86400_000;

// 都以 message_id 关联邮件。翻译含正文，不保留，需要时重新翻译
const KEPT_TABLES = ['message_insights', 'message_security', 'message_labels'] as const;

/** 移除本地邮件并留下恢复用的记录，返回移除的数量 */
export async function removeMissing(gone: SQL, conn: Tx | typeof db = db): Promise<number> {
  return conn.transaction(async (tx) => {
    // 先锁定，免得留了记录、邮件却刚好被移到别的文件夹
    const ids = (await tx.select({ id: messages.id }).from(messages).where(gone).for('update')).map((r) => r.id);
    if (!ids.length) return 0;
    const kept = KEPT_TABLES.map((t) => sql`${t}::text, (SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]') FROM ${sql.identifier(t)} t WHERE t.message_id = m.id)`);
    await tx.execute(sql`
      INSERT INTO removed_messages (folder_id, uid, local_id, message_id, thread_id, data)
      SELECT m.folder_id, m.uid, m.id, m.message_id, m.thread_id, jsonb_build_object(${sql.join(kept, sql`, `)})
      FROM messages m WHERE m.id = ANY(${sql.param(ids)}::bigint[])
      ON CONFLICT (folder_id, uid) DO UPDATE SET local_id = excluded.local_id, message_id = excluded.message_id,
        thread_id = excluded.thread_id, data = excluded.data, removed_at = now()
    `);
    await tx.delete(messages).where(inArray(messages.id, ids));
    return ids.length;
  });
}

/** 某个文件夹里还能恢复的邮件，按 UID 索引；顺便清掉过期的 */
export async function removedIn(folderId: number): Promise<Map<number, RemovedMessage>> {
  await db.delete(removedMessages).where(and(eq(removedMessages.folderId, folderId), lt(removedMessages.removedAt, new Date(Date.now() - REMOVED_KEEP_MS))));
  const rows = await db.select().from(removedMessages).where(eq(removedMessages.folderId, folderId));
  return new Map(rows.map((r) => [r.uid, r]));
}

/** 邮件重新入库后（沿用原来的 ID）恢复标签和分析结果 */
export async function restoreRemoved(tx: Tx, removed: RemovedMessage) {
  for (const t of KEPT_TABLES) {
    const rows = removed.data[t];
    if (!rows?.length) continue;
    // 期间标签可能已删除
    const where = t === 'message_labels' ? sql`WHERE EXISTS (SELECT 1 FROM labels l WHERE l.id = r.label_id)` : sql``;
    try {
      // 期间升级过、表结构变了也可能写不进去：放弃这部分，不影响邮件入库
      await tx.transaction((sp) => sp.execute(sql`
        INSERT INTO ${sql.identifier(t)}
        SELECT r.* FROM jsonb_populate_recordset(NULL::${sql.identifier(t)}, ${JSON.stringify(rows)}::jsonb) r ${where}
        ON CONFLICT DO NOTHING
      `));
    } catch (err) {
      console.warn(`[sync] 邮件 ${removed.localId} 的 ${t} 恢复失败：`, errorMessage(err));
    }
  }
  await tx.delete(removedMessages).where(and(eq(removedMessages.folderId, removed.folderId), eq(removedMessages.uid, removed.uid)));
}
