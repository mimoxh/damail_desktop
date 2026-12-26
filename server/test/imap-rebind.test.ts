import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { asc, eq } from 'drizzle-orm';
import type { ImapFlow } from 'imapflow';
import { setup, type Env } from './helpers.js';

// 服务器重建或改名文件夹后 UID 作废：按 Message-ID 认出还在的邮件，保留本地这份

let env: Env;
const DAY = 86400_000;
type Mail = { uid: number; id: string | null; days?: number; size?: number; seen?: boolean };
let server: Record<string, { uidValidity: bigint; mails: Mail[] }>;
let fetched: string[] = [];
let refuse = false;
let headerSearch = true;
let dropped: string | null = null;

const raw = (m: Mail) =>
  Buffer.from(`From: a@example.com\r\n${m.id ? `Message-ID: <${m.id}@example.com>\r\n` : ''}Date: ${new Date(Date.now() - (m.days ?? 1) * DAY).toUTCString()}\r\nSubject: ${m.id} ${m.size ?? ''}\r\n\r\nhi`);
let path = '';
/** 和真的一样，选中后看到的 UIDVALIDITY 不会变，要重新打开才更新 */
const open = (p: string) => {
  const box = server[p]!;
  path = p;
  client.mailbox = { path, exists: box.mails.length, uidValidity: box.uidValidity, uidNext: Math.max(0, ...box.mails.map((m) => m.uid)) + 1 };
};
const mock = {
  mailbox: false as unknown,
  mailboxOpen: async (p: string) => open(p),
  capabilities: new Map(),
  list: async () => Object.keys(server).map((p) => ({ path: p, name: p.split('/').at(-1)!, parent: p.split('/').slice(0, -1), delimiter: '/', flags: new Set() })),
  status: async () => ({}),
  getMailboxLock: async (p: string) => {
    if (p === dropped) throw new Error('连接断开');
    if (path !== p) open(p);
    return { release() {} };
  },
  search: async (q: { uid?: string; since?: Date; header?: Record<string, string> }) => {
    if (refuse || (q.header && !headerSearch)) return false;
    const from = q.uid ? Number(q.uid.split(':')[0]) : 0;
    return server[path]!.mails
      .filter((m) => m.uid >= from && (!q.since || Date.now() - (m.days ?? 1) * DAY >= q.since.getTime()))
      .filter((m) => !q.header || q.header['message-id'] === `<${m.id}@example.com>`)
      .map((m) => m.uid);
  },
  fetchAll: async (range: number[] | string, query: { source?: unknown }) => {
    if (typeof range === 'string') return [];
    const list = server[path]!.mails.filter((m) => range.includes(m.uid));
    if (query.source) fetched.push(...list.map((m) => String(m.id)));
    return list.map((m) => ({
      uid: m.uid,
      size: m.size ?? 100,
      flags: new Set(m.seen ? ['\\Seen'] : []),
      envelope: { messageId: m.id ? `<${m.id}@example.com>` : '' },
      source: raw(m),
    }));
  },
};
const client = mock as unknown as Omit<ImapFlow, 'mailbox'> & { mailbox: unknown } as ImapFlow & { mailbox: any };
/** 换成新连接：没有选中任何文件夹 */
const reconnect = () => { path = ''; client.mailbox = false; };

const folders = () => env.db.query.folders.findMany({ where: eq(env.schema.folders.accountId, env.accounts.work.id) });
const folder = async (p: string) => (await folders()).find((f) => f.path === p)!;
async function local(p: string) {
  const f = await folder(p);
  const rows = await env.db.query.messages.findMany({ where: eq(env.schema.messages.folderId, f.id), orderBy: asc(env.schema.messages.uid) });
  return rows.map((m) => ({ id: m.id, uid: m.uid, mail: m.messageId?.slice(1).split('@')[0] ?? null, seen: m.seen }));
}
const mails = async (p: string) => (await local(p)).map((m) => `${m.uid}:${m.mail}`);

