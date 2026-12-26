/**
 * 服务器重建或改名文件夹后，UID 全部作废，但里面往往还是原来那些邮件。
 * 这里按 Message-ID 认出它们，本地邮件换上新的 UID 继续用：不用重新下载，
 * 早于同步范围的旧邮件、标签和分析结果也不会丢。
 */
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { ImapFlow, ListResponse } from 'imapflow';
import { db } from '../db/index.js';
import { folders, messages, removedMessages, type Folder } from '../db/schema.js';
import { removeMissing } from '../services/removed-messages.js';

const SCAN_CHUNK = 1000;
/** 判断改名时抽查的邮件数，以及最多和几个新文件夹比较 */
const SAMPLE = 5;
const MAX_CANDIDATES = 20;
/** 真实的 UIDVALIDITY 不会是 0。改名后先记成 0，下次同步按重建处理，期间也不会拿旧 UID 去写服务器 */
const UNKNOWN_VALIDITY = 0n;

type LocalMail = { id: number; uid: number; messageId: string | null; size: number };
export type ServerMail = { uid: number; messageId: string | null; size: number; flags?: Set<string> };

const normalize = (id: string | null | undefined) => id?.trim().replace(/^<|>$/g, '') || null;

/** 列出当前文件夹里的全部邮件；服务器拒绝搜索时返回 null */
export async function scanFolder(client: ImapFlow): Promise<ServerMail[] | null> {
  const uids = await client.search({ all: true }, { uid: true });
  if (!uids) return null;
  const out: ServerMail[] = [];
  for (let i = 0; i < uids.length; i += SCAN_CHUNK) {
    const part = await client.fetchAll(uids.slice(i, i + SCAN_CHUNK), { uid: true, size: true, flags: true, envelope: true }, { uid: true });
    for (const m of part) out.push({ uid: m.uid, messageId: normalize(m.envelope?.messageId), size: m.size ?? 0, flags: m.flags });
  }
  return out;
}

/**
 * 本地邮件对应服务器上的哪一封。same：确定是同一封；
 * reload：Message-ID 相同，但大小不同或有好几封，内容要以服务器为准重新下载。两边都没列出的已经不在服务器上
 */
export function matchMail(local: LocalMail[], server: ServerMail[]) {
  const group = <T extends { messageId: string | null }>(list: T[]) => {
    const map = new Map<string, T[]>();
    for (const m of list) {
      const id = normalize(m.messageId);
      if (id) map.set(id, [...(map.get(id) ?? []), m]);
    }
    return map;
  };
  const same: Array<{ id: number; uid: number }> = [];
  const reload: Array<{ id: number; uid: number }> = [];
  const remote = group(server);
  for (const [messageId, mine] of group(local)) {
    const theirs = remote.get(messageId) ?? [];
    const exact = mine.length === 1 && theirs.length === 1 && mine[0]!.size === theirs[0]!.size;
    for (let i = 0; i < Math.min(mine.length, theirs.length); i++) (exact ? same : reload).push({ id: mine[i]!.id, uid: theirs[i]!.uid });
  }
  return { same, reload };
}

