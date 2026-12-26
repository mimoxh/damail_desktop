import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let mail: typeof import('../src/services/mail.js');
let uid = 100;
const headers = { 'content-type': 'application/json', 'x-damail': '1' };

async function login(username: string) {
  const browser = new Browser(env.base);
  const res = await browser.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ username, password: PASSWORD }) });
  assert.equal(res.status, 200);
  return browser;
}

before(async () => {
  env = await setup();
  mail = await import('../src/services/mail.js');
  web = await login('alice');
});
after(async () => { await env?.close(); });

async function deliver(name: string, extra: string[], opts: { home?: boolean; gmThreadId?: string; folderId?: number } = {}) {
  const { ingestMessage } = await import('../src/services/ingest.js');
  const { accountId, folderId } = opts.home ? env.messages.home : env.messages.work;
  const source = Buffer.from([
    'From: Sam <sam@example.org>', 'To: Pat <pat@example.org>', 'Subject: Same title',
    'Message-ID: <' + name + '@example.org>', ...extra, '', name,
  ].join('\r\n'));
  const { id } = await ingestMessage({ accountId, folderId: opts.folderId ?? folderId, uid: uid++, source, flags: [], gmThreadId: opts.gmThreadId });
  return (await env.db.query.messages.findFirst({ where: eq(env.schema.messages.id, id) }))!;
}

test('原信缺失的并发回复、跨文件夹引用和迟到的原信组成一个会话', async () => {
  const { accountId } = env.messages.work;
  const [sent] = await env.db.insert(env.schema.folders).values({ accountId, name: 'Sent', path: 'Sent', specialUse: '\\Sent' }).returning();
  const [a, b] = await Promise.all([
    deliver('a', ['In-Reply-To: <issue-42@example.org>']),
    deliver('b', ['References: <issue-42@example.org> <missing@example.org>'], { folderId: sent!.id }),
  ]);
  assert.equal(a.threadId, b.threadId);
  const c = await deliver('c', ['In-Reply-To: <b@example.org>']);
  assert.equal(c.threadId, a.threadId);
  assert.equal((await deliver('issue-42', [])).threadId, a.threadId);
  const th = await mail.getThread({ accountIds: [accountId] }, a.threadId);
  assert.equal(th?.messages.length, 4);
  assert.equal(await mail.getThread({ accountIds: [] }, a.threadId), null);
});

test('不会按主题、占位符、跨邮箱或不同 Gmail 会话错误合并', async () => {
  const reply = ['In-Reply-To: <another@example.org>'];
  const first = await deliver('first', reply);
  assert.notEqual((await deliver('other', reply, { home: true })).threadId, first.threadId);
  assert.notEqual((await deliver('same', [])).threadId, first.threadId);
  const bad = await deliver('bad-a', ['References: <unknown>']);
  assert.notEqual((await deliver('bad-b', ['References: <unknown>'])).threadId, bad.threadId);
  const gm = await deliver('gm-a', reply, { gmThreadId: '1' });
  assert.notEqual((await deliver('gm-b', reply, { gmThreadId: '2' })).threadId, gm.threadId);
  assert.equal((await deliver('gm-c', [], { gmThreadId: '1' })).threadId, gm.threadId);
  assert.equal((await deliver('ordinary', reply)).threadId, first.threadId);
});

test('历史归并覆盖多段引用，保留旧链接、草稿、标记和原始邮件 ID，后续合并仍能用旧链接', async () => {
  const { messages, drafts } = env.schema;
  const { accountId, folderId } = env.messages.work;
  const scope = { accountIds: [accountId] };
  const refA = '<parent-a@test.org>';
  const refB = '<parent-b@test.org>';
  const row = (threadId: string, refs: string[]) => ({
    threadId, accountId, folderId, references: refs, uid: uid++, messageId: '<history' + uid + '@test.org>',
    date: new Date(), subject: 'History ' + uid, flagged: true, seen: true,
  });
  const originals = await env.db.insert(messages).values([
    row('hist-a', [refA]), row('hist-z', [refA, refB]), row('hist-b', [refB]),
    row('hist-another', ['<unknown>']), row('hist-unrelated', ['<unknown>']),
    row('gm:' + accountId + ':keep', [refA]),
    { ...row('private', [refA]), accountId: env.messages.home.accountId, folderId: env.messages.home.folderId },
  ]).returning();
  const [draft] = await env.db.insert(drafts).values({
    accountId: env.messages.home.accountId, threadId: 'hist-z', sourceMessageId: originals[1]!.id,
  }).returning();
  // 空库迁移已由 setup 执行。在模拟的旧数据上执行同一份迁移的回填段。
  const migration = await readFile(new URL('../drizzle/0030_mail_threads.sql', import.meta.url), 'utf8');
  const backfill = migration.slice(migration.indexOf('WITH RECURSIVE'));
  await env.db.transaction(async (tx) => {
    for (const q of backfill.split('--> statement-breakpoint')) await tx.execute(sql.raw(q));
  });
  const th = await mail.getThread(scope, 'hist-z');
  assert.equal(th?.threadId, 'hist-a');
  assert.deepEqual(th.messages.map((m) => m.id), originals.slice(0, 3).map((m) => m.id));
  assert.ok(th.messages.every((m) => m.flagged && m.seen));
  assert.equal((await mail.getThread(scope, 'hist-another'))?.messages.length, 1);
  assert.equal((await mail.getThread(scope, originals[5]!.threadId))?.messages.length, 1);
  assert.equal(await mail.getThread({ accountIds: [env.messages.home.accountId] }, 'hist-z'), null);
  const draftThread = async () => (await env.db.query.drafts.findFirst({ where: eq(drafts.id, draft!.id) }))?.threadId;
  assert.equal(await draftThread(), 'hist-a');
  await env.db.insert(messages).values(row('earlier', ['<other-parent@test.org>']));
  await deliver('bridge', ['References: <other-parent@test.org> ' + refB]);
  assert.equal((await mail.getThread(scope, 'hist-z'))?.threadId, 'earlier');
  assert.equal(await draftThread(), 'earlier');
});

