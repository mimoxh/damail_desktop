import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, folders, type Account, type Folder } from '../db/schema.js';
import { errorMessage, loggableError } from '../lib/db-errors.js';
import { bus, isInbox, type MailProtocol } from '../lib/events.js';
import { emitEvent } from '../services/notify.js';
import { L } from '../i18n/index.js';

export type SyncPhase = 'initial' | 'incremental' | 'reset';

/** Graph 重建游标保留本地邮件，可对新入库的邮件执行自动化。IMAP 重建会清空本地缓存。 */
export function arrivalPolicy(protocol: MailProtocol, folder: Pick<Folder, 'path' | 'specialUse'>, phase: SyncPhase) {
  const inbox = isInbox(protocol, folder);
  const processNew = phase === 'incremental' || (protocol === 'graph' && phase === 'reset');
  return {
    notify: phase === 'incremental' && inbox,
    automate: processNew && (inbox || folder.specialUse === '\\Junk'),
  };
}

// 新发现的文件夹默认同步这几类，其他文件夹由用户在「同步文件夹」里开启；已有文件夹保留用户的设置
const DEFAULT_SYNCED = ['\\Inbox', '\\Sent', '\\Drafts', '\\Junk', '\\Trash'];

export function isDefaultSynced(protocol: MailProtocol, path: string, specialUse?: string | null) {
  return (protocol === 'imap' && path.toUpperCase() === 'INBOX') || DEFAULT_SYNCED.includes(specialUse ?? '');
}

/**
 * 汇总文件夹里的邮件都是其他文件夹里的副本，批量开启和自动同步时跳过。
 * Gmail 的「重要」没有识别出用途，但 [Gmail] 下面除了系统文件夹只有它。与 api/admin.ts 的 isAggregate 一致
 */
export function isAggregateFolder(folder: { path: string; specialUse?: string | null }) {
  return folder.specialUse ? ['\\All', '\\Flagged'].includes(folder.specialUse) : /^\[(Gmail|Google Mail)\]\//.test(folder.path);
}

/** 新发现的文件夹要不要同步。auto 是邮箱的「自动同步所有文件夹」 */
export function newFolderSync(protocol: MailProtocol, folder: { path: string; specialUse?: string | null }, auto: boolean) {
  return {
    syncEnabled: isDefaultSynced(protocol, folder.path, folder.specialUse) || (auto && !isAggregateFolder(folder)),
    // Gmail 没有归档文件夹，已归档的邮件要单独开启
    syncArchived: auto && isGmailAllMail(folder),
  };
}

/** 发现文件夹时读最新的设置：同步任务里的账户信息可能是开关打开之前读的 */
export async function autoSyncFolders(accountId: number) {
  const row = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId), columns: { autoSyncFolders: true } });
  return row?.autoSyncFolders ?? false;
}

/** Gmail 的「所有邮件」：Gmail 归档只是去掉收件箱标签，归档的邮件都在这里 */
export function isGmailAllMail(folder: { path: string; specialUse?: string | null }) {
  return folder.specialUse === '\\All' && /^\[(Gmail|Google Mail)\]\//.test(folder.path);
}

/** 同一账户两次异常通知的最短间隔：失败与恢复来回切换时不刷屏 */
export const ERROR_ALERT_COOLDOWN_MS = 60 * 60_000;

/** 账户连接状态：写库并推送给前端，刚进入异常时发通知 */
export class StatusReporter {
  last = '';
  /** 本轮异常已经通知过：重试时会经过 connecting / syncing，不能只看上一个状态，同步成功后才清除 */
  private alerted = false;
  lastAlertAt = 0;

  constructor(private readonly accountId: number) {}

  async set(status: string, error: string | null = null) {
    if (status === 'idle' || status === 'disabled') this.alerted = false;
    if (status === 'error' && !this.alerted && Date.now() - this.lastAlertAt >= ERROR_ALERT_COOLDOWN_MS) {
      // 先占位再查库，并发的两次 set('error') 也只发一条
      const lastAlertAt = this.lastAlertAt;
      this.alerted = true;
      this.lastAlertAt = Date.now();
      const acc = await db.query.accounts.findFirst({ where: eq(accounts.id, this.accountId) }).catch((err) => {
        // 通知没发出去，不能占着冷却时间
        this.alerted = false;
        this.lastAlertAt = lastAlertAt;
        throw err;
      });
      void emitEvent('account.error', {
        title: L(`邮箱连接异常：${acc?.email ?? this.accountId}`, `Mailbox connection problem: ${acc?.email ?? this.accountId}`),
        body: error ?? L('未知错误', 'Unknown error'),
        data: { accountId: this.accountId, error },
      }).catch((err) => console.error('[notify]', loggableError(err)));
    }
    this.last = status;
    const patch: Partial<Account> = { status, lastError: error };
    if (status === 'idle') patch.lastSyncAt = new Date();
    await db.update(accounts).set(patch).where(eq(accounts.id, this.accountId));
    bus.publish({ type: 'account.status', accountId: this.accountId, status, error });
  }

  /** 同步出错后写异常状态。数据库断开时也会走到这里，写不进去只记日志，返回是否写成功 */
  async fail(message: string): Promise<boolean> {
    try {
      await this.set('error', message);
      return true;
    } catch (err) {
      console.warn(`[sync:${this.accountId}] 写入同步状态失败：`, errorMessage(err));
      return false;
    }
  }
}

/** 给没有 UID 的 Graph 邮件分配本地 UID：按文件夹原子递增，同步和移动同时进行也不会撞号 */
export async function nextUid(folderId: number): Promise<number> {
  const [row] = await db
    .update(folders)
    .set({ lastUid: sql`${folders.lastUid} + 1` })
    .where(eq(folders.id, folderId))
    .returning({ uid: folders.lastUid });
  if (!row) throw new Error(L('文件夹不存在', 'Folder not found'));
  return row.uid;
}

/** 按本地邮件重算文件夹未读数（侧边栏显示的数字） */
export async function refreshUnread(folderIds: number[]) {
  if (!folderIds.length) return;
  await db
    .update(folders)
    .set({
      unreadCount: sql`(SELECT count(*) FROM messages m WHERE m.folder_id = "folders"."id" AND NOT m.seen)::int`,
    })
    .where(inArray(folders.id, folderIds));
}
