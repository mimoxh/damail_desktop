import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { setup, type Env } from './helpers.js';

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
