/** Graph：文件夹列表写库（用途查询失败、改名、互换、路径复用）和增量结果缺少字段 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { GraphWorker } from '../src/sync/graph-worker.js';
import type { Account } from '../src/db/schema.js';
import { setup, type Env } from './helpers.js';

let env: Env;
let account: Account;
let worker: GraphWorker;
before(async () => {
  env = await setup();
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { accounts } = env.schema;
  [account] = (await env.db
    .update(accounts)
    .set({
      authType: 'oauth2', protocol: 'graph', provider: 'outlook',
      secretEnc: encryptSecret(JSON.stringify({ accessToken: 'test', expiresAt: Date.now() + 3600_000 })),
    })
    .where(eq(accounts.id, env.accounts.home.id))
    .returning()) as [Account];
});
after(() => env?.close());
beforeEach(async () => {
  await env.db.delete(env.schema.folders).where(eq(env.schema.folders.accountId, account.id));
  const { GraphWorker } = await import('../src/sync/graph-worker.js');
  worker = new GraphWorker(account.id);
});

type Remote = { id: string; displayName: string; children?: Remote[] };
/** 模拟服务器：tree 是文件夹，known 是各用途查询的结果（文件夹 ID 或状态码，没写的是 404） */
function serve(t: TestContext, tree: Remote[], known: Record<string, string | number> = {}) {
  const state = { tree, known };
  const find = (list: Remote[], id: string): Remote | undefined => list.flatMap((f) => [f, find(f.children ?? [], id)]).find((f) => f?.id === id);
  const page = (list: Remote[]) => Response.json({ value: list.map(({ children, ...f }) => ({ ...f, childFolderCount: children?.length ?? 0, totalItemCount: 1 })) });
  t.mock.method(globalThis, 'fetch', async (url: string, init: { body?: string }) => {
    if (url.endsWith('/$batch')) {
      const { requests } = JSON.parse(init.body!) as { requests: Array<{ id: string; url: string }> };
      return Response.json({
        responses: requests.map((r) => {
          const hit = state.known[/mailFolders\/(\w+)/.exec(r.url)![1]!] ?? 404;
          return typeof hit === 'string' ? { id: r.id, status: 200, body: { id: hit } } : { id: r.id, status: hit, body: { error: { message: 'x' } } };
        }),
      });
    }
    const child = /mailFolders\/([^/]+)\/childFolders/.exec(url);
    return page(child ? find(state.tree, child[1]!)!.children! : state.tree);
  });
  return state;
}
const refresh = () => worker['refreshFolders'](account);
const rows = () => env.db.select().from(env.schema.folders).where(eq(env.schema.folders.accountId, account.id)).orderBy(asc(env.schema.folders.id));
const paths = async () => Object.fromEntries((await rows()).map((r) => [r.remoteId, r.path]));
const row = async (remoteId: string) => (await rows()).find((r) => r.remoteId === remoteId)!;
let uid = 0;
const addMail = async (folderId: number, values: Partial<typeof env.schema.messages.$inferInsert> = {}) =>
  (await env.db.insert(env.schema.messages).values({ accountId: account.id, folderId, uid: ++uid, threadId: `t${uid}`, date: new Date(), ...values }).returning())[0]!;
const mailIn = (folderId: number) => env.db.$count(env.schema.messages, eq(env.schema.messages.folderId, folderId));
const f = (id: string, displayName = id, children?: Remote[]): Remote => ({ id, displayName, children });

test('用途查询临时失败时保留原来的用途，确实不存在（404）才清空', async (t) => {
  const s = serve(t, [f('in', '收件箱'), f('ar', '存档')], { inbox: 'in', archive: 'ar' });
  await refresh();
  s.known = { inbox: 500, archive: 404 };
  await refresh();
  assert.equal((await row('in')).specialUse, '\\Inbox');
  assert.equal((await row('ar')).specialUse, null);
  // 查到了别的文件夹时照常更新
  s.known = { inbox: 'ar', archive: 'in' };
  await refresh();
  assert.deepEqual([(await row('in')).specialUse, (await row('ar')).specialUse], ['\\Archive', '\\Inbox']);
});

test('新文件夹的用途没查出来：查出来后补上用途和默认同步，用户关掉的不会被打开', async (t) => {
  const s = serve(t, [f('in', '收件箱'), f('sent', '已发送')], { inbox: 500, sentitems: 'sent' });
  await refresh();
  assert.deepEqual([(await row('in')).specialUse, (await row('in')).syncEnabled], [null, false]);
  const { folders } = env.schema;
  await env.db.update(folders).set({ syncEnabled: false }).where(eq(folders.remoteId, 'sent'));
  s.known = { inbox: 'in', sentitems: 'sent' };
  await refresh();
  assert.deepEqual([(await row('in')).specialUse, (await row('in')).syncEnabled], ['\\Inbox', true]);
  assert.equal((await row('sent')).syncEnabled, false);
});

