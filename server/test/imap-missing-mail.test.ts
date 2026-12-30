import assert from 'node:assert/strict';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import { bus, type HubEvent } from '../src/lib/events.js';
import { setup, type Env } from './helpers.js';

// 服务器会暂时漏报邮件（QQ 邮箱）：漏报期间搜索和下载都看不到，之后以原来的 UID 重新出现

let env: Env;
let worker: InstanceType<(typeof import('../src/sync/account-worker.js'))['AccountWorker']>;
const DAY = 86400_000;
const scope = { accountIds: null };

type Mail = { uid: number; days?: number; broken?: boolean };
let server: Mail[];
let hidden: Set<number>;
let fetched: number[];
let windowSearches = 0;
let refuseWindow = false;
const mailbox = { exists: 0, uidValidity: 1n, uidNext: undefined as number | undefined };
const visible = () => server.filter((m) => !hidden.has(m.uid));
const client = {
  mailbox,
  capabilities: new Map(),
  getMailboxLock: async () => ({ release() {} }),
  search: async (q: { uid?: string; since?: Date }) => {
    if (q.since && q.uid) {
      windowSearches++;
      if (refuseWindow) return false;
    }
    const [from, to] = q.uid ? q.uid.split(':') : ['0', '*'];
    return visible()
      .filter((m) => m.uid >= Number(from) && (to === '*' || m.uid <= Number(to)) && (!q.since || Date.now() - (m.days ?? 0) * DAY >= q.since.getTime()))
      .map((m) => m.uid);
  },
  fetchAll: async (range: number[] | string, query: { source?: unknown }) => {
    if (typeof range === 'string') return [];
    const list = visible().filter((m) => range.includes(m.uid));
    if (query.source) fetched.push(...list.map((m) => m.uid));
    return list.map((m) => ({
      uid: m.uid,
      flags: new Set<string>(),
      // 超出整数范围，数据库会拒绝
      size: m.broken ? 3e9 : 100,
      source: Buffer.from(`From: a@example.com\r\nMessage-ID: <m-${m.uid}@example.com>\r\nDate: ${new Date(Date.now() - (m.days ?? 0) * DAY).toUTCString()}\r\nSubject: m ${m.uid}\r\n\r\nhi`),
    }));
  },
};

const inbox = () => env.messages.work.folderId;
const folder = async () => (await env.db.query.folders.findFirst({ where: eq(env.schema.folders.id, inbox()) }))!;
const local = async () => (await env.db.query.messages.findMany({ where: eq(env.schema.messages.folderId, inbox()) })).sort((a, b) => a.uid - b.uid);
const uids = async () => (await local()).map((m) => m.uid);
const row = async (uid: number) => (await local()).find((m) => m.uid === uid)!;
const jobs = async () => (await env.db.query.jobs.findMany({ where: eq(env.schema.jobs.type, 'process_message') })).map((j) => j.payload.messageId);
const stash = () => env.db.query.removedMessages.findMany();
async function sync() {
  mailbox.exists = visible().length;
  return worker['syncFolder'](client as unknown as ImapFlow, await folder(), true);
}

function alerts(t: TestContext) {
  const list: number[] = [];
  t.after(bus.subscribe((e: HubEvent) => { if (e.type === 'messages.new' && e.inbox) list.push(...e.inbox.messages.map((m) => m.id)); }));
  return list;
}

before(async () => { env = await setup(); });
after(() => env?.close());
beforeEach(async () => {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const { folders, jobs: jobTable, messages, removedMessages } = env.schema;
  worker = new AccountWorker(env.accounts.work.id);
  server = [{ uid: 1 }, { uid: 2 }, { uid: 3 }, { uid: 4 }];
  hidden = new Set();
  fetched = [];
  windowSearches = 0;
  refuseWindow = false;
  mailbox.uidValidity = 1n;
  await env.db.delete(messages).where(eq(messages.folderId, inbox()));
  await env.db.delete(removedMessages);
  await env.db.delete(jobTable);
  await env.db.update(folders).set({ uidValidity: null, lastUid: 0, totalCount: 0 }).where(eq(folders.id, inbox()));
});

