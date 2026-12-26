import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
const headers = { 'content-type': 'application/json', 'x-damail': '1' };
const DAY = 86400_000;

/** 模拟 Gmail 的「所有邮件」：归档只是没有收件箱标签，UID 不变 */
type Mail = { uid: number; days: number; inbox?: boolean; sent?: boolean; seen?: boolean };
let server: Mail[];
let refuse = false;
let searches: Record<string, unknown>[] = [];
const mailbox = { exists: 0, uidValidity: 1n, uidNext: 100, highestModseq: undefined };
const client = {
  mailbox,
  capabilities: new Map([['X-GM-EXT-1', true]]),
  getMailboxLock: async () => ({ release() {} }),
  search: async (q: { gmraw?: string; since?: Date; uid?: string }) => {
    searches.push(q);
    if (refuse) return false;
    const min = q.uid ? Number(q.uid.split(':')[0]) : 0;
    return server
      .filter((m) => m.uid >= min && (!q.since || Date.now() - m.days * DAY >= q.since.getTime()))
      .filter((m) => !q.gmraw || (!m.inbox && !(q.gmraw.includes('-in:sent') && m.sent)))
      .map((m) => m.uid);
  },
  fetchAll: async (range: number[] | string) =>
    server
      .filter((m) => typeof range === 'string' || range.includes(m.uid))
      .map((m) => ({
        uid: m.uid,
        flags: new Set(m.seen ? ['\\Seen'] : []),
        source: Buffer.from(`From: a@example.com\r\nMessage-ID: <gm-${m.uid}@example.com>\r\nDate: ${new Date(Date.now() - m.days * DAY).toUTCString()}\r\nSubject: gm ${m.uid}\r\n\r\nhi`),
      })),
};

let all: { id: number };
const uids = async (archived?: boolean) => {
  const { messages } = env.schema;
  const rows = await env.db.select({ uid: messages.uid }).from(messages)
    .where(and(eq(messages.folderId, all.id), archived === undefined ? undefined : eq(messages.archived, archived)));
  return rows.map((r) => r.uid).sort((a, b) => a - b);
};
const folder = async () => (await env.db.query.folders.findFirst({ where: eq(env.schema.folders.id, all.id) }))!;
const set = (patch: Partial<typeof env.schema.folders.$inferInsert>) => env.db.update(env.schema.folders).set(patch).where(eq(env.schema.folders.id, all.id));
async function worker() {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  return new AccountWorker(env.accounts.work.id);
}
const syncArchived = async () => (await worker())['syncArchived'](client as unknown as ImapFlow);
// 直接调用 reconcile 的用例都没有要补下载的邮件，用不到文件夹选择
const noSelection = null as never;
const syncFull = async () => (await worker())['syncFolder'](client as unknown as ImapFlow, await folder(), true);

before(async () => {
  env = await setup();
  web = new Browser(env.base);
  await web.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ username: 'alice', password: PASSWORD }) });
  const { folders } = env.schema;
  [all] = (await env.db.insert(folders).values({ accountId: env.accounts.work.id, path: '[Gmail]/所有邮件', name: '所有邮件', delimiter: '/', specialUse: '\\All' }).returning()) as unknown as [{ id: number }];
});
after(() => env?.close());
beforeEach(async () => {
  server = [{ uid: 1, days: 200 }, { uid: 2, days: 5 }, { uid: 3, days: 4, inbox: true }, { uid: 4, days: 3, sent: true }, { uid: 5, days: 2 }];
  mailbox.exists = server.length;
  mailbox.uidValidity = 1n;
  refuse = false;
  searches = [];
  await env.db.delete(env.schema.messages).where(eq(env.schema.messages.folderId, all.id));
  await set({ syncEnabled: false, syncArchived: true, uidValidity: null, lastUid: 0, highestModseq: null, totalCount: 0 });
});

test('只下载时间范围内已归档的来信，不含收件箱和已发送；没开启时不同步', async () => {
  await set({ syncArchived: false });
  await syncArchived();
  assert.deepEqual([await uids(), searches.length], [[], 0]);
  await set({ syncArchived: true });
  await syncArchived();
  assert.deepEqual(await uids(true), [2, 5]);
  assert.deepEqual(await uids(false), []);
});

