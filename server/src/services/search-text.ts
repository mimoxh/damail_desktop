import { eq, sql } from 'drizzle-orm';
import { db, isConnectionLost } from '../db/index.js';
import { messages, type Message } from '../db/schema.js';
import { errorMessage } from '../lib/db-errors.js';
import { saveGrams } from './message-grams.js';

type Source = Pick<Message, 'subject' | 'fromName' | 'fromAddress' | 'to' | 'cc' | 'attachments' | 'textBody'>;

/** 关键词搜索的全文：主题、收发件人、附件名和完整正文。正文放在最后，补齐旧邮件时靠这一点判断有没有被截断 */
export function buildSearchText(m: Source): string {
  return [
    m.subject,
    m.fromName,
    m.fromAddress,
    ...[...m.to, ...m.cc].flatMap((a) => [a.name, a.address]),
    m.attachments.map((a) => a.filename).join(' '),
    m.textBody,
  ]
    .filter(Boolean)
    .join('\n');
}

/** 旧版本只保留前 30,000 个字符。UTF-8 每个字符至少一个字节，字节数不到这个数的一定没被截断过 */
const OLD_LIMIT = 30_000;
const BATCH = 200;

async function rebuild(id: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    // 锁住这一行：同时在补齐正文的话，等它写完再按新内容算
    const [m] = await tx
      .select({
        subject: messages.subject,
        fromName: messages.fromName,
        fromAddress: messages.fromAddress,
        to: messages.to,
        cc: messages.cc,
        attachments: messages.attachments,
        textBody: messages.textBody,
        searchText: messages.searchText,
      })
      .from(messages)
      .where(eq(messages.id, id))
      .for('update');
    if (!m) return false;
    const searchText = buildSearchText(m);
    if (searchText === m.searchText) return false;
    await tx.update(messages).set({ searchText }).where(eq(messages.id, id));
    // 改写全文时触发器会删掉短词索引，在同一个事务里补上
    await saveGrams(tx, [{ id, searchText }]);
    return true;
  });
}

/**
 * 给旧版本截断过的邮件补齐搜索全文，从新到旧。不记进度：补齐过的不再符合条件，
 * 中断后、或回滚到旧版本又收了邮件之后，下次启动会接着补
 */
export async function backfillSearchText(): Promise<void> {
  const started = Date.now();
  let total = 0;
  let before = Number.MAX_SAFE_INTEGER;
  try {
    for (;;) {
      // 先看字节数（不用读出全文），长的再核对结尾是不是完整正文。没有正文的无从核对，由 rebuild 比较
      const { rows } = await db.execute<{ id: string }>(sql`
        SELECT m.id FROM messages m
        WHERE m.id < ${before}::bigint AND CASE
          WHEN octet_length(m.search_text) < ${OLD_LIMIT}::int THEN false
          WHEN coalesce(m.text_body, '') = '' THEN true
          ELSE right(m.search_text, length(m.text_body)) <> m.text_body
        END
        ORDER BY m.id DESC LIMIT ${BATCH}
      `);
      for (const { id } of rows) {
        try {
          if (await rebuild(Number(id))) total++;
        } catch (err) {
          if (isConnectionLost(err)) throw err;
          // 单封有问题不影响其余邮件
          console.warn(`[search] 邮件 ${id} 的搜索全文没能补齐：`, errorMessage(err));
        }
      }
      if (rows.length < BATCH) break;
      before = Number(rows.at(-1)!.id);
    }
    if (total) console.log(`[search] 补齐了 ${total} 封长邮件的搜索全文，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (err) {
    console.warn('[search] 补齐长邮件的搜索全文失败，下次启动时继续；在此之前这些邮件靠后的内容搜不到：', errorMessage(err));
  }
}
