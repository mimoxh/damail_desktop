/**
 * 会话列表分批取（issue #47）：普通列表从新到旧一批批取邮件再分组，带关键词时先找出全部匹配再分组。
 * 两种算法对同一批邮件的结果必须一样，翻页不能重复、不能漏，跨邮箱副本照常合并。
 */
import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import { after, before, describe, test } from 'node:test';
import type { ListOptions, ThreadSummary } from '../src/services/mail.js';
import { setup, type Env } from './helpers.js';

let env: Env;
let listThreads: typeof import('../src/services/mail.js').listThreads;
const all = { accountIds: null } as ListOptions['scope'];
const START = Date.UTC(2026, 0, 1);

/** 固定种子的随机数，失败时可以重现 */
function seeded(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
}

before(async () => {
  env = await setup();
  ({ listThreads } = await import('../src/services/mail.js'));
  const { schema, db } = env;
  const ids = [env.accounts.work.id, env.accounts.home.id];
  const boxes = await Promise.all(
    ids.map(async (accountId) => {
      const make = (path: string, specialUse: string) => ({ accountId, path, name: path, delimiter: '/', specialUse });
      return db
        .insert(schema.folders)
        .values([make('Paging-In', '\\Inbox'), make('Paging-Sent', '\\Sent'), make('Paging-Trash', '\\Trash')])
        .returning();
    }),
  );
  const rand = seeded(47);
  const pick = (n: number) => Math.floor(rand() * n);
  let uid = 1;
  const row = (box: number, folder: number, thread: string, mail: number, minutes: number) => ({
    accountId: ids[box]!,
    folderId: boxes[box]![folder]!.id,
    uid: uid++,
    threadId: `p${box}-${thread}`,
    messageId: `<m${mail}@paging.example>`,
    subject: `主题 ${mail}`,
    fromAddress: 'a@paging.example',
    seen: rand() < 0.7,
    flagged: rand() < 0.1,
    date: new Date(START + minutes * 60_000),
  });
  const values = [];
  for (let i = 0; i < 500; i++) {
    // 很多邮件时间相同，用来检验同一时间的先后和翻页
    const minutes = pick(150);
    const mail = pick(260);
    values.push(row(pick(2), [0, 0, 0, 1, 2][pick(5)]!, String(pick(140)), mail, minutes));
  }
  // 最新的一批：一个长会话包含 80 封，另一个邮箱里各自成一个会话，全部要并进长会话
  for (let i = 0; i < 80; i++) {
    values.push(row(0, 0, 'long', 1000 + i, 1000 + i), row(1, 0, `single-${i}`, 1000 + i, 1000 + i));
  }
  await db.insert(schema.messages).values(values);
  await db.execute(sql`UPDATE messages SET search_text = 'common ' || search_text`);
});
after(() => env.close());

async function pages(opts: Omit<ListOptions, 'scope'> & { scope?: ListOptions['scope'] }, limit: number) {
  const items: ThreadSummary[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 2000; n++) {
    const page = await listThreads({ scope: all, ...opts, limit, cursor });
    assert.ok(page.items.length <= limit);
    if (page.nextCursor) assert.equal(page.items.length, limit, '后面还有时，这一页应当是满的');
    items.push(...page.items);
    if (!page.nextCursor) return items.map((t) => ({ ...t, copyThreadIds: t.copyThreadIds?.slice().sort(), accountIds: t.accountIds.slice().sort() }));
    cursor = page.nextCursor;
  }
  throw new Error('翻页没有结束');
}

describe('会话列表分批取', () => {
  const cases: [string, () => Omit<ListOptions, 'scope'> & { scope?: ListOptions['scope'] }][] = [
    ['全部收件箱', () => ({ view: 'inbox' })],
    ['全部邮件', () => ({ view: 'all' })],
    ['已发送', () => ({ view: 'sent' })],
    ['未读', () => ({ view: 'unread' })],
    ['星标', () => ({ view: 'starred' })],
    ['只看未读', () => ({ view: 'inbox', q: 'is:unread' })],
    ['单个邮箱', () => ({ view: 'inbox', accountId: env.accounts.work.id })],
    ['只能看一个邮箱', () => ({ view: 'all', scope: { accountIds: [env.accounts.home.id] } as ListOptions['scope'] })],
    ['没有邮件', () => ({ view: 'junk', q: 'from:nobody' })],
  ];
  for (const [name, make] of cases) {
    test(`${name}：和一次算完全部的结果一样，不重复、不漏`, async () => {
      const opts = make();
      const expected = await pages({ ...opts, q: `${opts.q ?? ''} common`.trim() }, 100);
      if (name !== '没有邮件') assert.ok(expected.length > 20, `数据太少：${expected.length}`);
      for (const limit of [3, 50]) {
        const got = await pages(opts, limit);
        assert.deepEqual(got, expected, `每页 ${limit} 条`);
        assert.equal(new Set(got.map((t) => t.threadId)).size, got.length);
      }
    });
  }

  test('最新的一批几乎都被合并时，第一页照样取满', async () => {
    const { items, nextCursor } = await listThreads({ scope: all, view: 'inbox', limit: 5 });
    assert.equal(items.length, 5);
    assert.ok(nextCursor);
    const long = items.find((t) => t.threadId === 'p0-long');
    assert.equal(long?.copyThreadIds?.length, 80);
    assert.ok(items.every((t) => !t.threadId.includes('single')));
  });
});

test('数据库连接关闭即时编译', async () => {
  const { rows } = await env.db.execute(sql`SHOW jit`);
  assert.equal(rows[0]!.jit, 'off');
});
