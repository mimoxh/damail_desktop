import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, folders, messageInsights, messages, type Folder } from '../db/schema.js';
import { ActionError } from '../lib/action-error.js';
import { bus } from '../lib/events.js';
import { whileMoving } from '../lib/moving.js';
import { graphBatch, type BatchItem } from '../sync/graph.js';
import { withImapFolder } from '../sync/imap-writer.js';
import { isGmailAllMail, nextUid, refreshUnread } from '../sync/status.js';
import type { Scope } from './mail.js';
import { removeMissing } from './removed-messages.js';
import { L } from '../i18n/index.js';

export type FlagPatch = { seen?: boolean; flagged?: boolean; answered?: boolean };
export type MoveTarget = 'inbox' | 'archive' | 'trash' | 'junk' | { folderId: number };

export { ActionError };

const FLAG_NAMES: Array<[keyof FlagPatch, string]> = [
  ['seen', '\\Seen'],
  ['flagged', '\\Flagged'],
  ['answered', '\\Answered'],
];
const CHUNK = 500;

type Target = { id: number; accountId: number; folderId: number; uid: number; remoteId: string | null; path: string; uidValidity: bigint | null; specialUse: string | null; protocol: string };
type Group = { accountId: number; folderId: number; path: string; uidValidity: bigint | null; specialUse: string | null; graph: boolean; rows: Target[] };

async function loadGroups(scope: Scope, ids: number[]): Promise<Group[]> {
  if (!ids.length) return [];
  const rows = await db
    .select({
      id: messages.id,
      accountId: messages.accountId,
      folderId: messages.folderId,
      uid: messages.uid,
      remoteId: messages.remoteId,
      path: folders.path,
      // 和 UID 一起读出，保证两者对应
      uidValidity: folders.uidValidity,
      specialUse: folders.specialUse,
      protocol: accounts.protocol,
    })
    .from(messages)
    .innerJoin(folders, eq(folders.id, messages.folderId))
    .innerJoin(accounts, eq(accounts.id, messages.accountId))
    .where(inArray(messages.id, ids));
  if (rows.length !== new Set(ids).size) throw new ActionError(L('部分邮件不存在', 'Some messages do not exist'), 404);
  if (scope.accountIds && rows.some((r) => !scope.accountIds!.includes(r.accountId)))
    throw new ActionError(L('无权操作该邮件', 'Not allowed to access this message'), 403);
  const groups = new Map<number, Group>();
  for (const r of rows) {
    let g = groups.get(r.folderId);
    if (!g) groups.set(r.folderId, (g = { accountId: r.accountId, folderId: r.folderId, path: r.path, uidValidity: r.uidValidity, specialUse: r.specialUse, graph: r.protocol === 'graph', rows: [] }));
    g.rows.push(r);
  }
  return [...groups.values()];
}

function chunks<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

/**
 * Graph 账户：每封邮件一个请求，批量发出。返回服务器上成功的那些，本地只改这些；
 * 有失败的话在改完本地之后由调用方抛出，避免本地和服务器不一致
 */
async function graphEach(g: Group, request: (remoteId: string) => BatchItem) {
  const rows = g.rows.filter((r) => r.remoteId);
  const results = await graphBatch(
    g.accountId,
    rows.map((r) => request(r.remoteId!)),
  );
  const ok = rows.filter((_, i) => results[i]!.ok);
  const failed = results.find((r) => !r.ok);
  return {
    ok,
    error: failed
      ? L(
          `微软服务器拒绝了 ${results.filter((r) => !r.ok).length} 封邮件的操作：${failed.error}`,
          `The Microsoft server rejected the operation on ${results.filter((r) => !r.ok).length} messages: ${failed.error}`,
        )
      : null,
  };
}

const imapRejected = (n: number) =>
  L(`邮箱服务器没有完成 ${n} 封邮件的操作，这些邮件保持不变，请稍后重试`, `The mail server did not complete the operation on ${n} messages; they were left unchanged. Try again later`);

/** 文件夹已在服务器上重建，本地的 UID 不能再用：不做任何操作，触发重新同步 */
export async function folderRebuilt(accountId: number): Promise<string> {
  // 同步引擎最终也依赖这个文件，用到时再加载
  const { syncEngine } = await import('../sync/engine.js');
  syncEngine.resync(accountId);
  return L('文件夹在邮箱服务器上已重建，本次没有操作这些邮件，请在它重新同步后再试', 'This folder was rebuilt on the mail server, so its messages were left untouched. Try again after it has synced');
}