/** 刷新文件夹列表，再同步其中一个 */
async function sync(p: string, days = 90) {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const w = new AccountWorker(env.accounts.work.id);
  w['syncDays'] = days;
  reconnect();
  await w['refreshFolders'](client);
  await env.db.update(env.schema.folders).set({ syncEnabled: true }).where(eq(env.schema.folders.id, (await folder(p)).id));
  await w['syncFolder'](client, await folder(p), true);
}
const jobs = () => env.db.$count(env.schema.jobs, eq(env.schema.jobs.type, 'process_message'));

before(async () => { env = await setup(); });
after(() => env?.close());
beforeEach(async () => {
  refuse = false;
  headerSearch = true;
  dropped = null;
  for (const f of await folders()) if (f.path !== 'INBOX') await env.db.delete(env.schema.folders).where(eq(env.schema.folders.id, f.id));
  await env.db.delete(env.schema.jobs);
  server = { INBOX: { uidValidity: 1n, mails: [] }, Work: { uidValidity: 1n, mails: [{ uid: 1, id: 'old', days: 700 }, { uid: 2, id: 'gone', days: 600 }, { uid: 3, id: 'new' }] } };
  await sync('Work', 0);
  fetched = [];
});

test('文件夹重建后换上新 UID：旧邮件、ID、标签都保留，不重新下载；服务器上没有的才清掉', async () => {
  const before = await local('Work');
  const id = (mail: string) => before.find((m) => m.mail === mail)!.id;
  const [label] = await env.db.insert(env.schema.labels).values({ i18n: { 'zh-CN': { name: '合同', description: '' }, en: { name: 'Contract', description: '' } }, color: 'blue', source: 'manual' }).returning();
  await env.db.insert(env.schema.messageLabels).values({ messageId: id('old'), labelId: label!.id, source: 'manual' });

  // 新旧 UID 互相占用；old 在 90 天以前；another 也是旧邮件，本地从来没有
  server.Work = { uidValidity: 2n, mails: [{ uid: 1, id: 'new' }, { uid: 2, id: 'fresh' }, { uid: 3, id: 'old', days: 700, seen: true }, { uid: 4, id: 'another', days: 700 }] };
  await sync('Work');
  assert.deepEqual(await local('Work'), [
    { id: id('new'), uid: 1, mail: 'new', seen: false },
    { id: (await local('Work'))[1]!.id, uid: 2, mail: 'fresh', seen: false },
    { id: id('old'), uid: 3, mail: 'old', seen: true },
  ]);
  assert.deepEqual(fetched, ['fresh']);
  assert.equal(await env.db.$count(env.schema.messageLabels, eq(env.schema.messageLabels.messageId, id('old'))), 1);
  assert.deepEqual([(await folder('Work')).uidValidity, (await folder('Work')).lastUid], [2n, 4]);
  assert.equal(await jobs(), 0);
});

test('Message-ID 相同但大小变了：以服务器内容为准重新下载，早于同步范围的也下载，ID 不变', async () => {
  const before = await local('Work');
  server.Work = { uidValidity: 2n, mails: [{ uid: 11, id: 'old', days: 700, size: 130 }, { uid: 13, id: 'new', size: 130 }] };
  await sync('Work');
  assert.deepEqual((await local('Work')).map((m) => [m.id, m.uid]), [[before[0]!.id, 11], [before[2]!.id, 13]]);
  assert.deepEqual(fetched.sort(), ['new', 'old']);
  assert.equal(await jobs(), 0);
});

test('重建后服务器拒绝搜索：本地保持原样，下次再处理', async () => {
  const before = await local('Work');
  server.Work!.uidValidity = 2n;
  refuse = true;
  await assert.rejects(sync('Work'));
  assert.deepEqual(await local('Work'), before);
  assert.equal((await folder('Work')).uidValidity, 1n);
  refuse = false;
  await sync('Work');
  assert.deepEqual((await local('Work')).map((m) => m.id), before.map((m) => m.id));
});

