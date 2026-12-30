/** 规则执行到一半数据库断开：已经推送过就不能整个任务重来 */
import assert from 'node:assert/strict';
import type net from 'node:net';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { setup, type Env } from './helpers.js';

let env: Env;
let jobs: typeof import('../src/services/jobs.js');
before(async () => {
  env = await setup();
  await import('../src/services/pipeline.js');
  jobs = await import('../src/services/jobs.js');
});
after(async () => {
  jobs?.stopJobs();
  await env?.close();
});

/** 第一次执行匹配的语句时断开所在的连接，返回断开的次数 */
function cutOnce(t: import('node:test').TestContext, pattern: RegExp) {
  const real = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  let cut = 0;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client & { connection: { stream: net.Socket } }, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    if (!cut && pattern.test(typeof first === 'string' ? first : (first?.text ?? ''))) {
      cut++;
      this.connection.stream.destroy();
    }
    return real.apply(this, args);
  } as never);
  return () => cut;
}

test('规则推送之后断线不重试；动手之前断线会重试', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const s = env.schema;
  const { encryptSecret } = await import('../src/lib/crypto.js');
  let pushed = 0;
  jobs.registerJob('notify', async () => void pushed++, 4);
  const [channel] = await env.db.insert(s.channels).values({ name: 'hook', type: 'webhook', configEnc: encryptSecret('{}') }).returning();
  await env.db.insert(s.rules).values({
    name: 'all',
    match: 'any',
    conditions: [{ field: 'from', op: 'contains', value: '@' }],
    actions: [{ type: 'notify', channelId: channel!.id }],
  });
  await jobs.startJobs();

  /** 执行一次，返回第一次执行后的任务 */
  const run = async () => {
    await env.db.delete(s.jobs);
    await jobs.enqueue('process_message', { messageId: env.messages.work.id });
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) {
      const job = (await env.db.query.jobs.findFirst({ where: eq(s.jobs.type, 'process_message') }))!;
      if (job.error && job.status !== 'running') return job;
    }
    throw new Error('任务没有结束');
  };

  const early = cutOnce(t, /^select[^]* from "rules"/);
  const before = await run();
  assert.equal(early(), 1);
  assert.equal(before.status, 'queued', '还没执行规则，稍后重试');
  assert.equal(pushed, 0);
  t.mock.restoreAll();

  t.mock.method(console, 'warn', () => {});
  const late = cutOnce(t, /^update "rules"/);
  const after = await run();
  assert.equal(late(), 1);
  assert.equal(after.status, 'failed', '规则已经执行过，不能重来');
  for (const end = Date.now() + 5_000; !pushed && Date.now() < end; ) await new Promise((r) => setTimeout(r, 30));
  assert.equal(pushed, 1);
});