test('漏报的邮件重新出现后补回，保留 ID、会话、分析结果和标签，不重复提醒和执行规则', async (t) => {
  const { labels, messageInsights, messageLabels, messageSecurity } = env.schema;
  await sync();
  const before = await row(2);
  const extracted = { codes: ['1'], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] };
  const dismissed = new Date('2026-01-02T03:04:05.678Z');
  await env.db.insert(messageInsights).values({ messageId: before.id, category: 'work', priority: 'high', summary: 's', needsReply: true, replyDismissedAt: dismissed, extracted, model: 'x' });
  await env.db.insert(messageSecurity).values({ messageId: before.id, verdict: 'suspicious', score: 5, signals: [], version: 'v' });
  const [keep, gone] = await env.db.insert(labels).values(['a', 'b'].map((n) => ({ i18n: { zh: { name: n, description: '' }, en: { name: n, description: '' } } as never, color: 'red', source: 'manual' }))).returning();
  await env.db.insert(messageLabels).values([{ messageId: before.id, labelId: keep!.id, source: 'manual', removed: true }, { messageId: before.id, labelId: gone!.id, source: 'ai' }]);

  hidden = new Set([2, 4]);
  assert.equal(await sync(), 2);
  assert.deepEqual(await uids(), [1, 3]);
  await sync();
  assert.deepEqual(await uids(), [1, 3]);
  await env.db.delete(labels).where(eq(labels.id, gone!.id));

  const seen = alerts(t);
  hidden.clear();
  await sync();
  assert.deepEqual(await uids(), [1, 2, 3, 4]);
  const now = await row(2);
  assert.deepEqual([now.id, now.threadId, now.subject], [before.id, before.threadId, 'm 2']);
  const insight = await env.db.query.messageInsights.findFirst({ where: eq(messageInsights.messageId, now.id) });
  assert.deepEqual([insight!.summary, insight!.extracted, insight!.replyDismissedAt], ['s', extracted, dismissed]);
  assert.equal((await env.db.query.messageSecurity.findFirst({ where: eq(messageSecurity.messageId, now.id) }))!.verdict, 'suspicious');
  const kept = await env.db.query.messageLabels.findMany({ where: eq(messageLabels.messageId, now.id) });
  assert.deepEqual(kept.map((l) => [l.labelId, l.source, l.removed]), [[keep!.id, 'manual', true]]);
  assert.deepEqual([seen, await jobs(), await stash()], [[], [], []]);
});

test('整个文件夹被漏报时，恢复后也能补回；真正删除的不会回来，记录过期后清除', async () => {
  const { removedMessages } = env.schema;
  await sync();
  hidden = new Set([1, 2, 3, 4]);
  await sync();
  assert.deepEqual(await uids(), []);
  server = server.filter((m) => m.uid !== 1);
  hidden.clear();
  await sync();
  assert.deepEqual(await uids(), [2, 3, 4]);
  assert.deepEqual((await stash()).map((r) => r.uid), [1]);
  await env.db.update(removedMessages).set({ removedAt: new Date(Date.now() - 8 * DAY) });
  await sync();
  assert.deepEqual(await stash(), []);
});

test('首次同步或新到时就被漏报的邮件，之后补上；新到的照常提醒和自动化', async (t) => {
  hidden.add(2);
  await sync();
  assert.deepEqual(await uids(), [1, 3, 4]);
  const seen = alerts(t);
  server.push({ uid: 5 }, { uid: 6 });
  hidden.add(5);
  await sync();
  assert.equal((await folder()).lastUid, 6);
  hidden.delete(5);
  await sync();
  assert.deepEqual(await uids(), [1, 3, 4, 5, 6]);
  const ids = [(await row(6)).id, (await row(5)).id];
  assert.deepEqual([seen, await jobs()], [ids, ids]);
});