test('逐封列表支持同一时刻分页、独立未读/星标/标签和搜索，不扩大邮箱范围', async () => {
  const { messages, labels } = env.schema;
  const { accountId, folderId } = env.messages.work;
  const scope = { accountIds: [accountId] };
  const date = new Date('2026-01-02T02:00:00Z');
  const [a, b] = await env.db.insert(messages).values([true, false].map((seen) => ({
    accountId, folderId, threadId: 'paging', uid: uid++, date, seen, flagged: seen, subject: 'Paging', searchText: 'Paging',
    textBody: 'do not send the whole body', messageId: '<page' + uid + '@test.org>',
  }))).returning();
  const [l] = await env.db.insert(labels).values({ i18n: { en: { name: 'Test', description: '' } }, source: 'manual', color: 'blue' }).returning();
  const res = await web.request('/api/v1/messages/labels', { method: 'POST', headers, body: JSON.stringify({ ids: [a!.id], add: [l!.id] }) });
  assert.equal(res.status, 200);
  const opts = { scope, q: 'Paging', folderId, limit: 1 };
  const grouped = await mail.listThreads(opts);
  assert.equal(grouped.items[0]?.messageCount, 2);
  assert.equal(grouped.items[0]?.unread, true);
  assert.equal(grouped.items[0]?.flagged, true);
  assert.equal(grouped.nextCursor, null);
  const response = await web.request('/api/v1/threads?group=message&q=Paging&limit=1');
  assert.equal(response.status, 200);
  const page = await response.json() as typeof grouped;
  assert.equal(page.items[0]?.latestMessageId, b!.id);
  assert.equal(page.items[0]?.threadId, 'paging');
  assert.equal(page.items[0]?.messageCount, 1);
  assert.equal(page.items[0]?.flagged, false);
  assert.deepEqual(page.items[0]?.labels, []);
  assert.ok(page.nextCursor);
  const next = await mail.listThreads({ ...opts, group: 'message', cursor: page.nextCursor });
  assert.equal(next.items[0]?.latestMessageId, a!.id);
  assert.equal(next.items[0]?.unread, false);
  assert.equal(next.items[0]?.flagged, true);
  assert.equal(next.items[0]?.labels[0]?.id, l!.id);
  assert.equal(next.nextCursor, null);
  assert.ok(!JSON.stringify(next).includes('do not send'));
  const unread = await mail.listThreads({ ...opts, q: 'Paging is:unread', group: 'message' });
  assert.equal(unread.items[0]?.latestMessageId, b!.id);
  assert.equal(unread.nextCursor, null);
  const outside = { accountIds: [env.messages.home.accountId] };
  assert.deepEqual((await mail.listThreads({ ...opts, group: 'message', scope: outside })).items, []);
  const { setBatchLabels } = await import('../src/services/labels.js');
  assert.deepEqual(await setBatchLabels(outside, { ids: [a!.id], remove: [l!.id] }), { updated: 0 });
});

test('默认会话，偏好保存在登录账号中，只允许受保护的会话请求修改', async () => {
  const current = async (browser: Browser) => ((await (await browser.request('/api/auth/status')).json()) as { user: { mailLayout: string } }).user.mailLayout;
  const url = '/api/auth/mail-layout';
  const save = (mailLayout: string) => web.request(url, { method: 'PUT', headers, body: JSON.stringify({ mailLayout }) });
  assert.equal(await current(web), 'thread');
  assert.equal((await web.request(url, { method: 'PUT' })).status, 403);
  assert.equal((await new Browser(env.base).request(url, { method: 'PUT', headers })).status, 401);
  assert.equal((await save('list')).status, 200);
  assert.equal((await save('invalid')).status, 400);
  assert.equal(await current(await login('alice')), 'list');
  assert.equal(await current(await login('bob')), 'thread');
  assert.equal((await save('thread')).status, 200);
  assert.equal(await current(web), 'thread');
});