test('批量查询里的 503 会重试', async (t) => {
  const { graphBatch } = await import('../src/sync/graph.js');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ responses: [++calls === 1 ? { id: '0', status: 503, headers: { 'Retry-After': '1' } } : { id: '0', status: 200, body: { id: 'in' } }] }),
  );
  const [r] = await graphBatch(account, [{ method: 'GET', url: '/me/mailFolders/inbox' }]);
  assert.deepEqual([r!.ok, calls], [true, 2]);
});

test('删掉一个文件夹，再把另一个改成它的名字：邮件和设置跟着文件夹走', async (t) => {
  const s = serve(t, [f('a', '项目'), f('b', '项目2')]);
  await refresh();
  const b = await row('b');
  await addMail(b.id);
  await addMail((await row('a')).id);
  await env.db.update(env.schema.folders).set({ syncEnabled: true, deltaLink: '/b' }).where(eq(env.schema.folders.id, b.id));
  s.tree = [f('b', '项目')];
  await refresh();
  const [only, ...rest] = await rows();
  assert.equal(rest.length, 0);
  assert.deepEqual([only!.id, only!.path, only!.name, only!.syncEnabled, only!.deltaLink], [b.id, '项目', '项目', true, '/b']);
  assert.equal(await mailIn(b.id), 1);
});

test('互换、连环改名、上级文件夹改名：每个文件夹还是原来那一行', async (t) => {
  const s = serve(t, [f('a', 'A', [f('a1', 'x')]), f('b', 'B', [f('b1', 'x')]), f('c', 'C')]);
  await refresh();
  const ids: Record<string, number> = Object.fromEntries((await rows()).map((r) => [r.remoteId!, r.id]));
  for (const id of Object.values(ids)) await addMail(id);
  for (const tree of [
    [f('b', 'A', [f('b1', 'x')]), f('a', 'B', [f('a1', 'x')]), f('c', 'C')],
    [f('b', 'B', [f('b1', 'x')]), f('a', 'C', [f('a1', 'x')]), f('c', 'D')],
    [f('c', 'B'), f('a', 'D', [f('a1', 'x')]), f('b', 'C', [f('b1', 'x')])],
  ]) {
    s.tree = tree;
    await refresh();
    const want = Object.fromEntries(tree.flatMap((x) => [[x.id, x.displayName], ...(x.children ?? []).map((y) => [y.id, `${x.displayName}/x`])]));
    assert.deepEqual(await paths(), want);
    assert.deepEqual(Object.fromEntries((await rows()).map((r) => [r.remoteId, r.id])), ids);
    for (const id of Object.values(ids)) assert.equal(await mailIn(id), 1);
  }
});

test('文件夹移到已删除，同名的新文件夹接着用原来的路径', async (t) => {
  const s = serve(t, [f('trash', '已删除'), f('a', '项目')]);
  await refresh();
  const a = await row('a');
  await addMail(a.id);
  s.tree = [f('trash', '已删除', [f('a', '项目')]), f('new', '项目')];
  await refresh();
  assert.deepEqual(await paths(), { trash: '已删除', a: '已删除/项目', new: '项目' });
  assert.equal((await row('a')).id, a.id);
  assert.deepEqual([await mailIn(a.id), await mailIn((await row('new')).id)], [1, 0]);
});

test('IMAP 留下的文件夹：新文件夹接着用这一行；路径被已有的 Graph 文件夹占用时清掉', async (t) => {
  const { folders } = env.schema;
  const [left] = await env.db.insert(folders).values({ accountId: account.id, path: '项目', name: '项目', syncEnabled: true, deltaLink: '/old' }).returning();
  await env.db.insert(folders).values({ accountId: account.id, path: 'INBOX', name: 'INBOX' });
  const s = serve(t, [f('a', '项目'), f('b', '其他')]);
  await refresh();
  const a = await row('a');
  assert.deepEqual([a.id, a.syncEnabled, a.deltaLink], [left!.id, true, null]);
  assert.deepEqual(await paths(), { a: '项目', b: '其他' });

  await env.db.insert(folders).values({ accountId: account.id, path: '归档', name: '归档' });
  const b = await row('b');
  await addMail(b.id);
  s.tree = [f('a', '项目'), f('b', '归档')];
  await refresh();
  assert.deepEqual(await paths(), { a: '项目', b: '归档' });
  assert.deepEqual([(await row('b')).id, await mailIn(b.id)], [b.id, 1]);
});

