/**
 * 搜索的长度、条件数、执行时间和并发上限：REST 和 MCP 都要在查数据库之前拒绝超限的查询，
 * 搜索的并发和排队上限，正常搜索和其他请求不受影响。
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { callTool, mcp, setup, type Env } from './helpers.js';

let env: Env;
let config: typeof import('../src/config.js').config;
const words = (n: number) => Array.from({ length: n }, (_, i) => `kw${i}x`).join(' ');
const FULL = words(30);

before(async () => {
  env = await setup();
  ({ config } = await import('../src/config.js'));
  await env.db.update(env.schema.apiKeys).set({ scopes: ['read', 'organize'] }).where(eq(env.schema.apiKeys.id, env.apiKey.row.id));
  // 每封都包含全部关键词，索引帮不上忙，用来触发超时
  await env.db.execute(sql`
    INSERT INTO messages (account_id, folder_id, uid, thread_id, subject, date, search_text)
    SELECT ${env.accounts.work.id}, ${env.messages.work.folderId}, 100 + g, 'bulk-' || g, 'bulk ' || g, now() - g * interval '1 minute', ${`${'filler '.repeat(400)}${FULL}`}
    FROM generate_series(1, 1500) g`);
});
after(() => env.close());

async function rest(path: string, init: RequestInit = {}) {
  const res = await fetch(`${env.base}/api/v1${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env.apiKey.value}`, 'content-type': 'application/json', 'accept-language': 'zh-CN' },
  });
  return { status: res.status, body: (await res.json()) as { error?: string; items?: { id: number }[]; nextCursor?: string | null } };
}
const get = (path: string, q: string, extra = '') => rest(`${path}?q=${encodeURIComponent(q)}${extra}`);
const search = async (args: Record<string, unknown>) => {
  const { json } = await callTool(env, env.apiKey.value, 'search_emails', args);
  return { isError: Boolean(json.result?.isError), text: json.result?.content?.[0]?.text ?? '' };
};

const REST_SEARCHES: [string, string][] = [
  ['/messages', ''],
  ['/messages', '&dedupe=1'],
  ['/threads', ''],
  ['/threads', '&group=message'],
  ['/threads', '&view=waiting'],
];

describe('REST', () => {
  test('到上限可以搜，超出返回 400', async () => {
    for (const [path, extra] of REST_SEARCHES) {
      const ok = await get(path, FULL, `&limit=5${extra}`);
      assert.equal(ok.status, 200, path + extra);
      assert.equal(ok.body.items!.length, 5, path + extra);
      const many = await get(path, `${FULL} from:x`, extra);
      assert.equal(many.status, 400, path + extra);
      assert.match(many.body.error!, /最多 30 个/);
      const long = await get(path, 'a'.repeat(2001), extra);
      assert.equal(long.status, 400, path + extra);
      assert.match(long.body.error!, /最多 2000 个字符/);
      assert.equal((await get(path, 'a'.repeat(2000), extra)).status, 200, path + extra);
    }
  });

  test('全部标为已读同样受限，超限时不改动邮件', async () => {
    for (const q of [`${FULL} extra`, 'a'.repeat(2001)]) {
      const res = await rest('/threads/mark-read', { method: 'POST', body: JSON.stringify({ q }) });
      assert.equal(res.status, 400);
      assert.match(res.body.error!, /最多/);
    }
    const [row] = await env.db.select({ seen: env.schema.messages.seen }).from(env.schema.messages).where(eq(env.schema.messages.id, env.messages.work.id));
    assert.equal(row!.seen, false);
  });

  test('正常搜索和重复的关键词', async () => {
    const res = await get('/messages', 'subject:work-mail from:sender@example.com after:7d');
    assert.deepEqual(res.body.items!.map((m) => m.id), [env.messages.work.id]);
    assert.equal((await get('/messages', 'kw0x '.repeat(400), '&limit=1')).status, 200);
  });
});

describe('MCP', () => {
  test('到上限可以搜，超出返回说明', async () => {
    assert.equal((await search({ query: FULL, limit: 1 })).isError, false);
    const many = await search({ query: `${FULL} extra` });
    assert.equal(many.isError, true);
    assert.match(many.text, /^搜索条件过多，最多 30 个/);
    const long = await search({ query: 'a'.repeat(2001) });
    assert.equal(long.isError, true);
    assert.match(long.text, /最多 2000 个字符/);
    assert.equal((await search({ query: 'a'.repeat(2000) })).isError, false);
  });

  test('超大查询直接拒绝，不进入解析和数据库', async () => {
    const res = await search({ query: 'a '.repeat(1024 * 1024) });
    assert.equal(res.isError, true);
    assert.match(res.text, /最多 2000 个字符/);
  });

  test('cursor、thread_id 有上限，正常翻页不受影响', async () => {
    assert.equal((await search({ cursor: 'a'.repeat(201) })).isError, true);
    const first = JSON.parse((await search({ query: 'kw0x', limit: 2 })).text) as { items: { id: number }[]; nextCursor: string };
    const second = JSON.parse((await search({ query: 'kw0x', limit: 2, cursor: first.nextCursor })).text) as { items: { id: number }[] };
    assert.equal(new Set([...first.items, ...second.items].map((m) => m.id)).size, 4);
    const thread = await callTool(env, env.apiKey.value, 'get_thread', { thread_id: 'a'.repeat(2001) });
    assert.equal(thread.json.result?.isError, true);
  });

  test('工具定义里带上长度上限', async () => {
    const { json } = await mcp(env, env.apiKey.value, 'tools/list');
    const tool = json.result!.tools!.find((t) => t.name === 'search_emails') as unknown as { inputSchema: { properties: { query: { maxLength: number } } } };
    assert.equal(tool.inputSchema.properties.query.maxLength, 2000);
  });
});

describe('并发', () => {
  let gate: typeof import('../src/services/search-timeout.js').searchGate;
  let waitMs: number;
  before(async () => {
    gate = (await import('../src/services/search-timeout.js')).searchGate;
    waitMs = gate.limits.waitMs;
  });
  afterEach(() => {
    gate.limits.waitMs = waitMs;
    assert.deepEqual(gate.status, { running: 0, waiting: 0 });
  });

  /** 大量搜索进行时反复发普通请求：都要在搜索结束前返回，搜索占用的连接不超过上限 */
  async function underLoad<T>(load: Promise<T>) {
    let done = false;
    const result = load.finally(() => (done = true));
    while (!gate.status.waiting && !done) await new Promise((r) => setTimeout(r, 5));
    let served = 0;
    while (!done) {
      const started = Date.now();
      for (const path of ['/accounts', '/threads', '/stats']) assert.equal((await rest(path)).status, 200);
      assert.ok(Date.now() - started < 2000, `普通请求等了 ${Date.now() - started} ms`);
      assert.ok(gate.status.running <= 2);
      served++;
    }
    assert.ok(served > 0);
    return result;
  }

  test('一个 MCP 请求批量发 20 个搜索，普通请求照常返回', async () => {
    gate.limits.waitMs = 1500;
    const calls = Array.from({ length: 20 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search_emails', arguments: { query: FULL } } }));
    const res = await underLoad(
      fetch(`${env.base}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${env.apiKey.value}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify(calls),
      }),
    );
    const replies = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }[];
    assert.equal(replies.length, 20);
    const failed = replies.filter((r) => r.result.isError);
    assert.ok(failed.length > 0 && failed.length < 20);
    for (const r of failed) assert.match(r.result.content[0]!.text, /搜索繁忙|Search is busy/);
  });

  test('并发发 30 个 REST 搜索，超出排队上限的返回 429，普通请求照常返回', async () => {
    gate.limits.waitMs = 1500;
    const all = await underLoad(Promise.all(Array.from({ length: 30 }, (_, i) => get(REST_SEARCHES[i % 4]![0], FULL, REST_SEARCHES[i % 4]![1]))));
    const count = (status: number) => all.filter((r) => r.status === status).length;
    // 2 个执行、20 个排队，其余立即拒绝；执行期间可能有晚到的请求补上空位
    assert.ok(count(429) >= 1 && count(429) <= 8, `429: ${count(429)}`);
    assert.ok(count(503) > 0 && count(200) > 0);
    assert.equal(count(200) + count(429) + count(503), 30);
    assert.match(all.find((r) => r.status === 429)!.body.error!, /同时进行的搜索太多/);
  });

  test('少量并发搜索全部成功', async () => {
    const all = await Promise.all(Array.from({ length: 12 }, () => get('/messages', 'subject:work-mail')));
    assert.deepEqual(all.map((r) => r.body.items?.[0]?.id), Array.from({ length: 12 }, () => env.messages.work.id));
  });

  test('AI 搜索的候选召回也受限；失败后名额恢复', async () => {
    const { runSearch } = await import('../src/services/search-timeout.js');
    const { searchCandidates } = await import('../src/services/mail.js');
    const pending = searchCandidates({ accountIds: null }, '', [['kw0x']], 5);
    while (!gate.status.running) await new Promise((r) => setImmediate(r));
    assert.equal((await pending).length, 5);
    for (let i = 0; i < 6; i++) await assert.rejects(runSearch(true, (conn) => conn.execute(sql`SELECT 1/0`)));
  });
});

describe('执行超时', () => {
  before(() => {
    config.searchTimeoutMs = 20;
  });
  after(() => {
    config.searchTimeoutMs = 15_000;
  });

  test('搜索超时返回 503 和说明，不泄露 SQL', async () => {
    for (const [path, extra] of REST_SEARCHES) {
      const res = await get(path, FULL, extra);
      assert.equal(res.status, 503, path + extra);
      assert.match(res.body.error!, /^搜索用时过长/);
    }
    const marked = await rest('/threads/mark-read', { method: 'POST', body: JSON.stringify({ q: FULL }) });
    assert.equal(marked.status, 503);
    const tool = await search({ query: FULL });
    assert.equal(tool.isError, true);
    assert.match(tool.text, /^搜索用时过长/);
  });

  test('只作用于搜索：没有搜索词的列表和其他查询不限时', async () => {
    const { pool } = await import('../src/db/index.js');
    // 超时后的连接回到池里，设置不能残留
    const clients = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    try {
      for (const c of clients) assert.equal((await c.query('SHOW statement_timeout')).rows[0].statement_timeout, '0');
      await clients[0]!.query('SELECT pg_sleep(0.05)');
    } finally {
      for (const c of clients) c.release();
    }
    config.searchTimeoutMs = 1;
    assert.equal((await rest('/messages?limit=200&dedupe=1')).status, 200);
    assert.equal((await rest('/threads?view=all')).status, 200);
  });
});
