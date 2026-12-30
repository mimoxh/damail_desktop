import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InfiniteQueryObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
import { createLiveRefresh, listAffected } from '../src/lib/liveRefresh.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(t: { after: (fn: () => void) => void }) {
  const qc = new QueryClient();
  const refresh = createLiveRefresh(qc, 20);
  const stops = [refresh.stop];
  t.after(() => { stops.forEach((s) => s()); qc.clear(); });
  const watch = async (queryKey: unknown[], data: unknown = []) => {
    const count = { n: 0 };
    stops.push(new QueryObserver(qc, { queryKey, queryFn: () => { count.n++; return data; } }).subscribe(() => {}));
    await wait(5);
    return count;
  };
  return { qc, refresh, stops, watch };
}

test('事件只刷新一次，事件之后已经刷新过的不再重复', async (t) => {
  const { qc, refresh, watch } = setup(t);
  const list = await watch(['threads', { accountId: null, folderId: null }]);
  const stats = await watch(['stats']);
  refresh.schedule(['threads', 'stats'], 1);
  refresh.schedule(['threads', 'stats'], 1);
  await wait(2);
  // 操作完成后自己刷新了列表，没有刷新统计
  await qc.invalidateQueries({ queryKey: ['threads'] });
  await wait(40);
  assert.equal(list.n, 2);
  assert.equal(stats.n, 2);
});

test('刷新之后又来了新事件，照常再刷新', async (t) => {
  const { qc, refresh, watch } = setup(t);
  const list = await watch(['threads', { accountId: null, folderId: null }]);
  refresh.schedule(['threads'], 1);
  await qc.invalidateQueries({ queryKey: ['threads'] });
  await wait(2);
  refresh.schedule(['threads'], 1);
  await wait(40);
  assert.equal(list.n, 3);
});

test('事件之后只加载了下一页，前面的页仍然要刷新', async (t) => {
  const { refresh, qc, stops } = setup(t);
  const pages: number[] = [];
  const observer = new InfiniteQueryObserver(qc, {
    queryKey: ['threads', {}], initialPageParam: 0, getNextPageParam: (_l: unknown, all: unknown[]) => all.length,
    queryFn: ({ pageParam }) => { pages.push(pageParam as number); return {}; },
  });
  stops.push(observer.subscribe(() => {}));
  await wait(5);
  refresh.schedule(['threads'], 1);
  await observer.fetchNextPage();
  await wait(40);
  assert.deepEqual(pages, [0, 1, 0, 1]);
});

test('其他邮箱的列表不刷新；不知道是哪个邮箱时都刷新', async (t) => {
  const { refresh, watch } = setup(t);
  await watch(['folders'], [{ id: 7, accountId: 2 }]);
  const all = await watch(['threads', { accountId: null, folderId: null }]);
  const own = await watch(['threads', { accountId: '1', folderId: null }]);
  const other = await watch(['threads', { accountId: '2', folderId: null }]);
  const folder = await watch(['threads', { accountId: null, folderId: '7' }]);
  refresh.schedule(['threads'], 1);
  await wait(40);
  assert.deepEqual([all.n, own.n, other.n, folder.n], [2, 2, 1, 1]);
  refresh.schedule(['threads'], 1);
  refresh.schedule(['threads']);
  refresh.schedule(['threads'], 1);
  await wait(40);
  assert.deepEqual([all.n, own.n, other.n, folder.n], [3, 3, 2, 2]);
});

test('文件夹所属邮箱未知、总览等其他形式的列表都算受影响', () => {
  const none = () => undefined;
  assert.equal(listAffected(['threads', { accountId: null, folderId: '9' }], 1, none), true);
  assert.equal(listAffected(['threads', 'overview', 'inbox', ''], 1, none), true);
  assert.equal(listAffected(['stats'], 1, none), true);
});
