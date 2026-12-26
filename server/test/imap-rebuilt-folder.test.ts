import assert from 'node:assert/strict';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { asc, eq } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import { setup, type Env } from './helpers.js';

// 服务器重建文件夹（UIDVALIDITY 变化）后，同一个 UID 可能是另一封邮件：旧 UID 不能再用来写服务器

let env: Env;
let trash: number;
const scope = { accountIds: null };
/** 服务器上每个文件夹现在的 UIDVALIDITY 和里面的 UID */
let server: Record<string, { uidValidity?: bigint; uids: number[] }>;
let writes: string[];
/** 服务器是否接受标记 */
let accept = true;
let opens: string[];

const inbox = () => env.messages.work.folderId;
const set = (id: number, patch: Partial<typeof env.schema.folders.$inferInsert>) => env.db.update(env.schema.folders).set(patch).where(eq(env.schema.folders.id, id));
const folder = async (id: number) => (await env.db.query.folders.findFirst({ where: eq(env.schema.folders.id, id) }))!;
const local = (id: number) => env.db.query.messages.findMany({ where: eq(env.schema.messages.folderId, id), orderBy: asc(env.schema.messages.uid) });
const raw = (id: string) => Buffer.from(`From: a@example.com\r\nMessage-ID: <${id}@example.com>\r\nDate: ${new Date().toUTCString()}\r\nSubject: ${id}\r\n\r\nhi`);

/** 替换 ImapFlow 的网络部分。和真的一样：已经选中的文件夹再次加锁时不会重新打开 */
function mockImap(t: TestContext) {
  const proto = ImapFlow.prototype as any;
  const open = (client: any, path: string) => {
    opens.push(path);
    client.mailbox = { path, exists: server[path]!.uids.length, uidValidity: server[path]!.uidValidity };
  };
  const write = (name: string, result: unknown) => async function (this: any, uids: number[]) {
    writes.push(`${name} ${this.mailbox.path}:${uids}`);
    return result;
  };
  t.mock.method(proto, 'connect', async function (this: any) { this.usable = true; });
  t.mock.method(proto, 'logout', async () => {});
  t.mock.method(proto, 'getMailboxLock', async function (this: any, path: string) {
    if (this.mailbox?.path !== path) open(this, path);
    return { release() {} };
  });
  t.mock.method(proto, 'mailboxOpen', async function (this: any, path: string) { open(this, path); });
  const flag = (name: string) => async function (this: any, uids: number[]) { await write(name, true).call(this, uids); return accept; };
  t.mock.method(proto, 'messageFlagsAdd', flag('flag'));
  t.mock.method(proto, 'messageFlagsRemove', flag('unflag'));
  t.mock.method(proto, 'messageMove', write('move', { uidMap: new Map([[1, 501], [2, 502]]) }));
  t.mock.method(proto, 'messageDelete', write('delete', true));
}

/** 同步用的连接；onFetch 在下载正文时调用 */
const syncClient = (path: string, onFetch = async () => {}) => ({
  get mailbox() { return { path, exists: server[path]!.uids.length, uidValidity: server[path]!.uidValidity, uidNext: Math.max(0, ...server[path]!.uids) + 1 }; },
  capabilities: new Map(),
  getMailboxLock: async () => ({ release() {} }),
  search: async () => server[path]!.uids,
  status: async () => ({}),
  fetchAll: async (range: number[] | string, query: { source?: unknown }) => {
    if (typeof range === 'string') return [];
    if (query.source) await onFetch();
    return range.map((uid) => ({ uid, size: 100, flags: new Set<string>(), source: raw(`${path}-${server[path]!.uidValidity}-${uid}`) }));
  },
}) as unknown as ImapFlow;
async function sync(id: number, onFetch?: () => Promise<void>) {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const f = await folder(id);
  await new AccountWorker(env.accounts.work.id)['syncFolder'](syncClient(f.path, onFetch), f, true);
}

/** 记录哪些邮箱被要求重新同步 */
async function watchResync(t: TestContext) {
  const { syncEngine } = await import('../src/sync/engine.js');
  const list: number[] = [];
  t.mock.method(syncEngine, 'resync', (id: number) => { list.push(id); });
  return list;
}

before(async () => {
  env = await setup();
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { accounts, folders } = env.schema;
  await env.db.update(accounts).set({ secretEnc: encryptSecret('x') }).where(eq(accounts.id, env.accounts.work.id));
  const [row] = await env.db.insert(folders).values({ accountId: env.accounts.work.id, path: 'Trash', name: 'Trash', specialUse: '\\Trash', syncEnabled: true }).returning();
  trash = row!.id;
});
after(async () => {
  // 写连接空闲 60 秒才会自己关，不关测试进程退不出
  await (await import('../src/sync/imap-writer.js')).closeImapWriters();
  await env?.close();
});
beforeEach(async () => {
  const { closeImapWriters } = await import('../src/sync/imap-writer.js');
  await closeImapWriters();
  for (const id of [inbox(), trash]) {
    await env.db.delete(env.schema.messages).where(eq(env.schema.messages.folderId, id));
    await set(id, { uidValidity: null, lastUid: 0, totalCount: 0, highestModseq: null });
  }
  server = { INBOX: { uidValidity: 1n, uids: [1, 2] }, Trash: { uidValidity: 1n, uids: [1, 2] } };
  writes = [];
  accept = true;
  opens = [];
  await sync(inbox());
  await sync(trash);
});