/** 未读数写好之后再通知前端，否则前端可能读到旧的数字 */
function publishUpdated(groups: Group[]) {
  for (const g of groups) bus.publish({ type: 'messages.updated', accountId: g.accountId, folderId: g.folderId });
}

/** 修改已读 / 星标 / 已回复标记，先写 IMAP，成功后更新本地 */
export async function setFlags(scope: Scope, ids: number[], patch: FlagPatch) {
  const add = FLAG_NAMES.filter(([k]) => patch[k] === true).map(([, f]) => f);
  const remove = FLAG_NAMES.filter(([k]) => patch[k] === false).map(([, f]) => f);
  if (!add.length && !remove.length) return { updated: 0 };
  const groups = await loadGroups(scope, ids);
  let error: string | null = null;

  for (const g of groups) {
    let rows = g.rows;
    if (g.graph) {
      // Graph 没有「已回复」标记可写，只在本地记录
      const body = {
        ...(patch.seen !== undefined ? { isRead: patch.seen } : {}),
        ...(patch.flagged !== undefined ? { flag: { flagStatus: patch.flagged ? 'flagged' : 'notFlagged' } } : {}),
      };
      if (Object.keys(body).length) {
        const res = await graphEach(g, (id) => ({ method: 'PATCH', url: `/me/messages/${id}`, body }));
        rows = res.ok;
        error ??= res.error;
      }
    } else {
      const done: Target[] = [];
      const ok = await withImapFolder(g.accountId, g, async (client) => {
        for (const part of chunks(g.rows)) {
          const uids = part.map((r) => r.uid);
          // 服务器拒绝、或文件夹不支持这个标记时 imapflow 返回 false，不抛错
          const added = !add.length || (await client.messageFlagsAdd(uids, add, { uid: true }));
          const removed = !remove.length || (await client.messageFlagsRemove(uids, remove, { uid: true }));
          // 有的服务器不支持「已回复」，和 Graph 一样只在本地记录
          if ((added && removed) || (patch.seen === undefined && patch.flagged === undefined)) done.push(...part);
        }
      });
      if (!ok) {
        error ??= await folderRebuilt(g.accountId);
        continue;
      }
      if (done.length < g.rows.length) error ??= imapRejected(g.rows.length - done.length);
      rows = done;
    }
    if (!rows.length) continue;
    const rowIds = rows.map((r) => r.id);
    await db
      .update(messages)
      .set({
        ...patch,
        flags: sql`ARRAY(SELECT DISTINCT f FROM unnest(array_cat(${messages.flags}, ${sql.param(add)}::text[])) f WHERE f <> ALL(${sql.param(remove)}::text[]))`,
      })
      .where(inArray(messages.id, rowIds));
  }
  if (patch.seen !== undefined) await refreshUnread(groups.map((g) => g.folderId));
  publishUpdated(groups);
  if (error) throw new ActionError(error, 409);
  return { updated: groups.reduce((n, g) => n + g.rows.length, 0) };
}

const isInboxFolder = (f: Folder) => f.specialUse === '\\Inbox' || f.path.toUpperCase() === 'INBOX';

async function resolveDestination(accountId: number, target: MoveTarget): Promise<Folder> {
  const list = await db.query.folders.findMany({ where: eq(folders.accountId, accountId) });
  let dest: Folder | undefined;
  if (typeof target === 'object') dest = list.find((f) => f.id === target.folderId);
  else if (target === 'inbox') dest = list.find(isInboxFolder);
  // 没有 \Archive 时退回 \All（Gmail 的「所有邮件」，移过去等于去掉收件箱标签）
  else if (target === 'archive') dest = list.find((f) => f.specialUse === '\\Archive') ?? list.find((f) => f.specialUse === '\\All');
  else if (target === 'trash') dest = list.find((f) => f.specialUse === '\\Trash');
  else if (target === 'junk') dest = list.find((f) => f.specialUse === '\\Junk');
  if (!dest) {
    const label =
      { inbox: L('收件箱', 'Inbox'), archive: L('归档', 'Archive'), trash: L('已删除', 'Trash'), junk: L('垃圾邮件', 'Junk') }[target as string] ??
      L('目标', 'target');
    throw new ActionError(L(`该邮箱没有「${label}」文件夹`, `This mailbox has no "${label}" folder`), 400);
  }
  return dest;
}

