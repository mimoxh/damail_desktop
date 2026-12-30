import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryRequest } from '../src/components/assistant/retry.ts';

const a = { threadId: 'a', subject: '邮件 A' };
const answer = { role: 'assistant' as const, content: '答' };

test('重试带上原问题当时附带的邮件', () => {
  const msgs = [{ role: 'user' as const, content: '总结这封邮件', context: a }, answer, { role: 'user' as const, content: '今天有什么' }, answer];
  assert.deepEqual(retryRequest(msgs, 1), { text: '总结这封邮件', context: a });
  // 当时没有附带：明确是 undefined，不沿用前一条或当前打开的邮件
  assert.deepEqual(retryRequest(msgs, 3), { text: '今天有什么', context: undefined });
});

test('前面没有用户问题时不能重试', () => {
  assert.equal(retryRequest([answer], 0), undefined);
  assert.equal(retryRequest([{ role: 'user', content: '' }, answer], 1), undefined);
});
