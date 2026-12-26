import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { budgetFetch } from '../src/lib/budgetFetch.ts';

const original = globalThis.fetch;
const init = { method: 'POST', headers: { 'x-damail': '1' }, body: '{"limit":5}' };
const exhausted = () => new Response(null, { status: 409, headers: { 'X-DaMail-AI-Budget': 'exhausted' } });

afterEach(() => {
  globalThis.fetch = original;
});

test('普通冲突不重放，取消预算确认不会发出第二个请求', async () => {
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? new Response(null, { status: 409 }) : exhausted());
  await budgetFetch('/api/test', init, () => assert.fail('普通 409 不提示'));
  await budgetFetch('/api/test', init, () => false);
  assert.equal(calls, 2);
});

test('确认只作用于当前一次，保持原请求和中止信号，即使再次超额也不循环', async () => {
  const requests: RequestInit[] = [];
  const signal = new AbortController().signal;
  globalThis.fetch = async (_, options) => {
    requests.push(options!);
    return exhausted();
  };
  await budgetFetch('/api/test', { ...init, signal }, () => true);
  assert.equal(requests.length, 2);
  assert.equal(new Headers(requests[0]?.headers).get('x-damail-ai-budget'), null);
  assert.equal(new Headers(requests[1]?.headers).get('x-damail-ai-budget'), 'confirm');
  assert.equal(new Headers(requests[1]?.headers).get('x-damail'), '1');
  assert.equal(requests[1].body, init.body);
  assert.equal(requests[1].signal, signal);
});
