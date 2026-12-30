import { and, eq, gte, inArray, notInArray, sql } from 'drizzle-orm';
import type { FetchMessageObject, ImapFlow, MailboxLockObject, MailboxObject } from 'imapflow';
import { config, pollIntervalMsOf } from '../config.js';
import { db } from '../db/index.js';
import { accounts, folders, messages, type Folder, type RemovedMessage } from '../db/schema.js';
import { accountCredentials, isReauthRequired } from '../services/oauth.js';
import { proxyUrlById } from '../services/proxy.js';
import { bus, newMessagesEvent } from '../lib/events.js';
import { ingestBatch } from '../services/ingest.js';
import { removedIn, removeMissing } from '../services/removed-messages.js';
import { isRecentMessage } from '../services/pipeline.js';
import { movedSince, moveMark } from '../lib/moving.js';
import { followRenames, rebindFolder, scanFolder } from './rebind.js';
import { createImapClient, describeImapError, fillSpecialUse } from './imap.js';
import { arrivalPolicy, autoSyncFolders, type SyncPhase, isGmailAllMail, newFolderSync, refreshUnread, StatusReporter } from './status.js';
import { L } from '../i18n/index.js';
import { errorMessage } from '../lib/db-errors.js';

const BATCH = 25;
/** 一批邮件正文的下载字节上限；内存里最多同时有两批（正在入库的和预取的）。单封超过上限时独占一批 */
const BATCH_BYTES = 16 * 1024 * 1024;
/** 一次查询本地已有记录和邮件大小的 UID 数 */
const PLAN_WINDOW = 200;
/** 回溯期间多久检查一次收件箱有没有新邮件 */
const INBOX_PROBE_MS = 5_000;
const FLAG_CHUNK = 5_000;
const TRUNCATED_BYTES = 2 * 1024 * 1024;
const FLAG_WINDOW = 500;
/** Gmail 的归档搜索会带上自己发出的邮件，这里去掉 */
const ARCHIVED_QUERY = 'in:archive -in:sent';
/** 查询服务器之后移动过的邮件，查询结果对它们已经不准 */
const notMovedSince = (mark: number) => sql`${messages.id} <> ALL(${sql.param(movedSince(mark))}::int[])`;
// 垃圾邮件没有 IDLE 推送，每分钟用 STATUS 看一眼（验证码常被误判进垃圾邮件，不能等 pollInterval）
const JUNK_POLL_MS = 60_000;

type Arrival = ReturnType<typeof arrivalPolicy>;
type PlannedBatch = Arrival & { small: number[]; large: number[] };
type FetchedBatch = Arrival & { messages: Array<{ msg: FetchMessageObject; truncated: boolean }> };

/** 当前选中的文件夹。批次之间可以暂时让出连接去同步收件箱，再重新选中 */
class Selection {
  private lock: MailboxLockObject | null = null;
  mb!: MailboxObject;
  /** 让出期间服务器重建了文件夹（UIDVALIDITY 变化），手上的 UID 全部作废 */
  invalid = false;

  constructor(
    private readonly client: ImapFlow,
    private readonly path: string,
  ) {}

  async open() {
    this.lock = await this.client.getMailboxLock(this.path, { readOnly: true });
    this.mb = this.client.mailbox as MailboxObject;
    return this;
  }

  release() {
    this.lock?.release();
    this.lock = null;
  }

  async yieldFor(fn: () => Promise<unknown>) {
    const { uidValidity } = this.mb;
    this.release();
    await fn();
    await this.open();
    this.invalid = this.mb.uidValidity !== uidValidity;
    return !this.invalid;
  }
}

type SyncKind = 'none' | 'inbox' | 'all';
const rank: Record<SyncKind, number> = { none: 0, inbox: 1, all: 2 };

/**
 * 每个邮箱账户一个常驻 worker：
 * - 维持一条 IMAP 连接，选中 INBOX 后由 imapflow 自动 IDLE，收到 EXISTS 立即增量同步
 * - 垃圾邮件每分钟用 STATUS 检查一次，有新邮件和收件箱一样进入自动化流程
 * - 其他文件夹按 pollInterval 轮询；断线指数退避重连
 * - 同步连接全程以 EXAMINE（只读）打开文件夹；标记、移动、APPEND 等写操作走 imap-writer 的独立连接
 */
