import { and, desc, eq, inArray, isNull, notInArray, or } from 'drizzle-orm';
import { config, pollIntervalMsOf } from '../config.js';
import { db } from '../db/index.js';
import { accounts, folders, messages, type Account, type Folder } from '../db/schema.js';
import { bus, newMessagesEvent } from '../lib/events.js';
import { readAhead } from '../lib/read-ahead.js';
import { readCapped } from '../lib/read-capped.js';
import { ingestMessage } from '../services/ingest.js';
import { isReauthRequired } from '../services/oauth.js';
import { proxyUrlById } from '../services/proxy.js';
import { isRecentMessage, onNewMessage } from '../services/pipeline.js';
import { movedSince, moveMark } from '../lib/moving.js';
import { describeGraphError, graphBatch, graphFetch, graphJson, GraphError } from './graph.js';
import { arrivalPolicy, autoSyncFolders, type SyncPhase, newFolderSync, nextUid, StatusReporter } from './status.js';
import { errorMessage, isMessageDataError } from '../lib/db-errors.js';

const TRUNCATED_BYTES = 2 * 1024 * 1024;
// Graph 没有 IDLE，收件箱和垃圾邮件靠轮询（验证码常被误判进垃圾邮件，不能等 pollInterval）；其他文件夹按 pollInterval
const INBOX_POLL_MS = 60_000;
// 和收件箱一起高频同步、新邮件进自动化流程的文件夹
const HOT_FOLDERS = ['\\Inbox', '\\Junk'];
// 同时下载的邮件原文数；Graph 对单个邮箱的并发请求上限是 4
const DOWNLOADS = 4;
/** 提前下载、还没入库的原文合计上限，和 IMAP 的 BATCH_BYTES 一样。加上正在等的那一封，下载的原文最多约 maxMessageBytes + 16 MB */
const AHEAD_BYTES = 16 * 1024 * 1024;

const WELL_KNOWN: Record<string, string> = {
  inbox: '\\Inbox',
  sentitems: '\\Sent',
  drafts: '\\Drafts',
  junkemail: '\\Junk',
  deleteditems: '\\Trash',
  archive: '\\Archive',
};

type SyncKind = 'none' | 'inbox' | 'all';
const rank: Record<SyncKind, number> = { none: 0, inbox: 1, all: 2 };