test('后来归档的会出现，移回收件箱的会去掉，变旧的仍保留', async () => {
  await syncArchived();
  server.find((m) => m.uid === 3)!.inbox = false;
  server.find((m) => m.uid === 5)!.inbox = true;
  server.find((m) => m.uid === 2)!.days = 120;
  await syncArchived();
  assert.deepEqual(await uids(true), [2, 3]);
});

test('已读状态会更新；服务器拒绝搜索时保留本地邮件', async () => {
  await syncArchived();
  server.find((m) => m.uid === 2)!.seen = true;
  await syncArchived();
  const row = await env.db.query.messages.findFirst({ where: and(eq(env.schema.messages.folderId, all.id), eq(env.schema.messages.uid, 2)) });
  assert.equal(row!.seen, true);
  refuse = true;
  server = [];
  await syncArchived();
  assert.deepEqual(await uids(true), [2, 5]);
});

test('文件夹重建后重新下载', async () => {
  await syncArchived();
  mailbox.uidValidity = 2n;
  server = [{ uid: 9, days: 1 }];
  await syncArchived();
  assert.deepEqual(await uids(true), [9]);
  assert.equal((await folder()).uidValidity, 2n);
});

test('改为同步整个「所有邮件」时补齐其余邮件，并继续标记归档', async () => {
  await syncArchived();
  assert.equal((await folder()).lastUid, 0);
  await set({ syncEnabled: true });
  await syncFull();
  assert.deepEqual(await uids(), [2, 3, 4, 5]);
  assert.deepEqual(await uids(true), [2, 5]);
  server.find((m) => m.uid === 5)!.inbox = true;
  await syncFull();
  assert.deepEqual(await uids(), [2, 3, 4, 5]);
  assert.deepEqual(await uids(true), [2]);
});

test('已归档视图、数量和 folder:archive 包含 Gmail 与归档文件夹，并遵守邮箱权限', async () => {
  const { folders, messages } = env.schema;
  await syncArchived();
  const [dir] = await env.db.insert(folders).values({ accountId: env.accounts.home.id, path: 'Archive', name: 'Archive', specialUse: '\\Archive', syncEnabled: true }).returning();
  await env.db.insert(messages).values({ accountId: env.accounts.home.id, folderId: dir!.id, uid: 1, threadId: 'archived-home', subject: 'home archived', date: new Date() });
  const get = async (p: string) => (await (await web.request('/api/v1' + p)).json()) as any;
  const subjects = (r: any) => r.items.map((x: any) => x.subject).sort();
  const want = ['gm 2', 'gm 5', 'home archived'];
  assert.deepEqual(subjects(await get('/threads?view=archive')), want);
  assert.deepEqual(subjects(await get('/messages?view=archive')), want);
  assert.deepEqual(subjects(await get('/messages?q=folder:archive')), want);
  assert.deepEqual(subjects(await get(`/threads?view=archive&account=${env.accounts.home.id}`)), ['home archived']);
  assert.equal((await get('/stats')).archiveTotal, 3);
  assert.equal((await get('/folders')).find((f: any) => f.id === all.id).archivedCount, 2);

  const { apiKeys } = env.schema;
  await env.db.update(apiKeys).set({ accountIds: [env.accounts.home.id] }).where(eq(apiKeys.id, env.apiKey.row.id));
  try {
    const res = await fetch(`${env.base}/api/v1/threads?view=archive`, { headers: { authorization: `Bearer ${env.apiKey.value}` } });
    assert.deepEqual(subjects(await res.json()), ['home archived']);
  } finally {
    await env.db.update(apiKeys).set({ accountIds: null }).where(eq(apiKeys.id, env.apiKey.row.id));
  }
});