test('早于同步范围的邮件不补，也不用每轮重查；搜索被拒时下一轮再补', async () => {
  server[2]!.days = 200;
  await sync();
  assert.deepEqual([await uids(), windowSearches], [[1, 2, 4], 1]);
  await sync();
  await sync();
  assert.deepEqual([await uids(), windowSearches], [[1, 2, 4], 1]);
  // 本地缺了但不是同步时移除的
  await env.db.delete(env.schema.messages).where(and(eq(env.schema.messages.folderId, inbox()), eq(env.schema.messages.uid, 2)));
  refuseWindow = true;
  await sync();
  assert.deepEqual(await uids(), [1, 4]);
  refuseWindow = false;
  await sync();
  assert.deepEqual(await uids(), [1, 2, 4]);
});

test('无法入库的邮件不会每轮重新下载', async (t) => {
  t.mock.method(console, 'warn', () => {});
  server[1]!.broken = true;
  await sync();
  assert.deepEqual(await uids(), [1, 3, 4]);
  await sync();
  await sync();
  assert.equal(fetched.filter((u) => u === 2).length, 1);
});

test('文件夹重建后，旧 UID 的记录作废', async () => {
  await sync();
  const old = (await row(2)).id;
  hidden.add(2);
  await sync();
  mailbox.uidValidity = 2n;
  hidden.clear();
  await sync();
  assert.deepEqual(await uids(), [1, 2, 3, 4]);
  assert.notEqual((await row(2)).id, old);
  assert.deepEqual(await stash(), []);
});

test('移动和彻底删除：服务器没完成的保留在本地，也不算成功', async (t) => {
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { deleteMessages, moveMessages } = await import('../src/services/actions.js');
  const { closeImapWriters } = await import('../src/sync/imap-writer.js');
  const { accounts, folders } = env.schema;
  await env.db.update(accounts).set({ secretEnc: encryptSecret('x') }).where(eq(accounts.id, env.accounts.work.id));
  const [trash] = await env.db.insert(folders).values({ accountId: env.accounts.work.id, path: 'Trash', name: 'Trash', specialUse: '\\Trash', syncEnabled: true, uidValidity: 9n }).returning();
  let move: unknown = false;
  let left: number[] = [];
  let del = false;
  const proto = ImapFlow.prototype as any;
  t.mock.method(proto, 'connect', async function (this: any) { this.usable = true; });
  t.mock.method(proto, 'getMailboxLock', async function (this: any, path: string) { this.mailbox = { path, uidValidity: path === 'Trash' ? 9n : 1n }; return { release() {} }; });
  t.mock.method(proto, 'messageMove', async () => move);
  t.mock.method(proto, 'messageDelete', async () => del);
  t.mock.method(proto, 'search', async () => left);
  t.mock.method(proto, 'logout', async () => {});
  t.after(closeImapWriters);
  await sync();
  const ids = (await local()).map((m) => m.id);

  // 服务器拒绝
  await assert.rejects(moveMessages(scope, ids, 'trash'), /4/);
  assert.deepEqual(await uids(), [1, 2, 3, 4]);

  // 服务器说成功，但只移走了两封，其余的正被漏报、搜不到：移走的照常处理，其余不动，也不算成功
  move = { uidMap: new Map([[1, 101], [2, 102]]) };
  left = [];
  await assert.rejects(moveMessages(scope, ids, 'trash'), /2/);
  assert.deepEqual((await local()).map((m) => [m.id, m.uid]), [[ids[2], 3], [ids[3], 4]]);

  // 服务器不返回新 UID：还搜得到的没移走，搜不到的算移走，留下恢复记录
  move = {};
  left = [4];
  await assert.rejects(moveMessages(scope, ids.slice(2), 'trash'), /1/);
  assert.deepEqual(await uids(), [4]);
  left = [];
  assert.equal((await moveMessages(scope, [ids[3]!], 'trash')).moved, 1);
  assert.deepEqual(await uids(), []);
  assert.deepEqual((await stash()).map((r) => [r.uid, r.localId]).sort((a, b) => a[0]! - b[0]!), [[3, ids[2]], [4, ids[3]]]);

  const inTrash = async () => (await env.db.query.messages.findMany({ where: eq(env.schema.messages.folderId, trash!.id) })).map((m) => m.id).sort((a, b) => a - b);
  assert.deepEqual(await inTrash(), ids.slice(0, 2));
  await assert.rejects(deleteMessages(scope, ids.slice(0, 2)), /2/);
  assert.deepEqual(await inTrash(), ids.slice(0, 2));
  del = true;
  assert.equal((await deleteMessages(scope, ids.slice(0, 2))).deleted, 2);
  assert.deepEqual(await inTrash(), []);
});

