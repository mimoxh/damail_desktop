import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import pg from 'pg';
import { setup, type Env } from './helpers.js';

let env: Env;
let webDist: string;
let workKey: string;
let workKeyId: number;
let archive: string;
let copies: Env['messages']['work'][];
let singles: Env['messages']['work'][];
const attachment = { index: 0, filename: 'memo.txt', contentType: 'text/plain', size: 4, cid: null, inline: false };

function request(route: string, key = env.apiKey.value) {
  return fetch(env.base + '/api/v1' + route, { headers: { authorization: `Bearer ${key}` } });
}

async function get(route: string, key?: string) {
  const res = await request(route, key);
  assert.equal(res.status, 200);
  return res.json();
}

before(async () => {
  webDist = await mkdtemp(path.join(tmpdir(), 'damail-spa-'));
  await writeFile(path.join(webDist, 'index.html'), '<title>DaMail</title>');
  env = await setup({ WEB_DIST: webDist });
  const { db, schema, accounts, messages } = env;
  const { generateApiKey, sha256 } = await import('../src/lib/crypto.js');
  workKey = generateApiKey();
  const [key] = await db.insert(schema.apiKeys).values({
    userId: env.users.alice.id, name: 'work', prefix: workKey.slice(0, 10), keyHash: sha256(workKey),
    scopes: ['read'], accountIds: [accounts.work.id],
  }).returning();
  workKeyId = key.id;

  const [allMail] = await db.insert(schema.folders).values({ accountId: accounts.work.id, path: 'All Mail', name: 'All Mail' }).returning();
  archive = allMail.path;
  await db.update(schema.folders).set({ path: 'Private/INBOX' }).where(eq(schema.folders.id, messages.home.folderId));
  await db.update(schema.messages).set({ fromAddress: 'private@local.test' }).where(eq(schema.messages.id, messages.home.id));

  const shared = { subject: 'paging shared', threadId: 'shared', messageId: '<shared@local.test>', fromAddress: 'member@corp.example', uid: 2 };
  const day = (n: number) => new Date(Date.UTC(2024, 0, n));
  copies = await db.insert(schema.messages).values([
    { ...shared, accountId: accounts.work.id, folderId: messages.work.folderId, date: day(5), seen: true },
    { ...shared, accountId: accounts.work.id, folderId: allMail.id, date: day(2), seen: true },
    { ...shared, accountId: accounts.home.id, folderId: messages.home.folderId, date: day(1), flagged: true },
  ]).returning();
  singles = await db.insert(schema.messages).values([4, 4, 3].map((n, i) => ({
    subject: `paging ${i}`, accountId: accounts.work.id, folderId: allMail.id, threadId: `single-${i}`, uid: i + 3, date: day(n),
  }))).returning();
  // 版本要和当前规则一致，否则保存安全设置触发的后台补算会把它当成过期结果重算成 safe
  const { currentRules } = await import('../src/services/security.js');
  const { fingerprint } = await currentRules();
  await db.insert(schema.messageSecurity).values({ messageId: copies[2].id, verdict: 'dangerous', score: 90, signals: [], version: fingerprint });
  await db.insert(schema.messageInsights).values({
    messageId: copies[0].id, category: 'work', priority: 'high', summary: '', model: 'test',
    extracted: { codes: [], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] },
  });
  await db.insert(schema.messages).values(Array.from({ length: 201 }, (_, i) => ({
    subject: 'preview', accountId: accounts.work.id, folderId: allMail.id, threadId: 'preview', uid: 10 + i, date: day(1),
    textBody: 'cached preview', attachments: [attachment], truncated: true,
  })));
});

after(async () => {
  await env.close();
  await rm(webDist, { recursive: true });
});

test('/me returns the scopes and mailbox range of the current key', async () => {
  assert.deepEqual(await get('/me'), { kind: 'apiKey', scopes: ['read', 'draft', 'send'], accountIds: null, keyId: env.apiKey.row.id });
  assert.deepEqual(await get('/me', workKey), { kind: 'apiKey', scopes: ['read'], accountIds: [env.accounts.work.id], keyId: workKeyId });
});

test('the SPA is served for web pages and unknown API routes return JSON 404', async () => {
  assert.match((await fetch(env.base + '/inbox')).headers.get('content-type')!, /text\/html/);
  const res = await request('/nope');
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type')!, /application\/json/);
  assert.deepEqual(await res.json(), { error: 'not found' });
});

test('/accounts exposes the configured sync window', async () => {
  const accounts = await get('/accounts', workKey);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].syncSinceDays, 90);
});