export class AccountWorker {
  private client: ImapFlow | null = null;
  private abort = new AbortController();
  private loopPromise: Promise<void> | null = null;
  private pending: SyncKind = 'none';
  private draining: Promise<void> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private junkTimer: NodeJS.Timeout | null = null;
  private wakeBackoff: (() => void) | null = null;
  private retryNow = false;
  private inboxPath = 'INBOX';
  /** 最近一次同步成功时用的连接 */
  private syncedClient: ImapFlow | null = null;
  /** 上次同步垃圾邮件时的 UIDNEXT，STATUS 返回的值变了才去同步 */
  private junkUidNext: number | undefined;
  /** 上次同步收件箱时的 UIDNEXT，回溯其他文件夹期间靠 STATUS 发现新邮件 */
  private inboxUidNext: number | undefined;
  /** 上次同步之后收件箱又有变化（推送或手动同步），回溯时要插队处理 */
  private inboxDirty = false;
  /** 让出连接同步收件箱时发现有邮件移走，下次收件箱同步要顺带看归档 */
  private archivedDue = false;
  private inboxProbeMs = INBOX_PROBE_MS;
  /** 上次查看收件箱的时间，跨文件夹累计：很多小文件夹连着回溯时也能按时检查 */
  private inboxCheckedAt = 0;
  /** 服务器有、本地没有，但不用补的 UID（早于同步范围，或数据有问题无法入库），按文件夹记录，免得每轮重查 */
  private skippedUids = new Map<number, Set<number>>();

  constructor(readonly accountId: number) {
    this.status = new StatusReporter(accountId);
  }

  start() {
    this.loopPromise = this.loop();
  }

  async stop() {
    this.abort.abort();
    this.clearTimers();
    const client = this.client;
    this.client = null;
    if (client) await client.logout().catch(() => client.close());
    await this.draining;
    await this.loopPromise?.catch(() => {});
  }

  private status: StatusReporter;

  requestSync(kind: Exclude<SyncKind, 'none'>) {
    if (rank[kind] > rank[this.pending]) this.pending = kind;
    if (kind === 'inbox') this.inboxDirty = true;
    if (this.wakeBackoff) {
      // 断线或出错后正在退避等待时，手动同步直接唤醒重连
      this.wakeBackoff();
      return;
    }
    if (!this.draining && this.client?.usable) {
      this.draining = this.drain().finally(() => (this.draining = null));
    } else if (!this.client?.usable) {
      // 刚出错准备进入退避时记下唤醒标记，避免错过 sleepBackoff
      this.retryNow = true;
    }
  }

