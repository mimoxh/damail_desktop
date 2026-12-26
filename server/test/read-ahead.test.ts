/** 按顺序预取：并发数、提前下载的字节上限、丢弃后重新下载、中途退出 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAhead } from '../src/lib/read-ahead.js';
import { readCapped } from '../src/lib/read-capped.js';

const flush = () => new Promise((r) => setImmediate(r));

/** 手动控制每个下载收到多少、什么时候完成 */
function downloads(count: number, width: number, budget: number) {
  const runs: Array<{ item: number; receive: (n: number) => boolean; finish: () => void; fail: () => void; ended: boolean }> = [];
  const reader = readAhead(Array.from({ length: count }, (_, i) => i), width, budget, (item, keep) =>
    new Promise<string | null>((resolve, reject) => {
      const run = {
        item, ended: false,
        receive: (n: number) => { const ok = keep(n); if (!ok) { run.ended = true; resolve(null); } return ok; },
        finish: () => { run.ended = true; resolve(`r${item}`); },
        fail: () => { run.ended = true; reject(new Error(`e${item}`)); },
      };
      runs.push(run);
    }));
  return { reader, runs, started: () => runs.map((r) => r.item), active: () => runs.filter((r) => !r.ended).length };
}

test('最多 width 个，按顺序取', async () => {
  const { reader, runs, started, active } = downloads(6, 4, 100);
  const first = reader.next();
  assert.deepEqual(started(), [0, 1, 2, 3]);
  runs[3]!.finish();
  runs[0]!.finish();
  assert.equal(await first, 'r0');
  assert.deepEqual(started(), [0, 1, 2, 3], '取走的还在入库，不开始新的');
  const second = reader.next();
  assert.deepEqual(started(), [0, 1, 2, 3, 4]);
  assert.equal(active(), 3);
  runs[1]!.finish();
  assert.equal(await second, 'r1');
});

test('提前下载的合计不超过上限：超出的丢弃，轮到时重新下载；正在等的不受限制', async () => {
  const { reader, runs, started } = downloads(5, 4, 100);
  const first = reader.next();
  assert.equal(runs[0]!.receive(5000), true, '正在等的不计入');
  assert.equal(runs[1]!.receive(60), true);
  assert.equal(runs[2]!.receive(41), false, '合计超过 100');
  assert.equal(runs[3]!.receive(40), true, '丢弃的已经让出额度');
  runs[0]!.finish();
  await first;

  // 1 轮到了：不再占额度，之后收多少都行
  const second = reader.next();
  assert.deepEqual(started(), [0, 1, 2, 3, 4]);
  assert.equal(runs[1]!.receive(5000), true);
  assert.equal(runs[4]!.receive(60), true);
  runs[1]!.finish();
  await second;

  // 2 被丢弃过，完整重下一次
  const third = reader.next();
  await flush();
  assert.deepEqual(started(), [0, 1, 2, 3, 4, 2]);
  assert.equal(runs[5]!.receive(5000), true);
  runs[5]!.finish();
  assert.equal(await third, 'r2');
  runs[3]!.finish();
  runs[4]!.finish();
  assert.deepEqual([await reader.next(), await reader.next()], ['r3', 'r4']);
});

test('额度用完时不再开始新的下载，让出后继续', async () => {
  const { reader, runs, started } = downloads(8, 3, 100);
  const first = reader.next();
  runs[1]!.receive(50);
  runs[2]!.receive(50);
  runs[0]!.finish();
  await first;
  runs[1]!.finish();
  assert.equal(await reader.next(), 'r1');
  assert.deepEqual(started(), [0, 1, 2, 3], '1 取走后让出 50');
  runs[3]!.receive(50);
  runs[2]!.finish();
  await reader.next();
  assert.deepEqual(started(), [0, 1, 2, 3, 4], '3 占 50，还能再开始一个');
});

test('错误在取到时抛出；中途退出会停掉在途的下载', async () => {
  const { reader, runs } = downloads(4, 4, 100);
  const first = reader.next();
  runs[1]!.fail();
  runs[0]!.finish();
  await first;
  await assert.rejects(reader.next(), /e1/);
  const settled = reader.settle();
  assert.equal(runs[2]!.receive(1), false);
  assert.equal(runs[3]!.receive(1), false);
  await settled;
});

test('readCapped：keep 返回 false 时停止下载并丢掉数据', async () => {
  let pulled = 0;
  let cancelled = false;
  const body = () => new ReadableStream<Uint8Array>({
    pull: (c) => { if (pulled++ < 50) c.enqueue(new Uint8Array(1000)); else c.close(); },
    cancel: () => { cancelled = true; },
  }, { highWaterMark: 0 });
  let seen = 0;
  assert.equal(await readCapped(new Response(body()), 1e6, (n) => (seen += n) <= 5000), null);
  assert.equal(cancelled, true);
  assert.ok(pulled < 10, `只多读一段，实际 ${pulled}`);
  pulled = 0;
  assert.equal((await readCapped(new Response(body()), 1e6, () => true))!.data.length, 50_000);
});
