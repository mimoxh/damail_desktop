/**
 * 不需要 API Key 的渠道（本机的 Ollama 等）：翻译、补做分析可以用，页面上也显示已配置好；
 * Anthropic 没有 Key 时仍然提示。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { channelUsable } from '../src/lib/ai-channel.js';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let ai: http.Server;
let baseUrl: string;
const authHeaders: (string | undefined)[] = [];

const call = (path: string, method = 'GET', body?: unknown) =>
  web.request(path, { method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });

async function useChannel(channel: { provider: 'anthropic' | 'openai'; baseUrl: string | null }) {
  const { saveAiSettings } = await import('../src/services/ai.js');
  await saveAiSettings({
    enabled: true,
    channels: [{ id: 'c', name: 'local', ...channel, models: ['m'], modelsSyncedAt: null, prices: {}, priceRate: 1 }],
    channelId: 'c',
    model: 'm',
    effort: 'low',
    assistantChannelId: null,
    assistantModel: null,
    assistantEffort: null,
    translateChannelId: null,
    translateModel: null,
    translateLanguage: '简体中文',
    analysisEnabled: true,
    accountIds: null,
  });
}
const pageState = async () => [
  ((await (await call('/api/admin/ai')).json()) as { channelReady: boolean }).channelReady,
  ((await (await call('/api/admin/ai/analysis')).json()) as { ai: { channelReady: boolean } }).ai.channelReady,
];

before(async () => {
  ai = http.createServer((req, res) => {
    authHeaders.push(req.headers.authorization);
    req.resume().on('end', () => {
      const content = JSON.stringify({ subject: '译文主题', body: '译文正文' });
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 0,
          model: 'm',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((r) => ai.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`;
  env = await setup();
  web = new Browser(env.base);
  assert.equal((await call('/api/auth/login', 'POST', { username: 'alice', password: PASSWORD })).status, 200);
});

after(async () => {
  ai?.close();
  await env?.close();
});

describe('渠道是否可用', () => {
  test('判断和创建客户端的要求一致', async () => {
    const { anthropicClient, openaiClient } = await import('../src/services/ai.js');
    for (const provider of ['anthropic', 'openai', 'openai-responses'] as const)
      for (const apiKey of [null, 'k'])
        for (const url of [null, 'http://127.0.0.1:9/v1']) {
          const c = { provider, apiKey, baseUrl: url };
          let ok = true;
          try {
            (provider === 'anthropic' ? anthropicClient : openaiClient)(c);
          } catch {
            ok = false;
          }
          assert.equal(channelUsable(c), ok, JSON.stringify(c));
        }
  });

  test('没有 Key 的 OpenAI 兼容渠道：翻译、补做分析都能用', async () => {
    await useChannel({ provider: 'openai', baseUrl });
    assert.deepEqual(await pageState(), [true, true]);
    const { translateMessage } = await import('../src/services/translate.js');
    const out = await translateMessage({ accountIds: null }, env.messages.work.id);
    assert.equal(out?.subject, '译文主题');
    assert.ok(authHeaders.length && authHeaders.every((h) => h === undefined), '不发伪造的 Authorization');
    const res = await call('/api/admin/ai/backfill', 'POST', { limit: 1 });
    assert.equal(res.status, 200, await res.clone().text());
  });

  test('Anthropic 没有 Key：照样拒绝并提示', async () => {
    await useChannel({ provider: 'anthropic', baseUrl: null });
    assert.deepEqual(await pageState(), [false, false]);
    const { translateMessage } = await import('../src/services/translate.js');
    await assert.rejects(translateMessage({ accountIds: null }, env.messages.home.id), /API Key/);
    assert.equal((await call('/api/admin/ai/backfill', 'POST', { limit: 1 })).status, 400);
  });
});
