import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openLiveSession, publishIdentity } from '../src/lib/liveSession.ts';

function browser() {
  const sources = [];
  let retry;
  let change;
  globalThis.window = Object.assign(new EventTarget(), {
    setTimeout(fn) { retry = fn; }, clearTimeout() { retry = undefined; },
    setInterval() {}, clearInterval() {},
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem(key, newValue) { change = Object.assign(new Event('storage'), { key, newValue }); },
  } });
  globalThis.EventSource = class extends EventTarget {
    constructor(url) { super(); this.url = url; sources.push(this); }
    close() { this.closed = true; }
  };
  let resets = 0;
  openLiveSession(1, true, (es, signal, reconnect) => { es.signal = signal; es.reconnect = reconnect; }, () => resets++);
  return { sources, retry: () => retry?.(), change: () => window.dispatchEvent(change), resets: () => resets };
}

test('其他标签页换人或退出时立即关闭连接、中止通知并刷新身份', () => {
  for (const id of [2, null]) {
    const tab = browser();
    const { window: original } = globalThis;
    globalThis.window = new EventTarget();
    publishIdentity(id);
    globalThis.window = original;
    tab.change();
    assert.equal(tab.sources[0].signal.aborted, true);
    assert.equal(tab.sources[0].closed, true);
    assert.equal(tab.resets(), 1);
  }
});

test('自动重连先核对身份，换人或退出后不再订阅', async (t) => {
  for (const user of [{ id: 1 }, { id: 2 }, null]) {
    const tab = browser();
    const es = tab.sources[0];
    assert.equal(es.url, '/api/v1/events?userId=1&inbox=1');
    t.mock.method(globalThis, 'fetch', async () => Response.json({ user }));
    es.dispatchEvent(new Event('error'));
    assert.equal(es.closed, true);
    assert.equal(es.signal.aborted, false);
    await tab.retry();
    assert.equal(es.signal.aborted, user?.id !== 1);
    assert.equal(tab.sources.length, user?.id === 1 ? 2 : 1);
    assert.equal(tab.resets(), user?.id === 1 ? 0 : 1);
  }
});

test('重连沿用通知会话，退出才关闭已展示的通知', async (t) => {
  const tab = browser();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ user: { id: 1 } }));
  const first = tab.sources[0];
  assert.equal(first.reconnect, false);
  first.dispatchEvent(new Event('error'));
  await tab.retry();
  assert.equal(tab.sources[1].reconnect, true);
  assert.equal(tab.sources[1].signal, first.signal);
  assert.equal(first.signal.aborted, false);
  publishIdentity(null);
  assert.equal(first.signal.aborted, true);
});

test('本页退出会取消已安排的重连', async () => {
  const tab = browser();
  tab.sources[0].dispatchEvent(new Event('error'));
  publishIdentity(null);
  await tab.retry();
  assert.equal(tab.sources.length, 1);
});
