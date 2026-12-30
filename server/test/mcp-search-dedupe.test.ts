/**
 * MCP 的 search_emails：同一封邮件在多个文件夹（Gmail 标签）或多个邮箱里只返回一条，其他副本列在 copies 里。
 * 副本日期相同时优先收件箱、「所有邮件」靠后：归档会跳过已经在「所有邮件」里的那一份。
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { callTool, setup, type Env } from './helpers.js';

type Item = { id: number; subject: string; folder: string; seen: boolean; flagged: boolean; copies?: { id: number; accountId: number; folder: string }[] };
type Page = { items: Item[]; nextCursor: string | null };

let env: Env;
const ids: Record<string, number> = {};

async function search(args: Record<string, unknown>): Promise<Page> {
  const { json } = await callTool(env, env.apiKey.value, 'search_emails', args);
  assert.ok(!json.result?.isError, JSON.stringify(json));
  return JSON.parse(json.result!.content![0]!.text);
}

before(async () => {
  env = await setup();
  const { db, schema, accounts, messages } = env;
  const accountId = accounts.work.id;
  const folder = async (path: string, specialUse: string | null) =>
    (await db.insert(schema.folders).values({ accountId, path, name: path, specialUse, syncEnabled: true }).returning())[0]!.id;
  const inbox = messages.work.folderId;
  const sent = await folder('[Gmail]/Sent Mail', '\\Sent');
  const all = await folder('[Gmail]/All Mail', '\\All');
  const starred = await folder('[Gmail]/Starred', '\\Flagged');
  const important = await folder('[Gmail]/Important', null);

  let uid = 100;
  const add = async (key: string, subject: string, day: number, folderId: number, extra: Partial<typeof schema.messages.$inferInsert> = {}) => {
    const [row] = await db
      .insert(schema.messages)
      .values({
        accountId, folderId, uid: uid++, threadId: `t-${subject}`, messageId: `<${subject}@local.test>`, subject,
        fromAddress: 'me@example.com', date: new Date(Date.UTC(2026, 0, day)), seen: true, ...extra,
      })
      .returning();
    ids[key] = row!.id;
  };
  // 汇总文件夹的副本放在最后插入，id 最大：只按 id 选的话会选中它们
  await add('sent', 'dup sent', 9, sent);
  await add('sentAll', 'dup sent', 9, all);
  await add('sentStarred', 'dup sent', 9, starred, { flagged: true });
  await add('inbox', 'dup inbox', 8, inbox, { seen: false });
  await add('inboxAll', 'dup inbox', 8, all);
  await add('archived', 'dup archived', 7, all);
  await add('archivedImportant', 'dup archived', 7, important);
  await add('single', 'dup single', 6, inbox);
  await add('crossWork', 'dup cross', 5, inbox);
  await add('crossHome', 'dup cross', 5, messages.home.folderId, { accountId: accounts.home.id });
});

after(() => env.close());

test('每封邮件只返回一条，收件箱和普通文件夹优先，其他副本列在 copies 里', async () => {
  const { items, nextCursor } = await search({ query: 'subject:dup' });
  assert.equal(nextCursor, null);
  assert.deepEqual(items.map((m) => m.id), [ids.sent, ids.inbox, ids.archived, ids.single, ids.crossHome]);
  assert.equal(items[0]!.folder, '[Gmail]/Sent Mail');
  const accountId = env.accounts.work.id;
  assert.deepEqual(items[0]!.copies, [
    { id: ids.sentAll, accountId, folder: '[Gmail]/All Mail' },
    { id: ids.sentStarred, accountId, folder: '[Gmail]/Starred' },
  ]);
  assert.deepEqual(items[2]!.copies, [{ id: ids.archivedImportant, accountId, folder: '[Gmail]/Important' }]);
  assert.ok(!('copies' in items[3]!));
  assert.deepEqual(items[4]!.copies, [{ id: ids.crossWork, accountId, folder: 'INBOX' }]);
  assert.equal(items[0]!.flagged, true);
  assert.equal(items[1]!.seen, false);
});

test('翻页不会重复，也不会漏掉', async () => {
  const seen: number[] = [];
  let cursor: string | undefined;
  do {
    const page = await search({ query: 'subject:dup', limit: 1, cursor });
    seen.push(...page.items.map((m) => m.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor && seen.length < 20);
  assert.deepEqual(seen, [ids.sent, ids.inbox, ids.archived, ids.single, ids.crossHome]);
});

test('只合并符合搜索条件的副本', async () => {
  const sent = await search({ query: 'subject:"dup sent" folder:sent' });
  assert.deepEqual(sent.items.map((m) => m.id), [ids.sent]);
  assert.ok(!('copies' in sent.items[0]!));
  const others = await search({ query: 'subject:"dup sent" -folder:sent' });
  assert.deepEqual(others.items.map((m) => m.id), [ids.sentAll]);
  const work = await search({ query: 'subject:"dup cross"', account_id: env.accounts.work.id });
  assert.deepEqual(work.items.map((m) => m.id), [ids.crossWork]);
  assert.ok(!('copies' in work.items[0]!));
});

test('没有搜索语句时也合并', async () => {
  const { items } = await search({ limit: 50 });
  assert.equal(items.filter((m) => m.subject.startsWith('dup')).length, 5);
});