const paging = '/messages?q=subject:paging&dedupe=1&limit=2';

test('dedupe paginates groups once, including ties across a page boundary', async () => {
  const first = await get(paging);
  assert.ok(first.nextCursor);
  assert.deepEqual(first.items.map((m: { id: number }) => m.id), [copies[0].id, singles[1].id]);
  const shared = first.items[0];
  assert.deepEqual(shared.copies, [
    { id: copies[1].id, accountId: env.accounts.work.id, folder: archive },
    { id: copies[2].id, accountId: env.accounts.home.id, folder: 'Private/INBOX' },
  ]);
  assert.equal(shared.seen, false);
  assert.equal(shared.flagged, true);
  assert.deepEqual(first.items[1].copies, []);
  const second = await get(paging + '&cursor=' + first.nextCursor);
  assert.deepEqual(second.items.map((m: { id: number }) => m.id), [singles[0].id, singles[2].id]);
  assert.equal(second.nextCursor, null);
});

test('copies, flags and risk only reflect mailboxes visible to the key', async () => {
  const page = await get(paging, workKey);
  const serialized = JSON.stringify(page);
  assert.ok(!serialized.includes(`"accountId":${env.accounts.home.id},`));
  assert.ok(!serialized.includes(env.accounts.home.email));
  assert.ok(!serialized.includes('Private/INBOX'));
  assert.deepEqual(page.items[0].copies, [{ id: copies[1].id, accountId: env.accounts.work.id, folder: archive }]);
  assert.equal(page.items[0].seen, true);
  assert.equal(page.items[0].flagged, false);
  assert.equal(page.items[0].priority, 'high');
  assert.ok(!('risk' in page.items[0]));
});

test('a dangerous copy marks the representative and lowers its priority', async () => {
  const page = await get(paging);
  assert.equal(page.items[0].risk, 'dangerous');
  assert.equal(page.items[0].priority, 'normal');
  const flat = await get('/messages?q=subject:shared&dedupe=true');
  assert.equal(flat.items.length, 3);
  assert.equal(flat.items[2].risk, 'dangerous');
  assert.ok(!('copies' in flat.items[0]));
});

test('an AI phishing verdict on a copy raises the risk of the whole group', async (t) => {
  const { db, schema, accounts, messages } = env;
  const mail = { subject: 'aiverdict', threadId: 'aiverdict', messageId: '<ai@local.test>', fromAddress: 'member@corp.example', uid: 900 };
  const rows = await db.insert(schema.messages).values([
    { ...mail, accountId: accounts.work.id, folderId: messages.work.folderId, date: new Date('2024-02-02') },
    { ...mail, accountId: accounts.home.id, folderId: messages.home.folderId, date: new Date('2024-02-01') },
  ]).returning();
  t.after(() => db.delete(schema.messages).where(inArray(schema.messages.id, rows.map((r) => r.id))));
  await db.insert(schema.messageInsights).values({
    messageId: rows[1].id, category: 'work', priority: 'normal', summary: '', model: 'test',
    extracted: { codes: [], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] },
    phishing: { verdict: 'dangerous', score: 90, reasons: [] },
  });
  const { backfillSecurity, saveSecuritySettings } = await import('../src/services/security.js');
  await saveSecuritySettings({ mode: 'ai' });
  // 保存设置会在后台补算安全检测，等它跑完，别影响后面的测试
  t.after(async () => {
    await saveSecuritySettings({ mode: 'rules' });
    await backfillSecurity();
  });
  const { items } = await get('/messages?q=subject:aiverdict&dedupe=1');
  assert.deepEqual(items.map((m: { id: number; risk?: string }) => [m.id, m.risk]), [[rows[0].id, 'dangerous']]);
});

test('dedupe returns complete rows and a cursor when a message is deleted mid-request', async (t) => {
  const { db, schema, messages } = env;
  const rows = await db.insert(schema.messages).values([3, 2, 1].map((n) => ({
    subject: 'midway', accountId: messages.work.accountId, folderId: messages.work.folderId, threadId: `midway-${n}`, uid: 910 + n,
    date: new Date(Date.UTC(2024, 1, n)),
  }))).returning();
  t.after(() => db.delete(schema.messages).where(inArray(schema.messages.id, rows.map((r) => r.id))));
  // 分组查询一返回就删掉本页最后一封，再让服务端继续取详情
  const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  let deleted = false;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
    const result = original.apply(this, args);
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text;
    if (deleted || !text?.includes('GROUP BY mail_key') || !(result instanceof Promise)) return result;
    deleted = true;
    return result.then(async (res) => {
      await db.delete(schema.messages).where(eq(schema.messages.id, rows[1].id));
      return res;
    });
  });
  const url = '/messages?q=subject:midway&dedupe=1&limit=2';
  const first = await get(url);
  assert.ok(deleted);
  assert.deepEqual(first.items.map((m: { id: number }) => m.id), [rows[0].id, rows[1].id]);
  const second = await get(url + '&cursor=' + first.nextCursor);
  assert.deepEqual(second.items.map((m: { id: number }) => m.id), [rows[2].id]);
});

