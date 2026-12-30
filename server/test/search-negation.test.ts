/**
 * 搜索里的排除条件：每种前缀前面加 - 都是「不要这些」，不能当成包含；
 * 没有发件人、没有 AI 分析的邮件不会被误排除，默认不含垃圾箱和垃圾邮件的范围不受影响。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { MAX_QUERY_CONDITIONS, parseSearchQuery } from '../src/lib/search-query.js';
import { setup, type Env } from './helpers.js';

const NOW = new Date(2026, 10, 12, 15, 30);
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();

describe('解析', () => {
  test('排除的条件单独存放，和包含的互不影响', () => {
    const q = parseSearchQuery('from:a -from:b -to:c -subject:"d e" -account:f folder:inbox -folder:g -category:Finance -priority:HIGH -label:h', NOW);
    assert.deepEqual([q.from, q.notFrom], [['a'], ['b']]);
    assert.deepEqual([q.to, q.notTo], [[], ['c']]);
    assert.deepEqual([q.subject, q.notSubject], [[], ['d e']]);
    assert.deepEqual([q.account, q.notAccount], [[], ['f']]);
    assert.deepEqual([q.folder, q.notFolder], [['inbox'], ['g']]);
    assert.deepEqual([q.category, q.notCategory], [[], ['finance']]);
    assert.deepEqual([q.priority, q.notPriority], [[], ['high']]);
    assert.deepEqual([q.label, q.notLabel], [[], ['h']]);
  });

  test('日期：两种写法同时出现时都保留', () => {
    const q = parseSearchQuery('after:2026-01-01 -after:2026-03-01 before:2026-02-01 -before:2026-01-15', NOW);
    assert.deepEqual(
      [q.after, q.notAfter, q.before, q.notBefore].map((d) => d?.getTime()),
      [day(2026, 1, 1), day(2026, 3, 1), day(2026, 2, 1), day(2026, 1, 15)],
    );
    assert.equal(parseSearchQuery('-since:today', NOW).notAfter?.getTime(), day(2026, 11, 12));
  });

  test('from:a 和 -from:a 是两个条件，排除的也计入上限', () => {
    const q = parseSearchQuery('from:a -from:a -from:A');
    assert.deepEqual([q.from, q.notFrom], [['a'], ['a']]);
    const many = Array.from({ length: MAX_QUERY_CONDITIONS }, (_, i) => `-from:x${i}`).join(' ');
    assert.equal(parseSearchQuery(many).notFrom.length, MAX_QUERY_CONDITIONS);
    for (const extra of ['-to:a', '-category:work', '-after:today', '-before:today']) assert.throws(() => parseSearchQuery(`${many} ${extra}`), extra);
  });
});

describe('查询结果', () => {
  let env: Env;
  let search: (q: string) => Promise<string[]>;

  before(async () => {
    env = await setup();
    const { db, schema } = env;
    const accountId = env.accounts.work.id;
    const folder = async (path: string, specialUse: string | null) =>
      (await db.insert(schema.folders).values({ accountId, path, name: path, specialUse, syncEnabled: true }).returning())[0]!.id;
    const inbox = env.messages.work.folderId;
    const project = await folder('Project', null);
    const trash = await folder('Trash', '\\Trash');
    const junk = await folder('Junk', '\\Junk');
    await db.delete(schema.messages);
    let uid = 100;
    const add = async (
      subject: string,
      o: Partial<typeof schema.messages.$inferInsert> & { insight?: { category: string; priority: string }; dangerous?: boolean } = {},
    ) => {
      const { insight, dangerous, ...m } = o;
      const [row] = await db
        .insert(schema.messages)
        .values({ accountId, folderId: inbox, uid: uid++, threadId: `t-${subject}`, messageId: `<${subject}@local.test>`, subject, fromAddress: 'bob@example.com', date: new Date(2026, 0, 10, 12), searchText: 'neg', ...m })
        .returning();
      if (insight) await db.insert(schema.messageInsights).values({ messageId: row!.id, summary: '', needsReply: false, extracted: { codes: [], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] }, model: 'test', ...insight });
      if (dangerous) await db.insert(schema.messageSecurity).values({ messageId: row!.id, verdict: 'dangerous', score: 90, signals: [], version: 'test' });
    };
    await add('alice', { fromName: 'Alice', fromAddress: 'alice@example.com', to: [{ address: 'team@example.com' }], insight: { category: 'finance', priority: 'high' } });
    await add('bob', { date: new Date(2026, 1, 10, 12), insight: { category: 'work', priority: 'low' } });
    await add('nobody', { fromAddress: null, date: new Date(2026, 2, 10, 12) });
    await add('project', { folderId: project });
    await add('phish', { insight: { category: 'marketing', priority: 'high' }, dangerous: true });
    await add('trashed', { folderId: trash });
    await add('junked', { folderId: junk, insight: { category: 'verification', priority: 'normal' } });
    await add('home', { accountId: env.accounts.home.id, folderId: env.messages.home.folderId });
    const mail = await import('../src/services/mail.js');
    search = async (q) => {
      const args = { scope: { accountIds: null }, q: `neg ${q}`, limit: 100 };
      const [list, threads] = [await mail.searchMessages(args), await mail.listThreads(args)];
      const subjects = list.items.map((m) => m.subject).sort();
      assert.deepEqual(threads.items.map((t) => t.subject).sort(), subjects, '会话列表和邮件列表的筛选一致');
      return subjects;
    };
  });

  after(async () => {
    await env?.close();
  });

  const ALL = ['alice', 'bob', 'home', 'nobody', 'phish', 'project'];
  const without = (...x: string[]) => ALL.filter((s) => !x.includes(s));

  test('默认范围不含垃圾箱和垃圾邮件', async () => {
    assert.deepEqual(await search(''), ALL);
  });

  test('发件人、收件人、主题、邮箱', async () => {
    assert.deepEqual(await search('-from:alice'), without('alice'));
    assert.deepEqual(await search('-from:example.com'), ['nobody'], '没有发件人的邮件不会被排除');
    assert.deepEqual(await search('from:example.com -from:alice'), without('alice', 'nobody'));
    assert.deepEqual(await search('-to:team@example.com'), without('alice'));
    assert.deepEqual(await search('-subject:bob -subject:alice'), without('alice', 'bob'));
    assert.deepEqual(await search('-account:home@local.test'), without('home'));
  });

  test('文件夹：排除不算指定了文件夹，垃圾箱和垃圾邮件仍然不出现', async () => {
    assert.deepEqual(await search('-folder:project'), without('project'));
    assert.deepEqual(await search('-folder:inbox'), ['project']);
    assert.deepEqual(await search('-folder:archive'), ALL);
    assert.deepEqual(await search('-folder:sent'), ALL);
    assert.deepEqual(await search('folder:trash -folder:project'), ['trashed']);
  });

  test('分类和优先级：没有分析过的邮件保留；排除验证码不会带出垃圾邮件', async () => {
    assert.deepEqual(await search('-category:finance'), without('alice'));
    assert.deepEqual(await search('-category:verification'), ALL);
    assert.deepEqual(await search('category:verification'), ['junked']);
    assert.deepEqual(await search('category:finance -category:work'), ['alice']);
    // 危险邮件的高优先级按普通算，和 priority:high 的口径一致
    assert.deepEqual(await search('priority:high'), ['alice']);
    assert.deepEqual(await search('-priority:high'), without('alice'));
    assert.deepEqual(await search('-priority:low -priority:normal'), without('bob', 'phish'));
  });

  test('日期', async () => {
    assert.deepEqual(await search('-after:2026-02-10'), without('bob', 'nobody'));
    assert.deepEqual(await search('-before:2026-02-10'), ['bob', 'nobody']);
    assert.deepEqual(await search('after:2026-02-01 -after:2026-03-01'), ['bob']);
    assert.deepEqual(await search('before:2026-03-01 -before:2026-02-01'), ['bob']);
  });
});