/** 移动邮件（归档、删除到废纸篓、移回收件箱或任意文件夹），不做永久删除 */
export function moveMessages(scope: Scope, ids: number[], target: MoveTarget) {
  return whileMoving(ids, () => moveNow(scope, ids, target));
}

async function moveNow(scope: Scope, ids: number[], target: MoveTarget) {
  const groups = await loadGroups(scope, ids);
  const destinations = new Map<number, Folder>();
  for (const g of groups) {
    if (!destinations.has(g.accountId)) destinations.set(g.accountId, await resolveDestination(g.accountId, target));
  }

  let moved = 0;
  let rejected = 0;
  let error: string | null = null;
  const touched = new Set<number>();
  for (const g of groups) {
    const dest = destinations.get(g.accountId)!;
    if (dest.id === g.folderId) continue;
    if (g.graph) {
      if (!dest.remoteId) throw new ActionError(L('目标文件夹还没同步完成，请稍后再试', 'The target folder has not finished syncing; try again later'), 409);
      const res = await graphEach(g, (id) => ({ method: 'POST', url: `/me/messages/${id}/move`, body: { destinationId: dest.remoteId } }));
      error ??= res.error;
      // ImmutableId 移动后不变：目标文件夹已同步就原地改写，否则删掉本地记录
      for (const r of res.ok) {
        if (!dest.syncEnabled) await db.delete(messages).where(eq(messages.id, r.id));
        else {
          const uid = await nextUid(dest.id);
          await db.update(messages).set({ folderId: dest.id, uid }).where(eq(messages.id, r.id));
        }
      }
      moved += res.ok.length;
      touched.add(g.folderId).add(dest.id);
      continue;
    }
    const uidMap = new Map<number, number>();
    const failed = new Set<number>();
    // Gmail 的「所有邮件」包含全部邮件，移到收件箱或标签其实是加标签，用复制，不会动到原件
    const addLabel = isGmailAllMail(g) && dest.specialUse !== '\\Trash' && dest.specialUse !== '\\Junk';
    const ok = await withImapFolder(g.accountId, g, async (client) => {
      for (const part of chunks(g.rows.map((r) => r.uid))) {
        const res = await (addLabel ? client.messageCopy(part, dest.path, { uid: true }) : client.messageMove(part, dest.path, { uid: true }));
        // 服务器拒绝时 imapflow 返回 false，不抛错
        if (!res) {
          for (const uid of part) failed.add(uid);
          continue;
        }
        for (const [from, to] of res.uidMap ?? []) uidMap.set(from, to);
      }
      const unsure = g.rows.map((r) => r.uid).filter((uid) => !uidMap.has(uid) && !failed.has(uid));
      if (uidMap.size) {
        // 服务器会列出移走的邮件（UIDPLUS），没列出的就是没移走。不能靠搜索判断：
        // QQ 邮箱漏报时邮件还在、却搜不到。本地先不动，真不在了由下次核对移除
        for (const uid of unsure) failed.add(uid);
      } else if (!addLabel) {
        // 服务器没有列出，只能看原文件夹里还在不在：还在就是没移走
        for (const part of chunks(unsure)) {
          const left = new Set((await client.search({ uid: part.join(',') }, { uid: true })) || []);
          for (const uid of part) if (left.has(uid)) failed.add(uid);
        }
      }
    });
    if (!ok) {
      error ??= await folderRebuilt(g.accountId);
      continue;
    }

    const done = g.rows.filter((r) => !failed.has(r.uid));
    rejected += failed.size;
    const unlisted: number[] = [];
    for (const r of done) {
      const newUid = uidMap.get(r.uid);
      if (!newUid) {
        unlisted.push(r.id);
        continue;
      }
      // 目标文件夹已同步时原地改写，否则删掉本地记录
      const archived = isGmailAllMail(dest);
      if (dest.syncEnabled || (archived && dest.syncArchived)) {
        try {
          await db.update(messages).set({ folderId: dest.id, uid: newUid, archived }).where(eq(messages.id, r.id));
          continue;
        } catch {
          // 目标文件夹里已有同一封（例如 Gmail 的所有邮件），保留那一条
          if (archived) await db.update(messages).set({ archived }).where(and(eq(messages.folderId, dest.id), eq(messages.uid, newUid)));
        }
      }
      await db.delete(messages).where(and(eq(messages.id, r.id), eq(messages.folderId, g.folderId)));
    }
    // 服务器没有列出的也可能只是漏报、其实没移走：留下恢复记录，重新出现时恢复原样
    if (unlisted.length) await removeMissing(and(inArray(messages.id, unlisted), eq(messages.folderId, g.folderId))!);
    moved += done.length;
    touched.add(g.folderId).add(dest.id);
  }
  if (touched.size) await refreshUnread([...touched]);
  publishUpdated(groups);
  if (rejected) error ??= imapRejected(rejected);
  if (error) throw new ActionError(error, 409);
  return { moved, destination: [...new Set([...destinations.values()].map((d) => d.name))].join('、') };
}