test('移动时正被漏报的邮件：核对后移除，重新出现时保留 ID 和标签，不重复提醒', async (t) => {
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { moveMessages } = await import('../src/services/actions.js');
  const { closeImapWriters } = await import('../src/sync/imap-writer.js');
  const { accounts, folders, labels, messageLabels } = env.schema;
  await env.db.update(accounts).set({ secretEnc: encryptSecret('x') }).where(eq(accounts.id, env.accounts.work.id));
  const [dest] = await env.db.insert(folders).values(['Dest', 'Other'].map((n) => ({ accountId: env.accounts.work.id, path: n, name: n, syncEnabled: true, uidValidity: 9n }))).returning();
  // 只有服务器当时看得到的邮件才会真的移走
  const proto = ImapFlow.prototype as any;
  t.mock.method(proto, 'connect', async function (this: any) { this.usable = true; });
  t.mock.method(proto, 'getMailboxLock', async function (this: any, path: string) { this.mailbox = { path, uidValidity: 1n }; return { release() {} }; });
  t.mock.method(proto, 'messageMove', async (part: number[]) => {
    const moved = visible().filter((m) => part.includes(m.uid)).map((m) => m.uid);
    server = server.filter((m) => !moved.includes(m.uid));
    return moved.length ? { uidMap: new Map(moved.map((u) => [u, u + 100])) } : {};
  });
  t.mock.method(proto, 'search', async (q: { uid: string }) => visible().map((m) => m.uid).filter((u) => q.uid.split(',').includes(String(u))));
  t.mock.method(proto, 'logout', async () => {});
  t.after(closeImapWriters);
  await sync();
  const before = await local();
  const [label] = await env.db.insert(labels).values({ i18n: { zh: { name: 'c', description: '' }, en: { name: 'c', description: '' } } as never, color: 'red', source: 'manual' }).returning();
  await env.db.insert(messageLabels).values([2, 3].map((uid) => ({ messageId: before.find((m) => m.uid === uid)!.id, labelId: label!.id, source: 'manual' as const })));
  await env.db.delete(env.schema.jobs);
  const seen = alerts(t);

  hidden = new Set([2, 3, 4]);
  await assert.rejects(moveMessages(scope, before.slice(0, 3).map((m) => m.id), { folderId: dest!.id }), /2/);
  assert.deepEqual(await uids(), [2, 3, 4]);
  // 全部被漏报时服务器一个新 UID 都不返回，和不支持 UIDPLUS 的服务器分不出来：算移走，但要能恢复
  assert.equal((await moveMessages(scope, [before[3]!.id], { folderId: dest!.id })).moved, 1);
  await sync();
  assert.deepEqual(await uids(), []);

  hidden.clear();
  await sync();
  assert.deepEqual((await local()).map((m) => [m.id, m.uid]), before.slice(1).map((m) => [m.id, m.uid]));
  const kept = await env.db.query.messageLabels.findMany({ where: eq(messageLabels.labelId, label!.id) });
  assert.deepEqual(kept.map((l) => l.messageId).sort((a, b) => a - b), [before[1]!.id, before[2]!.id]);
  assert.deepEqual([seen, await jobs(), await stash()], [[], [], []]);
});