/** 文件夹的 UIDVALIDITY 变了：认得出的本地邮件换上新 UID，其余清掉。所有修改和新的 UIDVALIDITY 在同一个事务里生效 */
export async function rebindFolder(folder: Folder, server: ServerMail[], patch: Partial<typeof folders.$inferInsert>): Promise<number> {
  return db.transaction(async (tx) => {
    const local = await tx
      .select({ id: messages.id, uid: messages.uid, messageId: messages.messageId, size: messages.size })
      .from(messages)
      .where(eq(messages.folderId, folder.id))
      .orderBy(messages.uid)
      .for('update');
    const { same, reload } = matchMail(local, server);
    const kept = [...same, ...reload];
    const keptIds = kept.map((k) => k.id);
    // 留着的恢复记录对应的也是旧 UID
    await tx.delete(removedMessages).where(eq(removedMessages.folderId, folder.id));
    await tx.delete(messages).where(and(eq(messages.folderId, folder.id), sql`${messages.id} <> ALL(${sql.param(keptIds)}::bigint[])`));
    if (kept.length) {
      // 新旧 UID 会互相占用，先全部挪开
      await tx.update(messages).set({ uid: sql`-${messages.uid}` }).where(eq(messages.folderId, folder.id));
      await tx.execute(sql`
        UPDATE messages m SET uid = v.uid FROM jsonb_to_recordset(${JSON.stringify(kept)}::jsonb) AS v(id bigint, uid bigint) WHERE m.id = v.id
      `);
    }
    // 重新下载后沿用原来的 ID、标签和分析结果
    if (reload.length) await removeMissing(inArray(messages.id, reload.map((r) => r.id)), tx);
    await tx.update(folders).set(patch).where(eq(folders.id, folder.id));
    return same.length;
  });
}

/** 这个文件夹里有没有抽查的那些邮件（过半就算） */
async function holds(client: ImapFlow, path: string, samples: LocalMail[]): Promise<boolean> {
  let lock;
  try {
    lock = await client.getMailboxLock(path, { readOnly: true });
  } catch (err) {
    // 打不开的文件夹不比较；连接断开则留到下次，不能当成没有改名
    if ((err as { responseStatus?: string }).responseStatus === 'NO') return false;
    throw err;
  }
  try {
    if (!client.mailbox || !client.mailbox.exists) return false;
    const enough = (n: number) => n * 2 > samples.length;
    // 多数服务器改名后 UID 不变，直接看这几个 UID 最快，也不依赖服务器支持按邮件头搜索
    const at = await client.fetchAll(samples.map((s) => s.uid), { uid: true, envelope: true }, { uid: true });
    const ids = new Map(at.map((m) => [m.uid, normalize(m.envelope?.messageId)]));
    if (enough(samples.filter((s) => ids.get(s.uid) === normalize(s.messageId)).length)) return true;
    let found = 0;
    for (const s of samples) {
      const uids = await client.search({ header: { 'message-id': s.messageId! } }, { uid: true });
      if (uids && uids.length) found++;
    }
    return enough(found);
  } finally {
    lock.release();
  }
}

/** 本地有、服务器上不见了的文件夹，如果邮件都在某个新出现的文件夹里，就是改名：改路径，保留邮件、设置和规则 */
export async function followRenames(client: ImapFlow, accountId: number, listed: ListResponse[]) {
  const known = await db.query.folders.findMany({ where: eq(folders.accountId, accountId) });
  const paths = new Set(listed.map((f) => f.path));
  const gone = known.filter((f) => !paths.has(f.path)).sort((a, b) => a.path.length - b.path.length);
  let fresh = listed.filter((f) => !known.some((k) => k.path === f.path));
  for (const old of gone) {
    if (!fresh.length) return;
    const samples = await db
      .select({ id: messages.id, uid: messages.uid, messageId: messages.messageId, size: messages.size })
      .from(messages)
      .where(and(eq(messages.folderId, old.id), isNotNull(messages.messageId)))
      .orderBy(desc(messages.uid))
      .limit(SAMPLE);
    if (!samples.length) continue;
    // 上级文件夹改名时，下级的名字不变，先比较同名的
    const candidates = [...fresh].sort((a, b) => Number(b.name === old.name) - Number(a.name === old.name)).slice(0, MAX_CANDIDATES);
    for (const f of candidates) {
      if (!(await holds(client, f.path, samples))) continue;
      await db.update(folders).set({ path: f.path, name: f.name, delimiter: f.delimiter, uidValidity: UNKNOWN_VALIDITY }).where(eq(folders.id, old.id));
      console.log(`[sync:${accountId}] 文件夹改名：${old.path} → ${f.path}`);
      fresh = fresh.filter((x) => x !== f);
      break;
    }
  }
}
