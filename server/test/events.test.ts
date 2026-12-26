import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bus, newMessagesEvent } from '../src/lib/events.js';
import { Browser, PASSWORD, setup } from './helpers.js';

const folder = { id: 1, accountId: 2, path: '收件箱', specialUse: '\\Inbox' };
const mail = { id: 3, threadId: 'thread', sender: 'Alice', subject: 'Hello' };

test('只有收件箱增量邮件附带摘要，其他文件夹和首次回溯只刷新列表', () => {
  for (const role of ['\\Junk', '\\Sent', '\\Drafts', '\\Archive', '\\Trash', null]) {
    assert.equal(newMessagesEvent('imap', { ...folder, path: 'Other', specialUse: role }, 1, [mail]).inbox, undefined);
  }
  assert.equal(newMessagesEvent('imap', { ...folder, path: 'Inbox', specialUse: '\\Junk' }, 1, [mail]).inbox, undefined);
  assert.equal(newMessagesEvent('imap', folder, 10, []).inbox, undefined);
  const inbox = { ...folder, path: 'inbox', specialUse: null };
  assert.deepEqual(newMessagesEvent('imap', inbox, 1, [mail]).inbox, { count: 1, messages: [mail] });
  assert.equal(newMessagesEvent('graph', inbox, 1, [mail]).inbox, undefined);
  assert.deepEqual(newMessagesEvent('graph', folder, 1, [mail]).inbox, { count: 1, messages: [mail] });
});

test('摘要保留新增总数，限制条数和字段长度，不泄露其他入库字段', () => {
  const incoming = Array.from({ length: 5 }, (_, id) => ({
    ...mail, id, sender: 'A'.repeat(120), subject: '📬'.repeat(300), textBody: 'private',
  }));
  const event = newMessagesEvent('imap', folder, 6, incoming);
  assert.equal(event.count, 6);
  assert.equal(event.inbox?.count, 5);
  assert.deepEqual(event.inbox?.messages, [0, 1, 2].map((id) => ({
    ...mail, id, sender: 'A'.repeat(100), subject: '📬'.repeat(200),
  })));
});

test('SSE 只向开启通知的有效网页会话发送摘要，空闲会话在心跳时检查登录状态', async (t) => {
  const env = await setup();
  const web = new Browser(env.base);
  const abort = new AbortController();
  try {
    const login = await web.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    });
    assert.equal(login.status, 200);
    // 只接管 SSE 的心跳计时器，手动触发空闲连接的下一次检查。
    const heartbeats: Array<() => void> = [];
    const timeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number, ...args: unknown[]) => {
      const timer = timeout(fn, ms, ...args);
      if (ms === 25_000) heartbeats.push(() => { clearTimeout(timer); fn(); });
      return timer;
    });
    const subscribe = async (url: string, headers?: Record<string, string>) => {
      const response = await web.request(url, { signal: abort.signal, headers });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const ready = await reader.read();
      assert.match(new TextDecoder().decode(ready.value), /event: ready/);
      return reader;
    };
    assert.equal((await web.request(`/api/v1/events?inbox=1&userId=${env.users.bob.id}`, { signal: abort.signal })).status, 409);
    const plain = await subscribe('/api/v1/events');
    const enabled = await subscribe(`/api/v1/events?inbox=1&userId=${env.users.alice.id}`);
    const api = await subscribe('/api/v1/events?inbox=1', { authorization: `Bearer ${env.apiKey.value}` });
    const event = newMessagesEvent('imap', folder, 1, [mail]);
    bus.publish(event);
    for (const stream of [plain, enabled, api]) {
      const data = new TextDecoder().decode((await stream.read()).value);
      assert.match(data, /event: messages.new/);
      const payload = JSON.parse(data.split('data: ')[1]!);
      assert.deepEqual(payload, stream === enabled ? event : newMessagesEvent('imap', folder, 1, []));
    }
    const idle = await subscribe('/api/v1/events?inbox=1');
    const ping = heartbeats.at(-1)!;
    await web.request('/api/auth/logout', { method: 'POST', headers: { 'x-damail': '1' } });
    ping();
    assert.equal((await idle.read()).done, true);
    bus.publish(event);
    assert.equal((await enabled.read()).done, true);
  } finally {
    abort.abort();
    await env.close();
  }
});