type GraphFolder = { id: string; displayName: string; childFolderCount: number; totalItemCount: number };
type Page<T> = { value: T[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string };
type DeltaItem = { id: string; '@removed'?: { reason: string }; isRead?: boolean; flag?: { flagStatus?: string }; receivedDateTime?: string };

const FOLDER_FIELDS = '$select=id,displayName,childFolderCount,totalItemCount&$top=100';

/** 一页里同一封邮件可能出现多次：合并成一条，排在最后一次出现的位置；删除会清掉之前的字段 */
function dedupe(items: DeltaItem[]) {
  const byId = new Map<string, DeltaItem>();
  for (const item of items) {
    const prev = byId.get(item.id);
    byId.delete(item.id);
    byId.set(item.id, prev && !prev['@removed'] && !item['@removed'] ? { ...prev, ...item } : item);
  }
  return [...byId.values()];
}

/** Graph 的已读、旗标对应到 IMAP 标记，本地数据结构和 IMAP 账户一致 */
function graphFlags(item: DeltaItem, answered = false) {
  const flags: string[] = [];
  if (item.isRead) flags.push('\\Seen');
  if (item.flag?.flagStatus === 'flagged') flags.push('\\Flagged');
  if (answered) flags.push('\\Answered');
  return flags;
}

/**
 * 微软 Graph 账户的同步 worker，对外接口和 IMAP 的 AccountWorker 一致：
 * - 文件夹用 mailFolders 列出，按 wellKnownName 识别收件箱、已发送等
 * - 每个文件夹用 messages/delta 增量同步：新邮件取原始 MIME 走同一套入库流程，已读/旗标变化和删除直接改本地
 * - 收件箱和垃圾邮件每分钟轮询一次，其他文件夹按 pollInterval
 */
export class GraphWorker {
  private abort = new AbortController();
  private pending: SyncKind = 'none';
  private draining: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private syncDays = 90;
  private lastError = '';
  private status: StatusReporter;

  constructor(readonly accountId: number) {
    this.status = new StatusReporter(accountId);
  }

  start() {
    void this.begin();
  }

  async stop() {
    this.abort.abort();
    this.running = false;
    this.clearTimers();
    await this.draining;
  }

  private clearTimers() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  requestSync(kind: Exclude<SyncKind, 'none'>) {
    if (rank[kind] > rank[this.pending]) this.pending = kind;
    if (!this.draining && this.running) this.draining = this.drain().finally(() => (this.draining = null));
  }

  private async begin() {
    const account = await db.query.accounts.findFirst({ where: eq(accounts.id, this.accountId) });
    if (!account || !account.enabled) {
      if (account) await this.status.set('disabled');
      return;
    }
    if (this.abort.signal.aborted) return;
    await this.status.set('connecting');
    if (this.abort.signal.aborted) return;
    this.running = true;
    this.timers.push(setInterval(() => this.requestSync('inbox'), INBOX_POLL_MS));
    this.timers.push(setInterval(() => this.requestSync('all'), pollIntervalMsOf(account)));
    this.requestSync('all');
  }

  private async drain() {
    while (this.pending !== 'none' && this.running) {
      const kind = this.pending;
      this.pending = 'none';
      try {
        const account = await db.query.accounts.findFirst({ where: eq(accounts.id, this.accountId) });
        if (!account) return;
        this.syncDays = account.syncSinceDays;
        // 收件箱轮询很频繁，不来回切换「同步中」
        if (kind === 'all' || this.status.last !== 'idle') await this.status.set('syncing');
        if (kind === 'all') await this.syncAll(account);
        else await this.syncInbox(account);
        if (this.abort.signal.aborted) return;
        if (kind === 'all' || this.status.last !== 'idle') await this.status.set('idle');
        this.lastError = '';
      } catch (err) {
        const message = describeGraphError(err);
        if (message !== this.lastError) console.warn(`[sync:${this.accountId}] 同步失败: ${message}`);
        this.lastError = message;
        if (!this.abort.signal.aborted) await this.status.set('error', message);
        if (isReauthRequired(err)) {
          // 授权已彻底失效，停止轮询等待重新授权（重新授权会调用 restartAccount 重建 worker）
          this.running = false;
          this.pending = 'none';
          this.clearTimers();
        }
        return;
      }
    }
  }

  private async syncAll(account: Account) {
    const list = await this.refreshFolders(account);
    for (const folder of list.filter((f) => f.syncEnabled)) {
      if (this.abort.signal.aborted) return;
      await this.syncFolder(account, folder);
    }
  }

  /** 收件箱和垃圾邮件 */
  private async syncInbox(account: Account) {
    const list = await db.query.folders.findMany({
      where: and(eq(folders.accountId, this.accountId), inArray(folders.specialUse, HOT_FOLDERS)),
    });
    for (const f of list.sort((a, b) => HOT_FOLDERS.indexOf(a.specialUse!) - HOT_FOLDERS.indexOf(b.specialUse!))) {
      if (this.abort.signal.aborted) return;
      if (f.syncEnabled && f.remoteId) await this.syncFolder(account, f);
    }
  }

  private async refreshFolders(account: Account): Promise<Folder[]> {
    const names = Object.keys(WELL_KNOWN);
    const known = await graphBatch(
      account,
      names.map((n) => ({ method: 'GET', url: `/me/mailFolders/${n}?$select=id` })),
    );
    const specialById = new Map<string, string>();
    known.forEach((r, i) => {
      const id = (r.body as { id?: string } | undefined)?.id;
      if (r.ok && id) specialById.set(id, WELL_KNOWN[names[i]!]!);
    });

    const listed: Array<GraphFolder & { path: string }> = [];
    const walk = async (url: string, prefix: string) => {
      for (let next: string | undefined = url; next;) {
        const page: Page<GraphFolder> = await graphJson<Page<GraphFolder>>(account, next);
        for (const f of page.value) {
          const path = prefix ? `${prefix}/${f.displayName}` : f.displayName;
          listed.push({ ...f, path });
          if (f.childFolderCount) await walk(`/me/mailFolders/${f.id}/childFolders?${FOLDER_FIELDS}`, path);
        }
        next = page['@odata.nextLink'];
      }
    };
    await walk(`/me/mailFolders?${FOLDER_FIELDS}`, '');

    const auto = await autoSyncFolders(this.accountId);
    for (const f of listed) {
      const specialUse = specialById.get(f.id) ?? null;
      const fields = { path: f.path, name: f.displayName, delimiter: '/', specialUse, remoteId: f.id, totalCount: f.totalItemCount };
      // 按 Graph 的文件夹 ID 对应，改名后仍是同一个文件夹
      const byId = await db
        .update(folders)
        .set(fields)
        .where(and(eq(folders.accountId, this.accountId), eq(folders.remoteId, f.id)))
        .returning({ id: folders.id });
      if (byId.length) continue;
      await db
        .insert(folders)
        .values({ accountId: this.accountId, ...fields, ...newFolderSync('graph', { path: f.path, specialUse }, auto) })
        .onConflictDoUpdate({ target: [folders.accountId, folders.path], set: { ...fields, deltaLink: null } });
    }
    // 服务器上已不存在的文件夹，以及改走 Graph 之前 IMAP 留下的文件夹
    const ids = listed.map((f) => f.id);
    await db
      .delete(folders)
      .where(and(eq(folders.accountId, this.accountId), or(isNull(folders.remoteId), ids.length ? notInArray(folders.remoteId, ids) : undefined)));
    return db.query.folders.findMany({ where: eq(folders.accountId, this.accountId) });
  }

  private initialDeltaUrl(folder: Folder) {
    const q = new URLSearchParams({
      $select: 'id,isRead,flag,receivedDateTime',
      // 首次回溯时最新邮件最先可见
      $orderby: 'receivedDateTime desc',
    });
    if (this.syncDays !== 0) q.set('$filter', `receivedDateTime ge ${new Date(Date.now() - this.syncDays * 86400_000).toISOString()}`);
    return `/me/mailFolders/${folder.remoteId}/messages/delta?${q}`;
  }

  private async syncFolder(account: Account, folder: Folder) {
    if (!folder.remoteId) return;
    let phase: SyncPhase = folder.deltaLink ? 'incremental' : 'initial';
    let url: string | undefined = folder.deltaLink ?? this.initialDeltaUrl(folder);
    let deltaLink: string | undefined;
    let added = 0;
    let changed = 0;
    const started = Date.now();

    const via = { proxy: await proxyUrlById(account.proxyId) };

    while (url) {
      if (this.abort.signal.aborted) return;
      let page: Page<DeltaItem>;
      try {
        page = await graphJson<Page<DeltaItem>>(account, url, { prefer: ['odata.maxpagesize=50'], via });
      } catch (err) {
        // 增量游标过期：从头同步（已入库的邮件只会更新标记）
        if (err instanceof GraphError && (err.status === 410 || err.code === 'SyncStateNotFound' || err.code === 'SyncStateInvalid')) {
          if (phase !== 'incremental') throw err;
          phase = 'reset';
          deltaLink = undefined;
          url = this.initialDeltaUrl(folder);
          continue;
        }
        throw err;
      }

      const { notify, automate } = arrivalPolicy('graph', folder, phase);
      let newInPage = 0;
      const incoming = [];
      const items = dedupe(page.value);
      const present = items.filter((i) => !i['@removed']).map((i) => i.id);
      const local = present.length
        ? await db
            .select({ id: messages.id, remoteId: messages.remoteId, folderId: messages.folderId, answered: messages.answered, seen: messages.seen, flagged: messages.flagged })
            .from(messages)
            .where(and(eq(messages.accountId, this.accountId), inArray(messages.remoteId, present)))
            .orderBy(desc(messages.id))
        : [];
      // 同一个 remoteId 有多行时取 ID 最小的（倒序排，后写的覆盖先写的）
      const byRemoteId = new Map(local.map((r) => [r.remoteId!, r]));
      const downloads = readAhead(
        items.filter((i) => !i['@removed'] && !byRemoteId.has(i.id)),
        DOWNLOADS,
        AHEAD_BYTES,
        async (item, keep) => {
          const res = await graphFetch(account, `/me/messages/${item.id}/$value`, { timeoutMs: 300_000, via });
          // 边下载边计数，超过上限立即中断：不能先把整封读进内存再判断大小
          return readCapped(res, config.maxMessageBytes, keep);
        },
      );
      try {
        for (const item of items) {
          if (this.abort.signal.aborted) return;
          if (item['@removed']) {
            const res = await db
              .delete(messages)
              .where(and(eq(messages.accountId, this.accountId), eq(messages.folderId, folder.id), eq(messages.remoteId, item.id), notInArray(messages.id, movedSince(moveMark()))));
            changed += res.rowCount ?? 0;
            continue;
          }
          const existing = byRemoteId.get(item.id);
          if (existing) {
            const flags = graphFlags(item, existing.answered);
            const seen = flags.includes('\\Seen');
            const flagged = flags.includes('\\Flagged');
            const moved = existing.folderId !== folder.id;
            if (!moved && existing.seen === seen && existing.flagged === flagged) continue;
            // 在别处被移到这个文件夹（ImmutableId 不变），原地改写
            await db
              .update(messages)
              .set({ flags, seen, flagged, ...(moved ? { folderId: folder.id, uid: await nextUid(folder.id) } : {}) })
              .where(eq(messages.id, existing.id));
            changed++;
            continue;
          }

          const { data, overflow: truncated, total } = await downloads.next();
          // 邮件数据本身有问题时只跳过这一封；其他错误照常抛出，不推进同步进度，下次重试
          let row: Awaited<ReturnType<typeof ingestMessage>>;
          try {
            row = await ingestMessage({
              accountId: this.accountId,
              folderId: folder.id,
              uid: await nextUid(folder.id),
              remoteId: item.id,
              source: truncated ? data.subarray(0, TRUNCATED_BYTES) : data,
              flags: graphFlags(item),
              internalDate: item.receivedDateTime,
              size: total,
              truncated,
            });
          } catch (err) {
            if (!isMessageDataError(err)) throw err;
            console.warn(`[graph:${this.accountId}] ${folder.path} ${item.id} 邮件数据无法入库，已跳过：`, errorMessage(err));
            continue;
          }
          newInPage++;
          if (notify && row.inserted && !row.seen && isRecentMessage(row.date)) incoming.push(row);
          if (automate && row.inserted) await onNewMessage(row.id, row.date);
        }
      } finally {
        await downloads.settle();
      }
      if (newInPage) {
        added += newInPage;
        bus.publish(newMessagesEvent('graph', folder, newInPage, incoming));
      }
      url = page['@odata.nextLink'];
      deltaLink = page['@odata.deltaLink'] ?? deltaLink;
    }

    if (added) console.log(`[sync:${this.accountId}] ${folder.path}: 新增 ${added} 封，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
    const unread = await db.$count(messages, and(eq(messages.folderId, folder.id), eq(messages.seen, false)));
    await db
      .update(folders)
      .set({ deltaLink: deltaLink ?? (phase === 'reset' ? null : folder.deltaLink), unreadCount: unread, lastSyncAt: new Date() })
      .where(eq(folders.id, folder.id));
    // 未读数写好之后再通知前端
    if (changed) bus.publish({ type: 'messages.updated', accountId: this.accountId, folderId: folder.id });
  }
}
