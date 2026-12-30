import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { messageGrams } from '../db/schema.js';
import { cjkGrams } from '../lib/cjk-grams.js';
import { errorMessage } from '../lib/db-errors.js';

type Tx = Pick<typeof db, 'insert'>;

/** 全部邮件都有索引之后才能用它搜索，之前（升级后的补建期间）照旧扫描正文，结果不会缺 */
let ready = false;
export const gramsReady = () => ready;

/** 和邮件在同一个事务里写入，保证邮件入了库就一定搜得到 */
export async function saveGrams(tx: Tx, rows: Array<{ id: number; searchText: string }>) {
  if (!rows.length) return;
  await tx
    .insert(messageGrams)
    .values(rows.map((r) => ({ messageId: r.id, grams: cjkGrams(r.searchText) })))
    .onConflictDoUpdate({ target: messageGrams.messageId, set: { grams: sql`excluded.grams` } });
}

const BATCH = 200;

/**
 * 给还没有索引的邮件补建，从新到旧，中断后下次启动接着做。
 * 新邮件入库时自己会写，所以从最大的 ID 往前走一遍就齐了
 */
export async function backfillGrams(): Promise<void> {
  const started = Date.now();
  let total = 0;
  let before = Number.MAX_SAFE_INTEGER;
  try {
    for (;;) {
      const { rows } = await db.execute<{ id: string; search_text: string }>(sql`
        SELECT m.id, m.search_text FROM messages m
        WHERE m.id < ${before}::bigint AND NOT EXISTS (SELECT 1 FROM message_grams g WHERE g.message_id = m.id)
        ORDER BY m.id DESC LIMIT ${BATCH}
      `);
      if (!rows.length) break;
      const values = JSON.stringify(rows.map((r) => ({ id: Number(r.id), grams: cjkGrams(r.search_text) })));
      // 锁住邮件行：期间被删掉的跳过；正文刚更新过的已经有了新索引，不覆盖
      await db.execute(sql`
        INSERT INTO message_grams (message_id, grams)
        SELECT m.id, ARRAY(SELECT jsonb_array_elements_text(v->'grams')::int4)
        FROM jsonb_array_elements(${values}::jsonb) v JOIN messages m ON m.id = (v->>'id')::bigint
        FOR KEY SHARE OF m
        ON CONFLICT DO NOTHING
      `);
      total += rows.length;
      before = Number(rows.at(-1)!.id);
      // 让出事件循环，别挡住请求
      await new Promise((r) => setImmediate(r));
    }
    ready = true;
    if (total) console.log(`[search] 补建了 ${total} 封邮件的短词索引，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (err) {
    console.warn('[search] 补建短词索引失败，下次启动时继续；在此之前短词搜索会比较慢：', errorMessage(err));
  }
}
