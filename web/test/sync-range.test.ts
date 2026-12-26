import assert from 'node:assert/strict';
import { test } from 'node:test';
import { olderMailOnly } from '../src/lib/syncRange.ts';

const folder = { path: 'Test', specialUse: null, syncEnabled: true, totalCount: 2, localCount: 0, lastSyncAt: '2026-01-01T00:00:00Z' };
const account = { status: 'idle', syncSinceDays: 90 };

test('本地为空、服务器上有邮件时返回没下载的封数', () => {
  assert.equal(olderMailOnly(folder, account), 2);
});

test('服务器上也是空的，或本地已有邮件时不提示', () => {
  assert.equal(olderMailOnly({ ...folder, totalCount: 0 }, account), 0);
  assert.equal(olderMailOnly({ ...folder, localCount: 1 }, account), 0);
});

test('还没同步完、没开启同步或同步全部历史时不提示', () => {
  assert.equal(olderMailOnly({ ...folder, lastSyncAt: null }, account), 0);
  assert.equal(olderMailOnly({ ...folder, syncEnabled: false }, account), 0);
  for (const status of ['syncing', 'connecting', 'error', 'disabled']) assert.equal(olderMailOnly(folder, { ...account, status }), 0);
  assert.equal(olderMailOnly(folder, { ...account, syncSinceDays: 0 }), 0);
  assert.equal(olderMailOnly(undefined, account), 0);
  assert.equal(olderMailOnly(folder, null), 0);
});