test('只有 Gmail 的「所有邮件」能单独开启归档同步', async () => {
  const patch = (id: number, body: object) => web.request(`/api/admin/folders/${id}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
  const ok = await patch(all.id, { syncArchived: false });
  assert.deepEqual([ok.status, ((await ok.json()) as any).syncArchived], [200, false]);
  assert.equal((await folder()).syncEnabled, false);
  assert.equal((await patch(env.messages.work.folderId, { syncArchived: true })).status, 400);
  assert.equal((await patch(all.id, {})).status, 400);
});

test('在 DaMail 归档和移回收件箱时本地直接跟上；从「所有邮件」移出用复制', async (t) => {
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { moveMessages, threadMessageIds } = await import('../src/services/actions.js');
  const { accounts, messages } = env.schema;
  await env.db.update(accounts).set({ secretEnc: encryptSecret('x') }).where(eq(accounts.id, env.accounts.work.id));
  const calls: string[] = [];
  let next = 50;
  const proto = ImapFlow.prototype as any;
  const act = (name: string) => async (range: string | number[], dest: string) => {
    calls.push(`${name}:${dest}`);
    return { uidMap: new Map((Array.isArray(range) ? range : [range]).map((u) => [Number(u), next++])) };
  };
  t.mock.method(proto, 'connect', async function (this: any) { this.usable = true; });
  // 两个文件夹都还没同步过，服务器也没给 UIDVALIDITY
  t.mock.method(proto, 'getMailboxLock', async function (this: any, path: string) { this.mailbox = { path }; return { release() {} }; });
  t.mock.method(proto, 'messageMove', act('move'));
  t.mock.method(proto, 'messageCopy', act('copy'));
  t.mock.method(proto, 'logout', async () => {});
  const { closeImapWriters } = await import('../src/sync/imap-writer.js');

  const scope = { accountIds: null };
  const at = async () => (await env.db.query.messages.findFirst({ where: eq(messages.id, env.messages.work.id) }))!;
  const threadId = (await at()).threadId;
  await moveMessages(scope, await threadMessageIds(scope, [threadId], 'archive'), 'archive');
  assert.deepEqual([(await at()).folderId, (await at()).archived], [all.id, true]);
  const back = await threadMessageIds(scope, [threadId], 'inbox');
  assert.deepEqual(back, [env.messages.work.id]);
  await moveMessages(scope, back, 'inbox');
  assert.deepEqual([(await at()).folderId, (await at()).archived], [env.messages.work.folderId, false]);
  assert.deepEqual(calls, ['move:[Gmail]/所有邮件', 'copy:INBOX']);
  await closeImapWriters();
});

test('移动还没完成时，同步不会删掉本地邮件', async () => {
  const { whileMoving } = await import('../src/lib/moving.js');
  await syncArchived();
  const ids = (await env.db.query.messages.findMany({ where: eq(env.schema.messages.folderId, all.id) })).map((m) => m.id);
  for (const m of server) m.inbox = true; // 服务器已移回收件箱，本地还没改写
  await whileMoving(ids, async () => {
    await syncArchived();
    assert.deepEqual(await uids(), [2, 5]);
    server = server.filter((m) => m.uid !== 5);
    await (await worker())['reconcile'](client as unknown as ImapFlow, await folder(), (await folder()).lastUid, noSelection);
    assert.deepEqual(await uids(), [2, 5]);
  });
  await syncArchived();
  assert.deepEqual(await uids(), []);
});

test('查询服务器之后才移动完的邮件，不会按旧结果删掉', async () => {
  const { whileMoving } = await import('../src/lib/moving.js');
  await syncArchived();
  const { messages } = env.schema;
  const row = (await env.db.query.messages.findFirst({ where: and(eq(messages.folderId, all.id), eq(messages.uid, 5)) }))!;
  const w = await worker();
  const search = client.search;
  // 服务器返回结果后，移动才完成并改写成新的 UID
  const moveAfterSearch = (uid: number) => {
    client.search = async (q) => {
      const res = await search(q);
      client.search = search;
      await whileMoving([row.id], async () => void (await env.db.update(messages).set({ uid }).where(eq(messages.id, row.id))));
      return res;
    };
  };
  moveAfterSearch(60);
  await w['reconcile'](client as unknown as ImapFlow, await folder(), (await folder()).lastUid, noSelection);
  assert.deepEqual(await uids(), [2, 60]);
  moveAfterSearch(61);
  await w['markArchived'](client as unknown as ImapFlow, await folder());
  assert.deepEqual(await uids(), [2, 61]);
  // 之后的同步照常核对
  await w['reconcile'](client as unknown as ImapFlow, await folder(), (await folder()).lastUid, noSelection);
  assert.deepEqual(await uids(), [2]);
});

test('离开收件箱期间数量变了，回到收件箱后再同步一次；没变就不再同步', async () => {
  const { folders } = env.schema;
  const w = await worker();
  await env.db.update(folders).set({ totalCount: 5 }).where(eq(folders.id, env.messages.work.folderId));
  await w['selectInbox'](client as unknown as ImapFlow);
  assert.equal(w['pending'], 'none');
  mailbox.exists = 6;
  await w['selectInbox'](client as unknown as ImapFlow);
  assert.equal(w['pending'], 'inbox');
});
