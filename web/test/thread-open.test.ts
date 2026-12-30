/** 打开会话时的一次性展开和标记已读（web/src/lib/threadOpen.ts） */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepUnread, newThreadOpen, stepThreadOpen } from '../src/lib/threadOpen.ts';

const m = (id: number, seen = true) => ({ id, seen });

test('首次打开：展开最后一封和未读，标记未读', () => {
  const r = stepThreadOpen(newThreadOpen(), [m(1, false), m(2), m(3)], 'idle');
  assert.deepEqual([r.expand, r.read, r.first], [[3, 1], [1], true]);
});

test('重新打开：缓存先展开，等拉取结束再标记，并展开新到的回复', () => {
  const cached = stepThreadOpen(newThreadOpen(), [m(1), m(2)], 'fetching');
  assert.deepEqual([cached.expand, cached.read], [[2], null]);
  const fresh = stepThreadOpen(cached.state, [m(1), m(2), m(3, false)], 'idle');
  assert.deepEqual([fresh.expand, fresh.read, fresh.first], [[3], [3], true]);
});

test('拉取失败或离线时按缓存处理；离线恢复后补上新到的，不重复标记', () => {
  const failing = stepThreadOpen(newThreadOpen(), [m(1, false)], 'fetching');
  assert.deepEqual(stepThreadOpen(failing.state, [m(1, false)], 'idle').read, [1]);

  const offline = stepThreadOpen(newThreadOpen(), [m(1, false)], 'paused');
  assert.deepEqual([offline.expand, offline.read, offline.first], [[1], [1], true]);
  const online = stepThreadOpen(offline.state, [m(1, false), m(2, false)], 'idle');
  assert.deepEqual([online.expand, online.read, online.first], [[2], [2], false]);
});

test('做完之后：手动标未读不会被改回，收起的、后来到的都不再自动处理', () => {
  const opened = stepThreadOpen(newThreadOpen(), [m(1, false)], 'idle');
  const later = stepThreadOpen(opened.state, [m(1, false), m(2, false)], 'idle');
  assert.deepEqual([later.expand, later.read], [[], null]);
});

test('还在拉取时用户收起、标未读：拉取结束后不会被改回', () => {
  const cached = stepThreadOpen(newThreadOpen(), [m(1), m(2)], 'fetching');
  const fresh = stepThreadOpen(keepUnread(cached.state, [2]), [m(1), m(2, false)], 'idle');
  assert.deepEqual([fresh.expand, fresh.read, fresh.first], [[], [], false]);
});