test('include returns only requested cached fields and caps pages with text at 50', async () => {
  const url = '/messages?q=subject:preview&limit=500';
  for (const suffix of ['', '&include=,unknown']) {
    const { items } = await get(url + suffix);
    assert.equal(items.length, 200);
    for (const field of ['attachments', 'text', 'truncated']) assert.ok(!(field in items[0]));
  }
  const meta = await get(url + '&include=attachments,unknown');
  assert.equal(meta.items.length, 200);
  assert.deepEqual(meta.items[0].attachments, [attachment]);
  assert.ok(!('text' in meta.items[0]));
  assert.equal(meta.items[0].truncated, true);
  const preview = await get(url + '&dedupe=1&include=text,attachments');
  assert.equal(preview.items.length, 50);
  assert.equal(preview.items[0].text, 'cached preview');
  assert.deepEqual(preview.items[0].attachments, [attachment]);
  assert.equal(preview.items[0].truncated, true);
});

test('contacts retain autocomplete and paginate only visible addresses', async () => {
  const q = 'private';
  assert.deepEqual(await get('/contacts?q=' + q), [{ address: 'private@local.test' }]);
  assert.deepEqual(await get('/contacts?q=' + q, workKey), []);
  assert.deepEqual(await get('/contacts?page=1&q=' + q, workKey), { total: 0, items: [] });
  const page = await get('/contacts?page=1&sort=recent&people=1&q=' + q);
  assert.equal(page.total, 1);
  assert.equal(page.items[0].address, 'private@local.test');
  assert.equal(page.items[0].received, 1);
  assert.equal(page.items[0].ignored, false);
});

test('contact pages do not repeat or skip addresses with equal counts and dates', async (t) => {
  const { db, schema, accounts } = env;
  const [sent] = await db.insert(schema.folders).values({ accountId: accounts.work.id, path: 'Sent', name: 'Sent', specialUse: '\\Sent' }).returning();
  t.after(() => db.delete(schema.folders).where(eq(schema.folders.id, sent.id)));
  const to = Array.from({ length: 300 }, (_, i) => ({ name: '', address: `tie${(i * 7919) % 300}@local.test` }));
  await db.insert(schema.messages).values({ accountId: accounts.work.id, folderId: sent.id, threadId: 'tie', uid: 1, date: new Date('2024-01-01'), to });
  for (const sort of ['count', 'recent', 'sent']) {
    const seen = new Set<string>();
    for (let page = 1; page <= 30; page++) {
      const { items } = await get(`/contacts?q=tie&pageSize=10&sort=${sort}&page=${page}`);
      for (const c of items) seen.add(c.address);
    }
    assert.equal(seen.size, 300, sort);
  }
});

test('invalid numeric queries use the defaults', async () => {
  for (const value of ['1.5', '-1']) {
    assert.deepEqual(await get('/contacts?page=' + value), []);
    assert.deepEqual(await get('/contacts?page=1&pageSize=' + value), await get('/contacts?page=1'));
    assert.deepEqual(await get('/subscriptions?page=' + value), await get('/subscriptions'));
    assert.deepEqual(await get('/subscriptions?page=1&days=' + value), await get('/subscriptions?page=1'));
    assert.equal((await get('/messages?limit=' + value)).items.length, 30);
    assert.equal((await get(`/messages?account=${value}&folder=${value}`)).items.length, 30);
  }
});

test('malformed cursors return the first page in both search modes', async () => {
  const date = '2024-01-01T00:00:00.000Z';
  const invalid = ['abc', '1.5', '-1', '0', '1|2', String(Number.MAX_SAFE_INTEGER + 1)].map((id) => date + '|' + id);
  invalid.push('0|1', '2024-02-31T00:00:00.000Z|1', '0000-01-01T00:00:00.000Z|1');
  for (const url of [paging, '/messages?q=subject:paging&limit=2']) {
    const first = await get(url);
    for (const raw of invalid) {
      const cursor = Buffer.from(raw).toString('base64url');
      assert.deepEqual(await get(url + '&cursor=' + cursor), first);
    }
  }
});
