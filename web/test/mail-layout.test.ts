import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import type { Thread } from '../src/api.ts';
import { cacheResolvedThread, cacheTranslation, readerKey } from '../src/lib/readerCache.ts';
import { mailRowId, mailSelection, selectMail } from '../src/lib/mailLayout.ts';

test('同一会话的两封信有独立的选择和操作目标', () => {
  const rows = [101, 102].map((latestMessageId) => ({ threadId: 'same', latestMessageId }));
  assert.deepEqual(rows.map((row) => mailRowId(row, 'list')), ['101', '102']);
  assert.deepEqual(rows.map((row) => mailRowId(row, 'thread')), ['same', 'same']);
});

test('单封邮件链接、整会话链接和返回列表都保留邮箱及搜索筛选', () => {
  const initial = new URLSearchParams('account=8&folder=19&q=hello&filter=unread');
  const single = selectMail(initial, 'same', 101);
  assert.deepEqual(mailSelection(single, 'thread', false), { layout: 'list', threadId: 'same', messageId: 101, selected: '101' });
  const thread = selectMail(single, 'same');
  assert.equal(thread.has('message'), false);
  assert.equal(mailSelection(thread, 'list', false).layout, 'thread');
  assert.equal(selectMail(single).toString(), initial.toString());
  assert.equal(mailSelection(selectMail(thread), 'list', false).layout, 'list');
  assert.equal(mailSelection(initial, 'thread', false).layout, 'thread');
});

test('等回复和 AI 搜索保留原有会话阅读方式，不改变普通列表的偏好', () => {
  const params = new URLSearchParams('view=waiting');
  assert.equal(mailSelection(params, 'list', true).layout, 'thread');
  assert.equal(mailSelection(params, 'list', false).layout, 'list');
});

test('损坏的单封链接不会打开整个会话', () => {
  for (const id of ['', '0', 'NaN', '-3', '9007199254740993']) {
    const params = new URLSearchParams({ thread: 'same', message: id });
    assert.equal(mailSelection(params, 'list', false).threadId, null);
  }
});

test('旧链接按归并后的会话更新译文和标签，单封详情不会覆盖整个会话', async () => {
  const qc = new QueryClient();
  const thread = { threadId: 'current', subject: 'test', messages: [{ id: 101, threadId: 'current' }, { id: 102, threadId: 'current' }] } as Thread;
  const translation = { language: 'zh', subject: '标题', body: '译文', html: null, model: 'mock', createdAt: '2026-01-01' };
  for (const id of [undefined, 101]) {
    const old = selectMail(new URLSearchParams('account=8&filter=unread'), 'old', id);
    const data = id ? { ...thread, messages: thread.messages.slice(0, 1) } : thread;
    cacheResolvedThread(qc, data, id, 100);
    const next = selectMail(old, data.threadId, id);
    const reader = mailSelection(next, 'thread', false);
    assert.equal(next.get('filter'), 'unread');
    assert.equal(next.get('account'), '8');
    assert.equal(reader.selected, id ? '101' : 'current');
    const key = readerKey(reader.threadId!, reader.messageId);
    assert.deepEqual(qc.getQueryData(key), data);
    cacheTranslation(qc, data.messages[0]!, translation);
    // 重开旧链接不能让译文消失。
    cacheResolvedThread(qc, data, id, 100);
    assert.deepEqual(qc.getQueryData<Thread>(key)?.messages[0]?.translation, translation);
  }
  const full = qc.getQueryData<Thread>(readerKey('current'));
  assert.equal(full?.messages.length, 2);
  assert.equal(full?.messages[1]?.translation, undefined);
  await qc.invalidateQueries({ queryKey: readerKey('current') });
  assert.equal(qc.getQueryState(readerKey('current'))?.isInvalidated, true);
  assert.equal(qc.getQueryState(readerKey('current', 101))?.isInvalidated, true);
  qc.clear();
});
