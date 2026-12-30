/**
 * 通知渠道的 Webhook、推送地址本身就是密钥，测试渠道和校验失败的请求都不能把它写进审计日志。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let auditMod: typeof import('../src/lib/audit.js');
before(async () => {
  env = await setup();
  auditMod = await import('../src/lib/audit.js');
  web = new Browser(env.base);
  const res = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  // 登录的审计记录在响应之后才写入，先等它落库，免得 send() 把它当成自己那条
  for (let i = 0; i < 50 && !(await rows()).length; i++) await new Promise((r) => setTimeout(r, 40));
  assert.equal((await rows()).length, 1);
});
after(async () => {
  await env?.close();
});

const rows = () => env.db.select().from(env.schema.auditLogs);

/** 发请求并等到对应的审计记录 */
async function send(method: string, path: string, body: unknown) {
  const before = (await rows()).length;
  const res = await web.request(path, { method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: JSON.stringify(body) });
  for (let i = 0; i < 50; i++) {
    const all = await rows();
    if (all.length > before) return { status: res.status, detail: all.at(-1)!.detail as { body?: Record<string, unknown> } };
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('没有等到审计记录');
}

describe('通知渠道的审计', () => {
  // 指向本机的地址会被拒绝，不会真的发出请求
  const LEAK = 'https://127.0.0.1:1/robot/send?access_token=LEAK';

  test('测试渠道、校验失败的请求：地址不管写在哪个字段、哪一层都不记', async () => {
    const cases: [string, string, unknown][] = [
      ['POST', '/api/admin/channels/test', { type: 'feishu', name: '群通知', config: { webhook: LEAK } }],
      ['POST', '/api/admin/channels/test', { type: 'webhook', config: { url: LEAK } }],
      ['POST', '/api/admin/channels/test', { type: 'bark', config: { server: LEAK, key: 'LEAK' } }],
      ['POST', '/api/admin/channels/test', { type: 'telegram', config: { apiBase: LEAK, chatId: '1' } }],
      ['POST', '/api/admin/channels', { type: 'dingtalk', name: 'x', config: { webhook: LEAK } }],
      ['POST', '/api/admin/channels', { type: 'webhook', url: LEAK }],
      ['POST', '/api/admin/channels', { type: 'webhook', name: LEAK, config: LEAK }],
      ['POST', '/api/admin/channels', { type: 'webhook', name: 'x', config: [{ target: ['LEAK'] }] }],
      ['POST', '/api/admin/channels', [{ url: LEAK }]],
      ['POST', '/api/admin/channels', LEAK],
    ];
    for (const [method, path, body] of cases) {
      const { detail } = await send(method, path, body);
      assert.ok(detail.body, JSON.stringify(body));
      assert.doesNotMatch(JSON.stringify(detail), /LEAK|access_token/, JSON.stringify(body));
    }
    assert.doesNotMatch(JSON.stringify(await rows()), /LEAK|access_token/);
  });

  test('类型、名称、事件和配置的字段名照常记录', async () => {
    const { detail } = await send('POST', '/api/admin/channels/test', { type: 'feishu', name: '群通知', config: { webhook: LEAK, secret: '' } });
    assert.deepEqual(detail.body, { type: 'feishu', name: '群通知', config: { webhook: '[已隐藏]', secret: '' } });
  });

  test('其他记录里的网址等普通字段不受影响', () => {
    assert.deepEqual(auditMod.sanitize({ baseUrl: 'https://api.example.com', url: 'https://example.com/a', query: 'work' }), {
      baseUrl: 'https://api.example.com',
      url: 'https://example.com/a',
      query: 'work',
    });
    assert.deepEqual(auditMod.sanitize({ items: [{ webhookUrl: 'https://example.com/x' }] }), { items: [{ webhookUrl: '[已隐藏]' }] });
  });
});
