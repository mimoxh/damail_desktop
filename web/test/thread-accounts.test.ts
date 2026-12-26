import assert from 'node:assert/strict';
import { test } from 'node:test';
import { threadAccounts } from '../src/lib/threadAccounts.ts';

const personal = { id: 1, name: '个人邮箱', email: 'me@example.com', color: null };
const work = { id: 2, name: '公司邮箱', email: 'work@example.com', color: '#1677ff' };
const accounts = new Map([personal, work].map((a) => [a.id, a]));

test('汇总列表标明来源，单邮箱、文件夹或仅有一个邮箱时省略标识', () => {
  assert.deepEqual(threadAccounts([2], accounts, false), [work]);
  assert.deepEqual(threadAccounts([2], accounts, true), []);
  assert.deepEqual(threadAccounts([1], new Map([[1, personal]]), false), []);
});

test('合并会话保留首个可见邮箱，副本计数排除重复和不可见邮箱', () => {
  assert.deepEqual(threadAccounts([9, 2, 2, 1], accounts, false), [work, personal]);
  assert.deepEqual(threadAccounts([9], accounts, false), []);
  assert.deepEqual(threadAccounts([], accounts, false), []);
});