for (const [name, uidValidity, shift] of [['UID 不变', 1n, 0], ['UID 也变了', 9n, 10]] as const)
  test(`文件夹改名（${name}）：邮件、文件夹 ID 和同步开关都保留`, async () => {
    headerSearch = shift > 0;
    const [before, old] = [await local('Work'), await folder('Work')];
    const moved = server.Work!.mails.map((m) => ({ ...m, uid: m.uid + shift }));
    delete server.Work;
    server.Other = { uidValidity: 1n, mails: [{ uid: 1, id: 'x' }, { uid: 2, id: 'y' }, { uid: 3, id: 'z' }] };
    server['Team/Projects'] = { uidValidity, mails: moved };
    await sync('Team/Projects');
    assert.deepEqual(await local('Team/Projects'), before.map((m) => ({ ...m, uid: m.uid + shift })));
    const now = await folder('Team/Projects');
    assert.deepEqual([now.id, now.name, now.syncEnabled, now.uidValidity], [old.id, 'Projects', true, uidValidity]);
    assert.deepEqual(fetched, []);
    assert.equal(await folder('Work'), undefined);
  });

test('文件夹真的删了：新出现的文件夹内容不同，不当成改名', async () => {
  const old = await folder('Work');
  delete server.Work;
  server.Other = { uidValidity: 1n, mails: [{ uid: 1, id: 'x' }, { uid: 2, id: 'y' }, { uid: 3, id: 'z' }] };
  await sync('Other');
  assert.notEqual((await folder('Other')).id, old.id);
  assert.equal(await folder('Work'), undefined);
  assert.deepEqual(await mails('Other'), ['1:x', '2:y', '3:z']);
});

test('比较改名时连接断开：不删旧文件夹，留到下次', async () => {
  const before = await local('Work');
  server.Moved = server.Work!;
  delete server.Work;
  dropped = 'Moved';
  await assert.rejects(sync('Moved'), /连接断开/);
  assert.deepEqual(await local('Work'), before);
  dropped = null;
  await sync('Moved');
  assert.deepEqual(await local('Moved'), before);
});

test('重复的 Message-ID 分不清是哪一封，都重新下载；没有 Message-ID 的不猜', async () => {
  const { matchMail } = await import('../src/sync/rebind.js');
  const mail = (uid: number, messageId: string | null, size = 100) => ({ id: uid * 10, uid, messageId, size });
  const res = matchMail(
    [mail(1, '<a@x>'), mail(2, '<dup@x>'), mail(3, '<dup@x>'), mail(4, null), mail(5, '<gone@x>')],
    [mail(21, 'a@x'), mail(22, 'dup@x'), mail(23, 'dup@x'), mail(24, null)],
  );
  assert.deepEqual(res, { same: [{ id: 10, uid: 21 }], reload: [{ id: 20, uid: 22 }, { id: 30, uid: 23 }] });
});

test('收件箱一直选中着时被重建：下一次全量同步能发现', async () => {
  // 测试库自带的邮件占着同样的 UID
  await env.db.delete(env.schema.messages).where(eq(env.schema.messages.folderId, (await folder('INBOX')).id));
  await env.db.update(env.schema.folders).set({ uidValidity: null, lastUid: 0, totalCount: 0 }).where(eq(env.schema.folders.id, (await folder('INBOX')).id));
  server.INBOX = { uidValidity: 1n, mails: [{ uid: 1, id: 'in-old', days: 700 }, { uid: 2, id: 'in-new' }] };
  await sync('INBOX', 0);
  const before = await local('INBOX');
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const w = new AccountWorker(env.accounts.work.id);
  w['client'] = client;
  await w['selectInbox'](client);
  server.INBOX = { uidValidity: 2n, mails: [{ uid: 1, id: 'in-new' }, { uid: 2, id: 'in-old', days: 700 }] };
  await w['syncAll']();
  assert.equal((await folder('INBOX')).uidValidity, 2n);
  assert.deepEqual((await local('INBOX')).map((m) => [m.id, m.uid]), [[before[1]!.id, 1], [before[0]!.id, 2]]);
});
