/** 长邮件：关键词和排除词覆盖完整正文；旧版本截断过的邮件在后台补齐 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { setup, type Env } from './helpers.js';

let env: Env;
let mail: typeof import('../src/services/mail.js');
let ingest: typeof import('../src/services/ingest.js');
let grams: typeof import('../src/services/message-grams.js');
let search: typeof import('../src/services/search-text.js');
const scope = { accountIds: null };

before(async () => {
  env = await setup();
  mail = await import('../src/services/mail.js');
  ingest = await import('../src/services/ingest.js');
  grams = await import('../src/services/message-grams.js');
  search = await import('../src/services/search-text.js');
});
after(() => env?.close());

const LONG = '开头票据\r\n' + ('z'.repeat(80) + '\r\n').repeat(405) + '末尾合同号';
const mime = (uid: number, body: string) =>
  Buffer.from(`From: Bob <Bob@x.test>\r\nTo: c@x.test\r\nSubject: longmail\r\nMessage-ID: <long-${uid}@x.test>\r\nDate: Thu, 01 Jan 2026 00:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`);
const input = (uid: number, body = LONG) => {
  const { accountId, folderId } = env.messages.work;
  return { accountId, folderId, uid, source: mime(uid, body), flags: [] };
};
const rowOf = async (id: number) => (await env.db.query.messages.findFirst({ where: eq(env.schema.messages.id, id) }))!;
const remove = (id: number) => env.db.delete(env.schema.messages).where(eq(env.schema.messages.id, id));
/** 会话列表和邮件列表的命中数 */
const hits = async (q: string) => [(await mail.listThreads({ scope, q })).items.length, (await mail.searchMessages({ scope, q })).items.length];

async function assertFullySearchable() {
  assert.deepEqual(await hits('开头票据'), [1, 1]);
  assert.deepEqual(await hits('末尾合同号'), [1, 1]);
  assert.deepEqual(await hits('合同'), [1, 1], '短词索引也要覆盖末尾');
  assert.deepEqual(await hits('开头票据 -末尾合同号'), [0, 0]);
}

test('逐封入库、批量入库、补齐原件后，正文末尾都能搜到', async () => {
  await grams.backfillGrams();
  const one = await ingest.ingestMessage(input(6001));
  await assertFullySearchable();
  await remove(one.id);

  const [many] = await ingest.ingestBatch([input(6002)], { onSkip: () => {} });
  await assertFullySearchable();
  await remove(many!.id);

  const short = await ingest.ingestMessage(input(6003, '预览'));
  assert.deepEqual(await hits('末尾合同号'), [0, 0]);
  await ingest.restoreMessageContent(await rowOf(short.id), mime(6003, LONG));
  await assertFullySearchable();
  await remove(short.id);
});

test('旧版本截断过的邮件补齐后能搜到；没截断的不动，重复执行不再改写', async () => {
  const { messages } = env.schema;
  const { id } = await ingest.ingestMessage(input(6010));
  // 正文不到 30,000 字，加上主题、地址才超出：只差末尾几个字
  const edge = await ingest.ingestMessage(input(6011, 'y'.repeat(29_990) + '边界词尾'));
  const intact = await ingest.ingestMessage(input(6012, 'x'.repeat(40_000)));
  for (const m of [id, edge.id]) {
    const { searchText } = await rowOf(m);
    await env.db.update(messages).set({ searchText: searchText.slice(0, 30000) }).where(eq(messages.id, m));
  }
  await grams.backfillGrams();
  assert.deepEqual(await hits('末尾合同号'), [0, 0]);
  assert.deepEqual(await hits('开头票据 -末尾合同号'), [1, 1]);
  assert.deepEqual(await hits('边界词尾'), [0, 0]);

  const versions = async () => (await env.db.execute<{ id: string; v: string }>(sql`SELECT id, xmin::text AS v FROM messages ORDER BY id`)).rows;
  const versionOf = (rows: Awaited<ReturnType<typeof versions>>, m: number) => rows.find((r) => Number(r.id) === m)!.v;
  const old = await versions();
  await search.backfillSearchText();
  await assertFullySearchable();
  assert.deepEqual(await hits('边界词尾'), [1, 1]);
  const done = await versions();
  assert.notEqual(versionOf(done, id), versionOf(old, id));
  assert.equal(versionOf(done, intact.id), versionOf(old, intact.id));

  await search.backfillSearchText();
  assert.deepEqual(await versions(), done);
});