/** 彻底删除：只允许删「已删除」文件夹里的邮件，打上 \Deleted 并 EXPUNGE，再删本地记录 */
export async function deleteMessages(scope: Scope, ids: number[]) {
  const groups = await loadGroups(scope, ids);
  if (groups.length) {
    const folderIds = groups.map((g) => g.folderId);
    const list = await db.query.folders.findMany({ where: inArray(folders.id, folderIds) });
    if (list.some((f) => f.specialUse !== '\\Trash'))
      throw new ActionError(L('只能彻底删除「已删除」文件夹里的邮件', 'Only messages in Trash can be permanently deleted'), 400);
  }

  let deleted = 0;
  let error: string | null = null;
  for (const g of groups) {
    if (g.graph) {
      const res = await graphEach(g, (id) => ({ method: 'POST', url: `/me/messages/${id}/permanentDelete` }));
      error ??= res.error;
      if (res.ok.length) {
        const okIds = res.ok.map((r) => r.id);
        await db.delete(messages).where(inArray(messages.id, okIds));
      }
      deleted += res.ok.length;
      continue;
    }
    const done: Target[] = [];
    const ok = await withImapFolder(g.accountId, g, async (client) => {
      // 服务器拒绝时 imapflow 返回 false，不抛错
      for (const part of chunks(g.rows)) if (await client.messageDelete(part.map((r) => r.uid), { uid: true })) done.push(...part);
    });
    if (!ok) {
      error ??= await folderRebuilt(g.accountId);
      continue;
    }
    if (done.length < g.rows.length) error ??= imapRejected(g.rows.length - done.length);
    if (done.length) await db.delete(messages).where(inArray(messages.id, done.map((r) => r.id)));
    deleted += done.length;
  }
  if (groups.length) await refreshUnread(groups.map((g) => g.folderId));
  publishUpdated(groups);
  if (error) throw new ActionError(error, 409);
  return { deleted };
}

/**
 * 手动将 AI 标为「需要回复」的邮件标记为无需回复（dismissed=true），或撤销该标记（dismissed=false）。
 * 只改本地 message_insights.reply_dismissed_at，不触碰邮箱服务器，幂等，且重新分析不会覆盖。
 * 同一封邮件在当前权限范围内其他邮箱（或文件夹）的精确副本会同步更新，不会波及对方会话里的其他邮件。
 */
export async function setReplyDismissed(scope: Scope, ids: number[], dismissed: boolean) {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return { updated: 0, ids: [] as number[] };
  const groups = await loadGroups(scope, uniqueIds);
  const scopeCond = scope.accountIds
    ? scope.accountIds.length
      ? sql`AND c.account_id = ANY(${sql.param(scope.accountIds)}::int[])`
      : sql`AND false`
    : sql``;
  const copyRows = await db.execute<{ id: string; account_id: number; folder_id: number }>(sql`
    SELECT DISTINCT c.id, c.account_id, c.folder_id
    FROM messages src
    JOIN messages c
      ON c.message_id = src.message_id
     AND c.id <> src.id
     AND lower(coalesce(c.from_address, '')) = lower(coalesce(src.from_address, ''))
     AND c.subject = src.subject
    WHERE src.id = ANY(${sql.param(uniqueIds)}::bigint[])
      AND src.message_id IS NOT NULL
      ${scopeCond}
  `);
  const locations = new Map<number, { accountId: number; folderId: number }>();
  for (const g of groups) for (const r of g.rows) locations.set(r.id, { accountId: g.accountId, folderId: g.folderId });
  for (const r of copyRows.rows) locations.set(Number(r.id), { accountId: r.account_id, folderId: r.folder_id });

  const allIds = [...locations.keys()];
  const updated = await db
    .update(messageInsights)
    .set({ replyDismissedAt: dismissed ? new Date() : null })
    .where(
      and(
        inArray(messageInsights.messageId, allIds),
        eq(messageInsights.needsReply, true),
        dismissed ? isNull(messageInsights.replyDismissedAt) : isNotNull(messageInsights.replyDismissedAt),
      ),
    )
    .returning({ messageId: messageInsights.messageId });
  const updatedIds = updated.map((r) => r.messageId);
  if (updatedIds.length) {
    const notifiedFolders = new Set<number>();
    for (const id of updatedIds) {
      const loc = locations.get(id);
      if (!loc || notifiedFolders.has(loc.folderId)) continue;
      notifiedFolders.add(loc.folderId);
      bus.publish({ type: 'messages.updated', accountId: loc.accountId, folderId: loc.folderId });
    }
  }
  return { updated: updatedIds.length, ids: updatedIds };
}

