/**
 * 搜索并发限制的排队规则（services/search-gate.ts）。不需要数据库。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Caller } from '../src/lib/caller.js';
import { SearchGate, searchLimits, type SearchLimits } from '../src/services/search-gate.js';

const LIMITS: SearchLimits = { total: 4, external: 3, perCaller: 2, queue: 8, queuePerCaller: 5, waitMs: 5000 };
const key = (id: number): Caller => ({ key: `key:${id}`, external: true });
const user = (id: number): Caller => ({ key: `user:${id}`, external: false });
const tick = () => new Promise((r) => setImmediate(r));

/** 提交一个搜索，手动决定什么时候结束 */
function job(gate: SearchGate, caller: Caller) {
  const j = { started: false, finish: () => {}, fail: (_: Error) => {}, result: Promise.resolve() as Promise<void> };
  const work = new Promise<void>((resolve, reject) => Object.assign(j, { finish: resolve, fail: reject }));
  j.result = gate.run(caller, () => {
    j.started = true;
    return work;
  });
  j.result.catch(() => {});
  return j;
}
const jobs = (gate: SearchGate, caller: Caller, n: number) => Array.from({ length: n }, () => job(gate, caller));
const started = (list: { started: boolean }[]) => list.filter((j) => j.started).length;

describe('searchLimits', () => {
  test('至少给其他查询留一半以上的连接，并给网页留一个搜索名额', () => {
    for (const size of [5, 10, 20, 50]) {
      const l = searchLimits(size);
      assert.ok(l.total < size / 2, `pool ${size}`);
      assert.ok(l.external < l.total && l.perCaller <= l.external, `pool ${size}`);
    }
    assert.deepEqual([searchLimits(10).total, searchLimits(10).external, searchLimits(10).perCaller], [4, 3, 2]);
  });
});

describe('SearchGate', () => {
  test('单个调用方最多同时执行 2 个，结束一个补一个，先到先得', async () => {
    const gate = new SearchGate(LIMITS);
    const a = jobs(gate, key(1), 4);
    await tick();
    assert.deepEqual(a.map((j) => j.started), [true, true, false, false]);
    a[1]!.finish();
    await tick();
    assert.deepEqual(a.map((j) => j.started), [true, true, true, false]);
  });

  test('API Key 再多也给网页留名额；先排队的调用方不挡住别人', async () => {
    const gate = new SearchGate(LIMITS);
    const a = jobs(gate, key(1), 5);
    const b = jobs(gate, key(2), 3);
    await tick();
    assert.deepEqual([started(a), started(b)], [2, 1]);
    const web = jobs(gate, user(1), 2);
    await tick();
    assert.equal(started(web), 1);
    assert.equal(gate.status.running, 4);
    // 网页的搜索结束后，空出的名额不会被 API Key 占走
    web[0]!.finish();
    await tick();
    assert.deepEqual([started(a), started(b), started(web)], [2, 1, 2]);
  });

  test('执行失败也释放名额，错误原样抛出', async () => {
    const gate = new SearchGate(LIMITS);
    const a = jobs(gate, key(1), 3);
    await tick();
    a[0]!.fail(new Error('boom'));
    await assert.rejects(a[0]!.result, /boom/);
    await tick();
    assert.equal(a[2]!.started, true);
    a[1]!.finish();
    a[2]!.finish();
    await tick();
    assert.deepEqual(gate.status, { running: 0, waiting: 0 });
  });

  test('单个调用方排队超限返回 429，总排队超限返回 503', async () => {
    const gate = new SearchGate(LIMITS);
    jobs(gate, key(1), 7);
    await assert.rejects(job(gate, key(1)).result, { status: 429 });
    // key 2 占 1 个名额、排 3 个，队列到 8
    jobs(gate, key(2), 4);
    await assert.rejects(job(gate, key(3)).result, { status: 503 });
    // 网页有名额时不用排队
    const web = job(gate, user(1));
    await tick();
    assert.equal(web.started, true);
  });

  test('等太久返回 503 并离开队列，之后不会再占名额', async () => {
    const gate = new SearchGate({ ...LIMITS, waitMs: 20 });
    const a = jobs(gate, key(1), 3);
    await assert.rejects(a[2]!.result, { status: 503 });
    assert.deepEqual(gate.status, { running: 2, waiting: 0 });
    a[0]!.finish();
    a[1]!.finish();
    await tick();
    assert.equal(a[2]!.started, false);
    assert.deepEqual(gate.status, { running: 0, waiting: 0 });
  });
});
