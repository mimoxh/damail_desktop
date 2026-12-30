import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { loseCommit, setup, type Env } from './helpers.js';

let env: Env;
before(async () => { env = await setup(); });
after(() => env?.close());

test('并发唤醒也不超过 4 个任务；AI 任务最多占 3 个槽，推送不被堵住', async (t) => {
  const jobs = await import('../src/services/jobs.js');
  let active = 0;
  let slow = 0;
  let peak = 0;
  let slowPeak = 0;
  let notified = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  jobs.registerJob('process_message', async () => {
    peak = Math.max(peak, ++active);
    slowPeak = Math.max(slowPeak, ++slow);
    await gate;
    active--;
    slow--;
  });
  jobs.registerJob('notify', async () => {
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    notified++;
  });
  await jobs.startJobs();
  t.after(() => jobs.stopJobs());
  // 每次 enqueue 都会唤醒一次
  await Promise.all(Array.from({ length: 12 }, () => jobs.enqueue('process_message', {})));
  await Promise.all(Array.from({ length: 8 }, () => jobs.enqueue('notify', {})));
  const until = async (ok: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 10_000; !(await ok()); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, '超时');
  };
  await until(() => notified === 8);
  assert.equal(slowPeak, 3);
  release();
  await until(async () => (await env.db.$count(env.schema.jobs, eq(env.schema.jobs.status, 'done'))) === 20);
  assert.ok(peak <= 4, `峰值 ${peak}`);
});

const until = async (ok: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + 10_000; !(await ok()); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, '超时');
};

test('结果写不进数据库的任务，恢复后补写而不是重跑；正在执行的任务不受影响', async (t) => {
  const jobs = await import('../src/services/jobs.js');
  const { pool } = await import('../src/db/index.js');
  const rows = env.schema.jobs;
  const warn = t.mock.method(console, 'warn', () => {});
  const runs = { ok: 0, lost: 0, busy: 0 };
  let down = false;
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  t.mock.method(pool, 'connect', ((cb?: (err: Error) => void) => {
    if (!down) return cb ? connect(cb) : connect();
    const err = new Error('database is down');
    return cb ? cb(err) : Promise.reject(err);
  }) as typeof pool.connect);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let finish!: () => void;
  const busy = new Promise<void>((r) => (finish = r));
  jobs.registerJob('t_ok', async () => { runs.ok++; await gate; return { n: 1 }; });
  jobs.registerJob('t_lost', async () => { runs.lost++; await gate; await env.db.$count(rows); });
  jobs.registerJob('t_busy', async () => { runs.busy++; await busy; });
  await jobs.startJobs();
  t.after(() => jobs.stopJobs());
  for (const type of ['t_ok', 't_lost', 't_busy']) await jobs.enqueue(type, {});
  await until(() => runs.ok + runs.lost + runs.busy === 3);
  down = true;
  release();
  await until(() => warn.mock.calls.filter((c) => String(c.arguments[0]).includes('写任务结果失败')).length === 2);
  down = false;
  const get = async (type: string) => (await env.db.query.jobs.findFirst({ where: eq(rows.type, type) }))!;
  await until(async () => (await get('t_ok')).status === 'done' && (await get('t_lost')).status === 'queued');
  assert.deepEqual((await get('t_ok')).result, { n: 1 });
  assert.ok((await get('t_lost')).runAt.getTime() > Date.now(), '执行中遇到数据库断开的任务稍后重试');
  assert.equal((await get('t_busy')).status, 'running');
  finish();
  await until(async () => (await get('t_busy')).status === 'done');
  assert.deepEqual(runs, { ok: 1, lost: 1, busy: 1 });
});

test('领取任务时提交成功但没收到回应：放回队列，只执行一次', async (t) => {
  const jobs = await import('../src/services/jobs.js');
  t.mock.method(console, 'warn', () => {});
  let runs = 0;
  jobs.registerJob('t_claim', async () => { runs++; });
  await jobs.enqueue('t_claim', {});
  const lost = loseCommit(t, /^update "jobs"[^]*"attempts" \+ 1/);
  await jobs.startJobs();
  t.after(() => jobs.stopJobs());
  await until(async () => (await env.db.query.jobs.findFirst({ where: eq(env.schema.jobs.type, 't_claim') }))!.status === 'done');
  assert.equal(lost(), 1);
  assert.equal(runs, 1);
});