export type ThreadAction =
  | 'read'
  | 'unread'
  | 'star'
  | 'unstar'
  | 'archive'
  | 'inbox'
  | 'trash'
  | 'delete'
  | 'dismiss_needs_reply'
  | 'restore_needs_reply';

/**
 * 按会话批量操作时，每个会话里实际要处理的邮件，和会话详情页按钮的语义一致：
 * 已读处理所有未读；标未读、加星标只处理最新一封；归档只移收件箱里的；移回收件箱只移垃圾邮件和已归档的；删除跳过已在废纸篓的；彻底删除只删废纸篓里的；
 * 无需回复 / 恢复需要回复只处理对应状态的邮件。
 */
export async function threadMessageIds(scope: Scope, threadIds: string[], action: ThreadAction): Promise<number[]> {
  if (!threadIds.length) return [];
  const rows = await db
    .select({
      id: messages.id,
      threadId: messages.threadId,
      date: messages.date,
      seen: messages.seen,
      flagged: messages.flagged,
      specialUse: folders.specialUse,
      path: folders.path,
      archived: messages.archived,
      needsReply: messageInsights.needsReply,
      replyDismissedAt: messageInsights.replyDismissedAt,
    })
    .from(messages)
    .innerJoin(folders, eq(folders.id, messages.folderId))
    .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
    .where(
      and(inArray(messages.threadId, threadIds), scope.accountIds ? inArray(messages.accountId, scope.accountIds.length ? scope.accountIds : [-1]) : undefined),
    );

  const byThread = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byThread.get(r.threadId) ?? [];
    list.push(r);
    byThread.set(r.threadId, list);
  }
  const latest = (list: typeof rows) =>
    list.reduce((a, b) => (b.date.getTime() > a.date.getTime() || (b.date.getTime() === a.date.getTime() && b.id > a.id) ? b : a));

  const ids: number[] = [];
  for (const list of byThread.values()) {
    switch (action) {
      case 'read':
        ids.push(...list.filter((r) => !r.seen).map((r) => r.id));
        break;
      case 'unread':
        ids.push(latest(list).id);
        break;
      case 'star':
        if (!list.some((r) => r.flagged)) ids.push(latest(list).id);
        break;
      case 'unstar':
        ids.push(...list.filter((r) => r.flagged).map((r) => r.id));
        break;
      case 'archive':
        ids.push(...list.filter((r) => r.specialUse === '\\Inbox' || r.path.toUpperCase() === 'INBOX').map((r) => r.id));
        break;
      case 'inbox':
        ids.push(...list.filter((r) => r.specialUse === '\\Junk' || r.specialUse === '\\Archive' || r.archived).map((r) => r.id));
        break;
      case 'trash':
        ids.push(...list.filter((r) => r.specialUse !== '\\Trash').map((r) => r.id));
        break;
      case 'delete':
        ids.push(...list.filter((r) => r.specialUse === '\\Trash').map((r) => r.id));
        break;
      case 'dismiss_needs_reply':
        ids.push(...list.filter((r) => r.needsReply && !r.replyDismissedAt).map((r) => r.id));
        break;
      case 'restore_needs_reply':
        ids.push(...list.filter((r) => r.needsReply && Boolean(r.replyDismissedAt)).map((r) => r.id));
        break;
    }
  }
  return ids;
}