test('名字里带「/」拼出相同路径时两个都保留，反复刷新不变', async (t) => {
  serve(t, [f('a', '甲', [f('a1', '乙')]), f('b', '甲/乙')]);
  for (let i = 0; i < 2; i++) {
    await refresh();
    assert.deepEqual(await paths(), { a: '甲', a1: '甲/乙', b: '甲/乙 (2)' });
  }
});

test('写到一半失败时全部撤销，不留下临时路径', async (t) => {
  const s = serve(t, [f('a', 'A'), f('b', 'B'), f('gone', 'G')]);
  await refresh();
  const before = await paths();
  await env.db.execute(sql`CREATE FUNCTION fail_folder() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
  await env.db.execute(sql`CREATE TRIGGER fail_folder BEFORE INSERT ON folders FOR EACH ROW WHEN (NEW.name = 'bad') EXECUTE FUNCTION fail_folder()`);
  t.after(() => env.db.execute(sql`DROP FUNCTION IF EXISTS fail_folder CASCADE`));
  s.tree = [f('a', 'B'), f('b', 'A'), f('n', 'bad')];
  await assert.rejects(refresh());
  assert.deepEqual(await paths(), before);
});

test('服务器返回空列表时不删除已有的 Graph 文件夹', async (t) => {
  const s = serve(t, [f('a', 'A')]);
  await refresh();
  s.tree = [];
  await refresh();
  assert.deepEqual(await paths(), { a: 'A' });
});

test('增量结果缺少已读或星标时沿用本地的值，页内重复也一样；新邮件缺少时单独查询', async (t) => {
  const { folders, messages } = env.schema;
  const [folder] = await env.db.insert(folders).values({ accountId: account.id, path: 'P', name: 'P', remoteId: 'p', deltaLink: '/delta', lastUid: 1000, syncEnabled: true }).returning();
  const all = { seen: true, flagged: true, answered: true, flags: ['\\Seen', '\\Flagged', '\\Answered'] };
  for (const remoteId of ['onlyRead', 'onlyFlag', 'neither', 'twice', 'nulls']) await addMail(folder!.id, { remoteId, ...all });
  const flag = (flagStatus: string) => ({ flag: { flagStatus } });
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const id = url.split('/messages/')[1]?.split(/[/?]/)[0];
    if (url.endsWith('/$value')) return new Response(`From: a@example.com\r\nDate: ${new Date().toUTCString()}\r\nSubject: ${id}\r\n\r\nbody`);
    if (url.includes('$select=')) {
      asked.push(id!);
      return Response.json({ id, isRead: true, ...flag('flagged') });
    }
    return Response.json({
      value: [
        { id: 'onlyRead', isRead: false },
        { id: 'onlyFlag', ...flag('notFlagged') },
        { id: 'neither' },
        { id: 'twice', ...flag('notFlagged') },
        { id: 'twice', isRead: false },
        { id: 'nulls', isRead: null, flag: null },
        { id: 'new1', isRead: true, ...flag('flagged') },
        { id: 'new2', isRead: false },
        { id: 'new3', isRead: false, ...flag('notFlagged') },
      ],
      '@odata.deltaLink': '/next',
    });
  });
  await worker['syncFolder'](account, folder!);
  const got = async (id: string) => {
    const m = (await env.db.query.messages.findFirst({ where: and(eq(messages.folderId, folder!.id), eq(messages.remoteId, id)) }))!;
    assert.deepEqual([m.flags.includes('\\Seen'), m.flags.includes('\\Flagged'), m.flags.includes('\\Answered')], [m.seen, m.flagged, m.answered], id);
    return [m.seen, m.flagged, m.answered];
  };
  assert.deepEqual(await got('onlyRead'), [false, true, true]);
  assert.deepEqual(await got('onlyFlag'), [true, false, true]);
  assert.deepEqual(await got('neither'), [true, true, true]);
  assert.deepEqual(await got('twice'), [false, false, true]);
  assert.deepEqual(await got('nulls'), [true, true, true]);
  assert.deepEqual(await got('new1'), [true, true, false]);
  assert.deepEqual(await got('new2'), [false, true, false]);
  assert.deepEqual(await got('new3'), [false, false, false]);
  assert.deepEqual(asked, ['new2']);
});
