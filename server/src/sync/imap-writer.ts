import { eq } from 'drizzle-orm';
import type { ImapFlow, MailboxObject } from 'imapflow';
import { db } from '../db/index.js';
import { accounts, type Folder } from '../db/schema.js';
import { accountCredentials } from '../services/oauth.js';
import { proxyUrlById } from '../services/proxy.js';
import { createImapClient } from './imap.js';
import { L } from '../i18n/index.js';

const IDLE_CLOSE_MS = 60_000;

/**
 * 写操作（标记、移动、APPEND）走独立的 IMAP 连接，不打断同步连接上的 IDLE 和增量同步。
 * 每个账户一条，按顺序执行，空闲 60 秒后断开。
 */
class AccountWriter {
  private client: ImapFlow | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly accountId: number) {}

  run<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      if (this.timer) clearTimeout(this.timer);
      try {
        return await fn(await this.connect());
      } catch (err) {
        // 连接状态未知时直接丢弃，下次重新连接
        this.client?.close();
        this.client = null;
        throw err;
      } finally {
        this.timer = setTimeout(() => void this.close(), IDLE_CLOSE_MS);
      }
    });
    this.queue = task.catch(() => {});
    return task;
  }

  private async connect(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    const account = await db.query.accounts.findFirst({ where: eq(accounts.id, this.accountId) });
    if (!account) throw new Error(L('账户不存在', 'Account not found'));
    const client = createImapClient({
      host: account.imapHost,
      port: account.imapPort,
      secure: account.imapSecure,
      username: account.username,
      ...(await accountCredentials(account)),
      proxy: await proxyUrlById(account.proxyId),
    });
    client.on('error', () => {});
    await client.connect();
    this.client = client;
    return client;
  }

  async close() {
    if (this.timer) clearTimeout(this.timer);
    const client = this.client;
    this.client = null;
    if (client) await client.logout().catch(() => client.close());
  }
}

const writers = new Map<number, AccountWriter>();

export function withImapWriter<T>(accountId: number, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  let w = writers.get(accountId);
  if (!w) writers.set(accountId, (w = new AccountWriter(accountId)));
  return w.run(fn);
}

/** UID 只在 UIDVALIDITY 不变时有效：服务器重建文件夹后，同一个 UID 可能是另一封邮件 */
export const sameUids = (folder: Pick<Folder, 'uidValidity'>, client: ImapFlow) =>
  folder.uidValidity === ((client.mailbox as MailboxObject | undefined)?.uidValidity ?? null);

/**
 * 打开文件夹，确认本地记录的 UID 仍然有效后执行 fn。
 * 文件夹已重建时不执行，返回 false；由调用方触发重新同步。
 */
export function withImapFolder(accountId: number, folder: Pick<Folder, 'path' | 'uidValidity'>, fn: (client: ImapFlow) => Promise<void>): Promise<boolean> {
  return withImapWriter(accountId, async (client) => {
    const selected = client.mailbox;
    const lock = await client.getMailboxLock(folder.path);
    try {
      // 上次操作后还选中着同一个文件夹时，getMailboxLock 不会重新打开，手上的 UIDVALIDITY 可能是旧的
      if (selected && client.mailbox === selected) await client.mailboxOpen(folder.path);
      if (!sameUids(folder, client)) return false;
      await fn(client);
      return true;
    } finally {
      lock.release();
    }
  });
}

export async function closeImapWriters() {
  await Promise.all([...writers.values()].map((w) => w.close()));
  writers.clear();
}