test('文件夹重建后，标记、移动、彻底删除都不碰服务器，本地不变，并触发重新同步', async (t) => {
  mockImap(t);
  const resynced = await watchResync(t);
  const { deleteMessages, moveMessages, setFlags } = await import('../src/services/actions.js');
  const [inInbox, inTrash] = [await local(inbox()), await local(trash)];
  const ids = (rows: typeof inInbox) => rows.map((m) => m.id);
  server.INBOX!.uidValidity = 2n;
  server.Trash!.uidValidity = 2n;

  for (const run of [
    () => setFlags(scope, ids(inInbox), { seen: true }),
    () => moveMessages(scope, ids(inInbox), 'trash'),
    () => deleteMessages(scope, ids(inTrash)),
  ])
    await assert.rejects(run(), (err: any) => err.status === 409 && /已重建/.test(err.message));
  assert.deepEqual(writes, []);
  assert.deepEqual([await local(inbox()), await local(trash)], [inInbox, inTrash]);
  assert.deepEqual(resynced, Array(3).fill(env.accounts.work.id));
});

test('没有重建时照常写回；一次操作里只跳过重建了的文件夹', async (t) => {
  mockImap(t);
  await watchResync(t);
  const { deleteMessages, setFlags } = await import('../src/services/actions.js');
  const [inInbox, inTrash] = [await local(inbox()), await local(trash)];
  assert.equal((await deleteMessages(scope, [inTrash[0]!.id])).deleted, 1);
  assert.deepEqual(writes.splice(0), ['delete Trash:1']);

  server.Trash!.uidValidity = 2n;
  await assert.rejects(setFlags(scope, [inInbox[0]!.id, inTrash[1]!.id], { seen: true }), /已重建/);
  assert.deepEqual(writes, ['flag INBOX:1']);
  assert.equal((await local(inbox()))[0]!.seen, true);
  assert.equal((await local(trash))[0]!.seen, false);
});

test('连接上次就选中着这个文件夹时，重新打开再核对', async (t) => {
  mockImap(t);
  await watchResync(t);
  const { deleteMessages } = await import('../src/services/actions.js');
  const [a, b] = await local(trash);
  await deleteMessages(scope, [a!.id]);
  server.Trash!.uidValidity = 2n;
  await assert.rejects(deleteMessages(scope, [b!.id]), /已重建/);
  assert.deepEqual([writes, opens], [['delete Trash:1'], ['Trash', 'Trash']]);
});

test('重新同步还在下载时，已经下载的新邮件可以正常操作；中断后不当成新邮件', async (t) => {
  mockImap(t);
  await watchResync(t);
  const { deleteMessages } = await import('../src/services/actions.js');
  // 分两批下载，第二批失败
  server.Trash = { uidValidity: 2n, uids: Array.from({ length: 30 }, (_, i) => i + 1) };
  let batches = 0;
  await assert.rejects(sync(trash, async () => { if (++batches === 2) throw new Error('连接断开'); }), /连接断开/);
  const partial = await local(trash);
  assert.ok(partial.length > 0 && partial.length < 30, String(partial.length));
  assert.ok(partial.every((m) => m.messageId!.includes('Trash-2-')), '旧邮件已清空');
  const f = await folder(trash);
  assert.deepEqual([f.uidValidity, f.lastUid, f.totalCount], [2n, 0, 30]);
  assert.equal((await deleteMessages(scope, [partial[0]!.id])).deleted, 1);

  // 接着补齐历史邮件，不进自动化流程
  const { jobs } = env.schema;
  await env.db.delete(jobs);
  await sync(trash);
  assert.equal((await local(trash)).length, 30);
  assert.equal(await env.db.$count(jobs, eq(jobs.type, 'process_message')), 0);
});

test('收件箱首次同步中断后，剩下的历史邮件不提醒、不执行规则', async () => {
  const { jobs } = env.schema;
  await env.db.delete(env.schema.messages).where(eq(env.schema.messages.folderId, inbox()));
  await set(inbox(), { uidValidity: null, lastUid: 0, totalCount: 0 });
  await env.db.delete(jobs);
  server.INBOX = { uidValidity: 1n, uids: Array.from({ length: 30 }, (_, i) => i + 1) };
  let batches = 0;
  await assert.rejects(sync(inbox(), async () => { if (++batches === 2) throw new Error('连接断开'); }), /连接断开/);
  await sync(inbox());
  assert.equal((await local(inbox())).length, 30);
  assert.equal(await env.db.$count(jobs, eq(jobs.type, 'process_message')), 0);
});

test('服务器拒绝修改已读、星标：本地不变并报错；不支持「已回复」时只在本地记录', async (t) => {
  mockImap(t);
  const { setFlags } = await import('../src/services/actions.js');
  const [m] = await local(inbox());
  accept = false;
  await assert.rejects(setFlags(scope, [m!.id], { seen: true }), (err: any) => err.status === 409 && /没有完成 1 封/.test(err.message));
  await assert.rejects(setFlags(scope, [m!.id], { flagged: true }), /没有完成 1 封/);
  assert.deepEqual((await local(inbox()))[0], m);
  await setFlags(scope, [m!.id], { answered: true });
  assert.equal((await local(inbox()))[0]!.answered, true);
});