  /** 退避等待；stop() 或手动点击「立即同步」时会提前唤醒 */
  private sleepBackoff(ms: number) {
    if (this.abort.signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        if (this.wakeBackoff === done) this.wakeBackoff = null;
        clearTimeout(t);
        this.abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.abort.signal.addEventListener('abort', done, { once: true });
      this.wakeBackoff = done;
    });
  }

  private clearTimers() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.junkTimer) clearInterval(this.junkTimer);
    this.pollTimer = this.junkTimer = null;
  }

  private setStatus(status: string, error: string | null = null) {
    return this.status.set(status, error);
  }

  private async loop() {
    let backoff = 0;
    while (!this.abort.signal.aborted) {
      this.retryNow = false;
      // 读写数据库也可能失败（数据库重启等），全部放在 try 里，出错后和断线一样退避重连
      try {
        const account = await db.query.accounts.findFirst({ where: eq(accounts.id, this.accountId) });
        if (!account || !account.enabled) {
          if (account) await this.setStatus('disabled');
          return;
        }
        this.syncDays = account.syncSinceDays;
        await this.setStatus('connecting');
        const client = createImapClient({
          host: account.imapHost,
          port: account.imapPort,
          secure: account.imapSecure,
          username: account.username,
          ...(await accountCredentials(account)),
          proxy: await proxyUrlById(account.proxyId),
        });
        this.client = client;
        // 取凭证、查代理期间可能已被 stop()：那时 this.client 还是空的，stop() 关不到这个连接，这里自己关掉退出，免得 stop() 一直等 close
        if (this.abort.signal.aborted) {
          client.close();
          this.client = null;
          return;
        }
        const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
        client.on('error', (err) => console.warn(`[sync:${this.accountId}] ${describeImapError(err)}`));
        client.on('exists', (ev) => {
          if (ev.path !== this.inboxPath) return;
          console.log(`[sync:${this.accountId}] 收到推送：${ev.path} ${ev.prevCount} -> ${ev.count}`);
          this.requestSync('inbox');
        });
        client.on('expunge', (ev) => {
          if (ev.path === this.inboxPath) this.requestSync('inbox');
        });
        client.on('flags', (ev) => {
          // 写库失败不用重试：下次同步会重新核对标记
          this.onFlags(ev.path, ev.uid, ev.flags).catch((err) => console.warn(`[sync:${this.accountId}] 更新标记失败: ${describeImapError(err)}`));
        });

        await client.connect();
        backoff = 0;
        this.retryNow = false;
        this.requestSync('all');
        this.pollTimer = setInterval(() => this.requestSync('all'), pollIntervalMsOf(account));
        this.junkTimer = setInterval(() => void this.pollJunk(), JUNK_POLL_MS);
        await closed;
        this.clearTimers();
        if (!this.abort.signal.aborted) await this.setStatus('connecting', L('连接已断开，正在重连', 'Connection lost; reconnecting'));
      } catch (err) {
        const message = describeImapError(err);
        console.warn(`[sync:${this.accountId}] ${message}`);
        this.clearTimers();
        this.client?.close();
        const saved = this.abort.signal.aborted || (await this.status.fail(message));
        if (isReauthRequired(err) && saved) {
          // 授权已彻底失效，退出重连循环等待重新授权（状态没写进数据库时再试一轮，否则界面上看不到原因）
          this.client = null;
          return;
        }
      }
      this.client = null;
      if (this.abort.signal.aborted) return;
      if (this.retryNow) {
        this.retryNow = false;
        continue;
      }
      backoff = Math.min(backoff ? backoff * 2 : 5_000, 5 * 60_000);
      await this.sleepBackoff(backoff);
    }
  }

  private async drain() {
    while (this.pending !== 'none' && this.client?.usable) {
      const client = this.client;
      const kind = this.pending;
      this.pending = 'none';
      try {
        await this.setStatus('syncing');
        if (kind === 'all') await this.syncAll();
        else await this.syncInbox();
        this.syncedClient = client;
        await this.setStatus('idle');
      } catch (err) {
        const message = describeImapError(err);
        console.warn(`[sync:${this.accountId}] 同步失败: ${message}`);
        // 有些服务端（如 QQ 邮箱）会定期断开长连接：同步成功过的连接断了直接重连，不算异常；
        // 还没同步成功就断开、或者重连失败，照常报错
        const dropped = this.syncedClient === client && ['NoConnection', 'EConnectionClosed'].includes((err as { code?: string }).code ?? '');
        if (!dropped) await this.status.fail(message);
        // 关闭连接交给 loop 重连，避免连接处于未知状态
        client.close();
        return;
      }
    }
  }

  private async syncAll() {
    const client = this.client!;
    // 收件箱平时一直选中着，getMailboxLock 不会重新打开它，服务器重建了也看不到新的 UIDVALIDITY
    if (client.mailbox && client.mailbox.path === this.inboxPath) await client.mailboxOpen(this.inboxPath, { readOnly: true });
    const list = await this.refreshFolders(client);
    // 收件箱排第一：新邮件最先到，之后回溯其他文件夹时插队同步收件箱只需做增量
    const enabled = list.filter((f) => f.syncEnabled).sort((a, b) => Number(b.path === this.inboxPath) - Number(a.path === this.inboxPath));
    for (const folder of enabled) {
      await this.syncFolder(client, folder, true);
    }
    await this.syncArchivedDue(client);
    await this.selectInbox(client);
  }

  private async syncInbox() {
    const client = this.client!;
    const inbox = await db.query.folders.findFirst({
      where: and(eq(folders.accountId, this.accountId), eq(folders.path, this.inboxPath)),
    });
    const removed = inbox?.syncEnabled ? await this.syncFolder(client, inbox, true) : 0;
    // 收件箱里少了邮件，可能是在别处归档了，不用等下一轮全量同步
    if (removed || this.archivedDue) await this.syncArchivedDue(client);
    const junk = await this.junkWithNewMail(client);
    if (junk) await this.syncFolder(client, junk, false);
    await this.selectInbox(client);
  }

  /** 标记要在同步之前清：同步归档期间也会让收件箱插队，那时又发现有邮件移走的话，接着再排一次，不用等下一轮 */
  private async syncArchivedDue(client: ImapFlow) {
    this.archivedDue = false;
    await this.syncArchived(client);
    if (this.archivedDue) this.requestSync('inbox');
  }

  /** 垃圾邮件有新邮件时才排一次收件箱同步（会顺带同步垃圾邮件），没变化不切换「同步中」 */
  private async pollJunk() {
    const client = this.client;
    if (!client?.usable || this.draining) return;
    try {
      if (await this.junkWithNewMail(client)) this.requestSync('inbox');
    } catch (err) {
      console.warn(`[sync:${this.accountId}] 检查垃圾邮件失败: ${describeImapError(err)}`);
    }
  }

  /** 用 STATUS 检查垃圾邮件文件夹的 UIDNEXT，变了就返回这个文件夹；首次回溯交给全量同步 */
  private async junkWithNewMail(client: ImapFlow): Promise<Folder | null> {
    const junk = await db.query.folders.findFirst({
      where: and(eq(folders.accountId, this.accountId), eq(folders.specialUse, '\\Junk')),
    });
    if (!junk?.syncEnabled || junk.lastUid === 0) return null;
    const st = await client.status(junk.path, { uidNext: true });
    return st && st.uidNext !== undefined && st.uidNext !== this.junkUidNext ? junk : null;
  }

  /** 让连接停在 INBOX 上，imapflow 空闲时会自动发 IDLE */
  private async selectInbox(client: ImapFlow) {
    const lock = await client.getMailboxLock(this.inboxPath, { readOnly: true });
    const exists = (client.mailbox as MailboxObject).exists;
    lock.release();
    // 选中其他文件夹期间收不到收件箱的推送，数量变了就再同步一次，不用等下一轮
    const inbox = await db.query.folders.findFirst({
      where: and(eq(folders.accountId, this.accountId), eq(folders.path, this.inboxPath)),
    });
    if (inbox?.syncEnabled && inbox.totalCount !== exists) this.requestSync('inbox');
  }

  private async refreshFolders(client: ImapFlow): Promise<Folder[]> {
    const listed = fillSpecialUse((await client.list()).filter((f) => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent')));
    const inbox = listed.find((f) => f.specialUse === '\\Inbox' || f.path.toUpperCase() === 'INBOX');
    if (inbox) this.inboxPath = inbox.path;

    await followRenames(client, this.accountId, listed);
    const auto = await autoSyncFolders(this.accountId);
    for (const f of listed) {
      await db
        .insert(folders)
        .values({
          accountId: this.accountId,
          path: f.path,
          name: f.name,
          delimiter: f.delimiter,
          specialUse: f.specialUse ?? null,
          ...newFolderSync('imap', f, auto),
        })
        .onConflictDoUpdate({
          target: [folders.accountId, folders.path],
          set: { name: f.name, delimiter: f.delimiter, specialUse: f.specialUse ?? null },
        });
    }
    const paths = listed.map((f) => f.path);
    if (paths.length) {
      await db.delete(folders).where(and(eq(folders.accountId, this.accountId), notInArray(folders.path, paths)));
    }
    return db.query.folders.findMany({ where: eq(folders.accountId, this.accountId) });
  }

  /** 返回这次删掉的本地邮件数（服务器上已删除或移走的） */
  private async syncFolder(client: ImapFlow, folder: Folder, reconcile: boolean): Promise<number> {
    let removed = 0;
    const sel = await new Selection(client, folder.path).open();
    try {
      let mb = sel.mb;
      // 必须在下载之前记下：下载期间服务器上的标记还会变，记结束时的值会漏掉这些变化
      const highestModseq = mb.highestModseq ?? null;
      const isInbox = folder.path === this.inboxPath;
      if (isInbox) {
        this.inboxCheckedAt = Date.now();
        this.inboxDirty = false;
        this.inboxUidNext = mb.uidNext;
      }
      let lastUid = folder.lastUid;
      let modseq = folder.highestModseq;

      // 空邮箱完成首次同步时没有 UID。非空邮箱的零游标可能是中断或扩大同步范围后的回溯。
      let phase: SyncPhase = 'initial';
      if (folder.uidValidity === mb.uidValidity) {
        if (lastUid !== 0 || folder.totalCount === 0) phase = 'incremental';
      } else if (folder.uidValidity !== null) {
        phase = 'reset';
        lastUid = 0;
        modseq = null;
      }
      await this.adoptUids(client, folder, mb);

      let maxUid = lastUid;
      if (mb.exists > 0) {
        // 搜索前记下边界，避免下载期间新到的邮件被跳过。
        const uidNext = mb.uidNext;
        let uids: number[] = [];
        if (lastUid === 0) {
          const query = this.syncDays === 0 ? { all: true } : { since: new Date(Date.now() - this.syncDays * 86400_000) };
          const result = await client.search(query, { uid: true });
          if (!result) throw new Error(L('首次同步搜索失败', 'Initial sync search failed'));
          uids = result;
        } else {
          // 不能用 mb.uidNext 判断：邮箱保持选中时它不会随 EXISTS 更新
          uids = ((await client.search({ uid: `${lastUid + 1}:*` }, { uid: true })) as number[] | false) || [];
          uids = uids.filter((u) => u > lastUid);
        }
        const started = Date.now();
        // 重建时认出、但要重新下载的邮件，沿用原来的 ID
        const before = phase === 'incremental' ? undefined : await removedIn(folder.id);
        const done = await this.downloadNew(client, sel, folder, uids, phase, Math.max(lastUid, (uidNext ?? 1) - 1), before);
        if (sel.invalid) {
          this.requestSync('all');
          return removed;
        }
        mb = sel.mb;
        // 中途被停止时不推进 lastUid，下次从头补齐（已入库的会跳过）
        if (done) {
          for (const u of uids) if (u > maxUid) maxUid = u;
          // 即使所有邮件都早于同步窗口，下次也应从本轮回溯的边界开始增量同步。
          if (lastUid === 0 && uidNext) maxUid = Math.max(maxUid, uidNext - 1);
        }
        if (uids.length) {
          const secs = ((Date.now() - started) / 1000).toFixed(1);
          console.log(`[sync:${this.accountId}] ${folder.path}: ${uids.length} 封待同步，${done ? '完成' : '已中断'}，用时 ${secs}s`);
        }
      }

      const hasLocal = await db.$count(messages, eq(messages.folderId, folder.id));
      if (hasLocal) await this.syncFlags(client, folder, mb, modseq);
      // 本地已经空了也要核对：可能是服务器漏报了整个文件夹
      if (reconcile) {
        removed = await this.reconcile(client, folder, maxUid, sel);
        // 补下载期间可能让出过连接，和上面的下载一样要重新确认文件夹
        if (sel.invalid) {
          this.requestSync('all');
          return removed;
        }
        mb = sel.mb;
      }
      if (hasLocal && isGmailAllMail(folder)) await this.markArchived(client, folder);

      const unread = await db.$count(messages, and(eq(messages.folderId, folder.id), eq(messages.seen, false)));
      await db
        .update(folders)
        .set({
          uidValidity: mb.uidValidity,
          lastUid: maxUid,
          highestModseq,
          totalCount: mb.exists,
          unreadCount: unread,
          lastSyncAt: new Date(),
        })
        .where(eq(folders.id, folder.id));
      // 刚选中的文件夹 uidNext 是准的
      if (folder.specialUse === '\\Junk') this.junkUidNext = mb.uidNext;
      return removed;
    } finally {
      sel.release();
    }
  }

  /**
   * 下载之前就记下 UIDVALIDITY，写操作靠它确认本地的 UID 还对得上（见 withImapFolder）。
   * 服务器重建了文件夹时，还在服务器上的邮件换上新 UID，其余清掉（见 rebindFolder），旧 UID 不会配上新的 UIDVALIDITY。
   * 同时记下服务器上的邮件数：lastUid 为 0 而邮件数不为 0，表示首次同步还没完成
   */
  private async adoptUids(client: ImapFlow, folder: Folder, mb: MailboxObject) {
    if (folder.uidValidity === mb.uidValidity) return;
    const state = { uidValidity: mb.uidValidity, totalCount: mb.exists };
    if (folder.uidValidity === null) {
      await db.update(folders).set(state).where(eq(folders.id, folder.id));
      return;
    }
    const local = await db.$count(messages, eq(messages.folderId, folder.id));
    const server = local && mb.exists ? await scanFolder(client) : [];
    if (!server) throw new Error(L('文件夹重建后搜索失败', 'Search failed after the folder was rebuilt'));
    const kept = await rebindFolder(folder, server, { ...state, lastUid: 0, highestModseq: null });
    this.skippedUids.delete(folder.id);
    await this.applyFlags(folder.id, server);
    console.log(`[sync:${this.accountId}] ${folder.path}: 文件夹重建或改名过，本地 ${local} 封中直接保留 ${kept} 封`);
    bus.publish({ type: 'messages.updated', accountId: this.accountId, folderId: folder.id });
  }

  /**
   * Gmail 只同步已归档的邮件，不下载整个「所有邮件」。邮件归档时在「所有邮件」里 UID 不变，按 UID 增量发现不了，
   * 所以每次都向服务器搜索。不改 lastUid，以后开启整个文件夹的同步时照常从头补齐
   */
  private async syncArchived(client: ImapFlow) {
    const list = await db.query.folders.findMany({ where: and(eq(folders.accountId, this.accountId), eq(folders.syncArchived, true)) });
    // 整个文件夹已经在同步时，由 syncFolder 标记
    const folder = list.find((f) => !f.syncEnabled && isGmailAllMail(f));
    if (!folder || !client.capabilities.has('X-GM-EXT-1')) return;
    const sel = await new Selection(client, folder.path).open();
    try {
      let mb = sel.mb;
      const highestModseq = mb.highestModseq ?? null;
      const rebuilt = folder.uidValidity !== null && folder.uidValidity !== mb.uidValidity;
      await this.adoptUids(client, folder, mb);

      const since = this.syncDays === 0 ? {} : { since: new Date(Date.now() - this.syncDays * 86400_000) };
      const uids = await client.search({ gmraw: ARCHIVED_QUERY, ...since }, { uid: true });
      if (!uids) {
        console.warn(`[sync:${this.accountId}] ${folder.path}: 服务器拒绝搜索，跳过本次归档邮件同步`);
        return;
      }
      const local = await db.select({ uid: messages.uid }).from(messages).where(eq(messages.folderId, folder.id));
      const have = new Set(local.map((r) => r.uid));
      const missing = uids.filter((u) => !have.has(u));
      if (!(await this.downloadNew(client, sel, folder, missing, 'incremental', 0, rebuilt ? await removedIn(folder.id) : undefined))) return;
      mb = sel.mb;

      if (have.size && !rebuilt) await this.syncFlags(client, folder, mb, folder.highestModseq);
      await this.markArchived(client, folder);
      await db
        .update(folders)
        .set({
          uidValidity: mb.uidValidity,
          highestModseq,
          totalCount: mb.exists,
          lastSyncAt: new Date(),
        })
        .where(eq(folders.id, folder.id));
      await refreshUnread([folder.id]);
    } finally {
      sel.release();
    }
  }

  /** 按服务器的搜索结果更新归档标记。只同步已归档的邮件时，移回收件箱或删除的直接去掉本地这份 */
  private async markArchived(client: ImapFlow, folder: Folder) {
    const [{ min } = { min: null }] = await db
      .select({ min: sql<number | null>`min(${messages.uid})` })
      .from(messages)
      .where(eq(messages.folderId, folder.id));
    if (min === null || !client.capabilities.has('X-GM-EXT-1')) return;
    // 不限时间范围：同步过的邮件变旧以后仍然是已归档
    const mark = moveMark();
    const uids = await client.search({ uid: `${min}:*`, gmraw: ARCHIVED_QUERY }, { uid: true });
    // 服务器拒绝搜索不代表没有已归档的邮件，保持现状
    if (!uids) return;
    const inFolder = eq(messages.folderId, folder.id);
    const isArchived = sql`${messages.uid} = ANY(${sql.param(uids)}::bigint[])`;
    const added = await db.update(messages).set({ archived: true }).where(and(inFolder, eq(messages.archived, false), isArchived));
    const gone = and(inFolder, eq(messages.archived, true), sql`NOT ${isArchived}`);
    const dropped = folder.syncEnabled ? await db.update(messages).set({ archived: false }).where(gone) : await db.delete(messages).where(and(gone, notMovedSince(mark)));
    if (added.rowCount || dropped.rowCount) bus.publish({ type: 'messages.updated', accountId: this.accountId, folderId: folder.id });
  }

  private syncDays = 90;

  /**
   * 新邮件从新到旧分批下载，首次回溯时最新邮件最先可见；已入库的 UID 会跳过，中断后可续传。
   * 当前批次入库时预取下一批（同一时刻只有一个下载在进行，入库不发 IMAP 命令）；
   * 批次之间让收件箱的新邮件插队。收件箱自己回溯时新到的 UID 会追加进 uids。
   * removed 是之前移除过、现在重新出现的邮件，沿用原来的 ID 恢复。
   * 返回 false 表示被停止或文件夹已失效，调用方不能推进游标
   */
  private async downloadNew(client: ImapFlow, sel: Selection, folder: Folder, uids: number[], phase: SyncPhase, known: number, removed?: Map<number, RemovedMessage>): Promise<boolean> {
    if (!uids.length) return true;
    const arrival = arrivalPolicy('imap', folder, phase);
    const sorted = [...uids].sort((a, b) => b - a);
    let top = Math.max(known, sorted[0]!);
    let offset = 0;
    /** 回溯期间新到的收件箱邮件：排在剩下的历史邮件前面，按增量邮件提醒和自动化 */
    let urgent: number[] = [];
    let planned: PlannedBatch[] = [];

    const prefetch = async (): Promise<FetchedBatch | null> => {
      for (;;) {
        if (this.abort.signal.aborted) return null;
        if (urgent.length) {
          const first = urgent.splice(0, PLAN_WINDOW);
          planned = [...(await this.planBatches(client, folder, first, arrivalPolicy('imap', folder, 'incremental'))), ...planned];
        }
        const batch = planned.shift();
        if (batch) return this.fetchBatch(client, batch);
        if (offset >= sorted.length) return null;
        planned = await this.planBatches(client, folder, sorted.slice(offset, (offset += PLAN_WINDOW)), arrival);
      }
    };
    const start = () => {
      const p = prefetch();
      // 错误在 await 时抛出；这里只是避免预取比当前批次先失败时成为未处理的拒绝
      p.catch(() => {});
      return p;
    };

    let next: Promise<FetchedBatch | null> | null = start();
    try {
      for (;;) {
        const current: FetchedBatch | null = await next!;
        next = null;
        if (this.abort.signal.aborted) return false;
        if (!current) return true;

        // 这里没有在途的 IMAP 命令，可以查收件箱
        if (this.inboxDirty || Date.now() - this.inboxCheckedAt >= this.inboxProbeMs) {
          this.inboxCheckedAt = Date.now();
          if (folder.path === this.inboxPath) {
            this.inboxDirty = false;
            const found = (await client.search({ uid: `${top + 1}:*` }, { uid: true })) || [];
            const fresh = found.filter((u) => u > top).sort((a, b) => b - a);
            if (fresh.length) {
              top = fresh[0]!;
              urgent.push(...fresh);
              for (const u of fresh) uids.push(u);
            }
          } else if (!(await this.letInboxThrough(client, sel))) {
            return false;
          }
        }

        next = start();
        await this.ingestFetched(client, folder, current, removed);
      }
    } finally {
      // 放锁之前等在途的下载结束
      await next?.catch(() => {});
    }
  }

  /** 回溯其他文件夹时，收件箱有新邮件就先同步收件箱。返回 false 表示原文件夹已失效 */
  private async letInboxThrough(client: ImapFlow, sel: Selection): Promise<boolean> {
    const inbox = await db.query.folders.findFirst({
      where: and(eq(folders.accountId, this.accountId), eq(folders.path, this.inboxPath)),
    });
    // 首次同步还没完成的收件箱不在这里做回溯
    if (!inbox?.syncEnabled || inbox.uidValidity === null || (inbox.lastUid === 0 && inbox.totalCount > 0)) return true;
    if (!this.inboxDirty) {
      const st = await client.status(inbox.path, { uidNext: true });
      if (!st || st.uidNext === undefined || st.uidNext === this.inboxUidNext) return true;
    }
    return sel.yieldFor(async () => {
      if (await this.syncFolder(client, inbox, true)) this.archivedDue = true;
    });
  }

  /** 跳过已入库的 UID，按邮件大小分批：每批不超过 BATCH 封和 BATCH_BYTES 字节 */
  private async planBatches(client: ImapFlow, folder: Folder, uids: number[], arrival: Arrival): Promise<PlannedBatch[]> {
    const existing = await db
      .select({ uid: messages.uid })
      .from(messages)
      .where(and(eq(messages.folderId, folder.id), inArray(messages.uid, uids)));
    const have = new Set(existing.map((r) => r.uid));
    const missing = uids.filter((u) => !have.has(u));
    if (!missing.length) return [];

    const meta = await client.fetchAll(missing, { uid: true, size: true }, { uid: true });
    const sizes = new Map(meta.map((m) => [m.uid, m.size ?? 0]));
    const out: PlannedBatch[] = [];
    let bytes = 0;
    let count = 0;
    // 按从新到旧的顺序装批；服务器上已经不存在的 UID 不在 meta 里
    for (const uid of missing) {
      const size = sizes.get(uid);
      if (size === undefined) continue;
      const large = size > config.maxMessageBytes;
      const cost = large ? TRUNCATED_BYTES : size;
      if (!count || count >= BATCH || bytes + cost > BATCH_BYTES) {
        out.push({ ...arrival, small: [], large: [] });
        bytes = count = 0;
      }
      out[out.length - 1]![large ? 'large' : 'small'].push(uid);
      bytes += cost;
      count++;
    }
    return out;
  }

  private async fetchBatch(client: ImapFlow, { small, large, notify, automate }: PlannedBatch): Promise<FetchedBatch> {
    // 注意：不能在 fetch 迭代过程中发其他 IMAP 命令，所以先收集再入库
    const fetched: FetchedBatch['messages'] = [];
    const query = { uid: true, flags: true, internalDate: true, size: true, threadId: true };
    if (small.length) {
      for (const msg of await client.fetchAll(small, { ...query, source: true }, { uid: true }))
        fetched.push({ msg, truncated: false });
    }
    if (large.length) {
      for (const msg of await client.fetchAll(large, { ...query, source: { maxLength: TRUNCATED_BYTES } }, { uid: true }))
        fetched.push({ msg, truncated: true });
    }
    return { messages: fetched, notify, automate };
  }

  private async ingestFetched(client: ImapFlow, folder: Folder, batch: FetchedBatch, removed?: Map<number, RemovedMessage>) {
    const gmail = client.capabilities.has('X-GM-EXT-1');
    const inputs = batch.messages.flatMap(({ msg, truncated }) =>
      msg.source
        ? [{
            accountId: this.accountId,
            folderId: folder.id,
            uid: msg.uid,
            source: msg.source,
            flags: msg.flags ?? new Set<string>(),
            internalDate: msg.internalDate,
            size: msg.size,
            truncated,
            gmThreadId: gmail ? msg.threadId : undefined,
            removed: removed?.get(msg.uid),
          }]
        : [],
    );
    // 邮件数据本身有问题（重试也会失败）时只跳过这一封，否则后面的新邮件永远进不来；
    // 其他错误（数据库断开、磁盘写满等）照常抛出，中断本次同步、不推进 lastUid，下次重试
    const rows = await ingestBatch(inputs, {
      enqueueIf: batch.automate ? isRecentMessage : undefined,
      onSkip: (input, err) => {
        console.warn(`[sync:${this.accountId}] ${folder.path} uid=${input.uid} 邮件数据无法入库，已跳过：`, errorMessage(err));
        this.skip(folder.id, [input.uid]);
      },
    });
    const incoming = rows.flatMap((row) => (row && batch.notify && row.inserted && !row.reappeared && !row.seen && isRecentMessage(row.date) ? [row] : []));
    bus.publish(newMessagesEvent('imap', folder, batch.messages.length, incoming));
  }

  private async syncFlags(client: ImapFlow, folder: Folder, mb: MailboxObject, modseq: bigint | null) {
    let changed: FetchMessageObject[] = [];
    if (mb.highestModseq && modseq) {
      if (mb.highestModseq === modseq) return;
      changed = await client.fetchAll('1:*', { uid: true, flags: true }, { uid: true, changedSince: modseq });
    } else if (mb.exists > 0) {
      // 不支持 CONDSTORE：只刷新最近 N 封的标记
      changed = await client.fetchAll(`${Math.max(1, mb.exists - FLAG_WINDOW + 1)}:*`, { uid: true, flags: true });
    }
    const updated = await this.applyFlags(folder.id, changed);
    if (updated) {
      await refreshUnread([folder.id]);
      bus.publish({ type: 'messages.updated', accountId: this.accountId, folderId: folder.id });
    }
  }

  /** 一条语句批量更新标记，只改已读、星标、已回复有变化的行，返回更新的行数 */
  private async applyFlags(folderId: number, changes: Array<{ uid: number; flags?: Set<string> }>): Promise<number> {
    const byUid = new Map<number, { uid: number; flags: string[]; seen: boolean; flagged: boolean; answered: boolean }>();
    for (const { uid, flags } of changes) {
      if (!flags) continue;
      byUid.set(uid, { uid, flags: [...flags], seen: flags.has('\\Seen'), flagged: flags.has('\\Flagged'), answered: flags.has('\\Answered') });
    }
    const rows = [...byUid.values()];
    let updated = 0;
    for (let i = 0; i < rows.length; i += FLAG_CHUNK) {
      const res = await db.execute(sql`
        UPDATE messages m SET flags = v.flags, seen = v.seen, flagged = v.flagged, answered = v.answered
        FROM jsonb_to_recordset(${JSON.stringify(rows.slice(i, i + FLAG_CHUNK))}::jsonb)
          AS v(uid bigint, flags text[], seen boolean, flagged boolean, answered boolean)
        WHERE m.folder_id = ${folderId} AND m.uid = v.uid
          AND (m.seen <> v.seen OR m.flagged <> v.flagged OR m.answered <> v.answered)
      `);
      updated += res.rowCount ?? 0;
    }
    return updated;
  }

  private async onFlags(path: string, uid: number | undefined, flags: Set<string>) {
    if (!uid) return;
    const folder = await db.query.folders.findFirst({
      where: and(eq(folders.accountId, this.accountId), eq(folders.path, path)),
    });
    // 在别的客户端读了邮件，服务器实时推送过来：未读数要跟着变
    if (folder && (await this.applyFlags(folder.id, [{ uid, flags }]))) {
      await refreshUnread([folder.id]);
      bus.publish({ type: 'messages.updated', accountId: this.accountId, folderId: folder.id });
    }
  }

  private skip(folderId: number, uids: number[]) {
    const set = this.skippedUids.get(folderId) ?? new Set();
    for (const u of uids) set.add(u);
    this.skippedUids.set(folderId, set);
  }

  /**
   * 和服务器核对 lastUid 以内的邮件，返回移除的数量：
   * - 本地有、服务器没有的，视为已删除或移走
   * - 服务器有、本地没有的，补下载。服务器会暂时漏报邮件，增量同步只看新的 UID，不补就再也不会回来
   */
  private async reconcile(client: ImapFlow, folder: Folder, lastUid: number, sel: Selection): Promise<number> {
    const [{ min } = { min: null }] = await db
      .select({ min: sql<number | null>`min(${messages.uid})` })
      .from(messages)
      .where(eq(messages.folderId, folder.id));
    const before = await removedIn(folder.id);
    if (min === null && !before.size) return 0;
    const from = [...before.keys()].reduce((a, b) => Math.min(a, b), min === null ? Infinity : Number(min));
    const mark = moveMark();
    const serverUids = await client.search({ uid: `${from}:*` }, { uid: true });
    // 服务器拒绝搜索（NO / BAD）时 imapflow 返回 false，不代表文件夹是空的
    if (!serverUids) {
      console.warn(`[sync:${this.accountId}] ${folder.path}: 服务器拒绝搜索，跳过本次核对`);
      return 0;
    }
    const removed = await removeMissing(
      and(
        eq(messages.folderId, folder.id),
        gte(messages.uid, from),
        // 以单个数组参数传入，避免 UID 很多时超出 PG 参数上限
        sql`${messages.uid} <> ALL(${sql.param(serverUids)}::bigint[])`,
        notMovedSince(mark),
      )!,
    );
    if (removed) {
      console.log(`[sync:${this.accountId}] ${folder.path}: 服务器上少了 ${removed} 封，已从本地移除`);
      bus.publish({ type: 'messages.updated', accountId: this.accountId, folderId: folder.id });
    }
    await this.refill(client, sel, folder, serverUids.filter((u) => u >= from && u <= lastUid), lastUid, before);
    return removed;
  }

  /** 补下载服务器有、本地没有的邮件。之前移除过的直接补，其余的只补同步范围内的 */
  private async refill(client: ImapFlow, sel: Selection, folder: Folder, serverUids: number[], lastUid: number, before: Map<number, RemovedMessage>) {
    const local = await db.select({ uid: messages.uid }).from(messages).where(eq(messages.folderId, folder.id));
    const have = new Set(local.map((r) => r.uid));
    const skipped = this.skippedUids.get(folder.id);
    const missing = serverUids.filter((u) => !have.has(u) && !skipped?.has(u));
    if (!missing.length) return;
    let uids = missing;
    const unknown = missing.filter((u) => !before.has(u));
    if (unknown.length && this.syncDays !== 0) {
      const range = `${unknown.reduce((a, b) => Math.min(a, b))}:${unknown.reduce((a, b) => Math.max(a, b))}`;
      const recent = await client.search({ uid: range, since: new Date(Date.now() - this.syncDays * 86400_000) }, { uid: true });
      const inRange = new Set(recent || []);
      // 搜索被拒绝时留到下一轮
      if (recent) this.skip(folder.id, unknown.filter((u) => !inRange.has(u)));
      uids = missing.filter((u) => before.has(u) || inRange.has(u));
    }
    if (!uids.length) return;
    console.log(`[sync:${this.accountId}] ${folder.path}: 补下载 ${uids.length} 封本地缺少的邮件`);
    await this.downloadNew(client, sel, folder, uids, 'incremental', lastUid, before);
  }
}
