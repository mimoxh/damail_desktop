/**
 * AI 渠道自定义请求头（Issue #27）：
 * 覆盖数据库加密存储、敏感头脱敏与保值合并、审计日志不泄露值、请求头合法性校验，
 * 以及 OpenAI Chat / OpenAI Responses / Anthropic（含站内助手、测试与模型同步）全链路透传；
 * Base URL 指向 OpenCode Go 时自动带 x-opencode-session（后台按用途、助手按对话）和 User-Agent。
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, test } from 'node:test';
import { desc, eq } from 'drizzle-orm';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let browser: Browser;
let aiMod: typeof import('../src/services/ai.js');
let assistantMod: typeof import('../src/services/assistant.js');
let limitMod: typeof import('../src/services/ai-limit.js');

const OPENAI_BASE = 'https://gateway.example/v1';
const ANTHROPIC_BASE = 'https://anthropic-proxy.example';
const OPENCODE_BASE = 'https://opencode.ai/zen/go/v1';
const originalFetch = globalThis.fetch;

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(OPENAI_BASE) || url.startsWith(ANTHROPIC_BASE) || url.startsWith(OPENCODE_BASE)) return handler(url, init);
    return originalFetch(input, init);
  }) as typeof fetch;
}

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function sseRes(lines: string[]) {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(lines.join('\n') + '\n'));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const SAMPLE_INSIGHT_JSON = JSON.stringify({
  category: 'finance',
  priority: 'normal',
  summary: '信用卡账单',
  needs_reply: false,
  verification_codes: ['482913'],
  amounts: [{ value: 3280.5, currency: 'CNY', label: '信用卡账单' }],
  due_date: '2026-11-25',
  tracking_numbers: [],
  action_items: [],
});

async function adminJson(path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await browser.request(path, {
    method: init.method ?? 'GET',
    headers: init.body !== undefined ? { 'content-type': 'application/json', 'x-damail': '1' } : { 'x-damail': '1' },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

const auth = () => ({
  kind: 'session' as const,
  userId: env.users.alice.id,
  scopes: ['read', 'organize', 'draft', 'send', 'automation', 'admin'],
  scope: { accountIds: null },
});

before(async () => {
  env = await setup();
  browser = new Browser(env.base);
  const login = await browser.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-damail': '1' },
    body: JSON.stringify({ username: env.users.alice.username, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  aiMod = await import('../src/services/ai.js');
  assistantMod = await import('../src/services/assistant.js');
  limitMod = await import('../src/services/ai-limit.js');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  limitMod.resetAiGates();
});

after(async () => {
  globalThis.fetch = originalFetch;
  await env?.close();
});

describe('AI 渠道自定义请求头：存储、脱敏与审计', () => {
  test('加密存储、敏感头脱敏展示、保存时保值合并、审计日志不记录请求头的值', async () => {
    const sessionUuid = '550e8400-e29b-41d4-a716-446655440000';
    const gatewaySecret = 'Bearer cf-aig-super-secret-9999';

    const put1 = await adminJson('/api/admin/ai', {
      method: 'PUT',
      body: {
        enabled: true,
        channels: [
          {
            id: 'gw',
            name: 'Gateway',
            provider: 'openai',
            baseUrl: OPENAI_BASE,
            apiKey: 'sk-test-key',
            headers: {
              'x-opencode-session': sessionUuid,
              'cf-aig-authorization': gatewaySecret,
              'X-Short-Token': 'tiny',
            },
            models: ['deepseek-v4.1-flash'],
            modelsSyncedAt: null,
            prices: {},
            priceRate: 1,
            concurrency: null,
          },
        ],
        channelId: 'gw',
        model: 'deepseek-v4.1-flash',
        effort: 'low',
        assistantChannelId: null,
        assistantModel: null,
        assistantEffort: null,
        translateChannelId: null,
        translateModel: null,
        translateLanguage: '简体中文',
      },
    });
    assert.equal(put1.status, 200);

    // 数据库中只保存 headersEnc，不含明文请求头值
    const row = await env.db.query.settings.findFirst({ where: eq(env.schema.settings.key, 'ai') });
    const rawJson = JSON.stringify(row?.value ?? {});
    assert.ok(!rawJson.includes(sessionUuid), '数据库不应明文存储非敏感请求头值');
    assert.ok(!rawJson.includes(gatewaySecret), '数据库不应明文存储敏感请求头值');
    assert.ok(rawJson.includes('headersEnc'), '数据库应包含 headersEnc 密文字段');

    // GET /api/admin/ai：非敏感头明文可见，敏感头脱敏
    const get1 = await adminJson('/api/admin/ai');
    assert.equal(get1.status, 200);
    const ch1 = (get1.data.channels as Array<Record<string, unknown>>)[0]!;
    const h1 = ch1.headers as Record<string, string>;
    assert.equal(h1['x-opencode-session'], sessionUuid);
    assert.equal(h1['cf-aig-authorization'], 'Bear********9999');
    assert.equal(h1['X-Short-Token'], '********');

    // 把前端拿到的脱敏值原样提交回去，后台应保留原始明文密钥
    const put2 = await adminJson('/api/admin/ai', {
      method: 'PUT',
      body: {
        enabled: true,
        channels: [
          {
            id: 'gw',
            name: 'Gateway',
            provider: 'openai',
            baseUrl: OPENAI_BASE,
            headers: { ...h1, 'User-Agent': 'DaMail-Custom/1.0' },
            models: ['deepseek-v4.1-flash'],
            modelsSyncedAt: null,
            prices: {},
            priceRate: 1,
            concurrency: null,
          },
        ],
        channelId: 'gw',
        model: 'deepseek-v4.1-flash',
        effort: 'low',
        assistantChannelId: null,
        assistantModel: null,
        assistantEffort: null,
        translateChannelId: null,
        translateModel: null,
        translateLanguage: '简体中文',
      },
    });
    assert.equal(put2.status, 200);

    const cfg = await aiMod.getAiConfig();
    assert.equal(cfg.headers['x-opencode-session'], sessionUuid);
    assert.equal(cfg.headers['cf-aig-authorization'], gatewaySecret);
    assert.equal(cfg.headers['X-Short-Token'], 'tiny');
    assert.equal(cfg.headers['User-Agent'], 'DaMail-Custom/1.0');

    // 仅修改自动分析设置不应丢失已保存的自定义请求头
    await aiMod.saveAnalysisSettings({ analysisEnabled: false, accountIds: null });
    const cfgAfterAnalysis = await aiMod.getAiConfig();
    assert.equal(cfgAfterAnalysis.headers['cf-aig-authorization'], gatewaySecret);

    // 审计日志只记录请求头名称，不记录任何请求头的值（等待异步写入）
    await new Promise((r) => setTimeout(r, 50));
    const logs = await env.db.select().from(env.schema.auditLogs).where(eq(env.schema.auditLogs.action, 'settings.ai')).orderBy(desc(env.schema.auditLogs.id));
    assert.ok(logs.length >= 2);
    const serializedLogs = JSON.stringify(logs);
    assert.ok(!serializedLogs.includes(sessionUuid), '审计日志不应包含请求头的值');
    assert.ok(!serializedLogs.includes(gatewaySecret), '审计日志不应包含敏感请求头的值');
    const latestDetail = logs[0]!.detail as { channels: Array<{ headers: string[] }> };
    assert.deepEqual(latestDetail.channels[0]!.headers.sort(), ['User-Agent', 'X-Short-Token', 'cf-aig-authorization', 'x-opencode-session']);
  });

  test('拒绝非法请求头名称、禁止自定义的逐跳头、含换行的值和大小写重复的头', async () => {
    const submitHeaders = (headers: Record<string, string>) =>
      adminJson('/api/admin/ai', {
        method: 'PUT',
        body: {
          enabled: false,
          channels: [
            {
              id: 'bad',
              name: 'Bad',
              provider: 'openai',
              baseUrl: OPENAI_BASE,
              headers,
              models: [],
              modelsSyncedAt: null,
              prices: {},
              priceRate: 1,
              concurrency: null,
            },
          ],
          channelId: 'bad',
          model: 'm1',
          effort: 'low',
          assistantChannelId: null,
          assistantModel: null,
          assistantEffort: null,
          translateChannelId: null,
          translateModel: null,
          translateLanguage: '简体中文',
        },
      });

    assert.equal((await submitHeaders({ Host: 'evil.example' })).status, 400);
    assert.equal((await submitHeaders({ 'Content-Type': 'text/plain' })).status, 400);
    assert.equal((await submitHeaders({ 'Bad Header': 'value' })).status, 400);
    assert.equal((await submitHeaders({ 'X-Inject': 'ok\r\nX-Evil: 1' })).status, 400);
    assert.equal((await submitHeaders({ 'X-Opencode-Session': 'a', 'x-opencode-session': 'b' })).status, 400);
    const tooMany = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`X-H-${i}`, '1']));
    assert.equal((await submitHeaders(tooMany)).status, 400);
  });
});

describe('AI 渠道自定义请求头：全链路透传', () => {
  test('OpenAI Chat / 测试接口 / 同步模型 / 站内助手 均带上真实请求头且测试审计不泄露值', async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    stubFetch((url, init) => {
      captured.push({ url, headers: new Headers(init?.headers) });
      if (url.endsWith('/models')) return jsonRes({ object: 'list', data: [{ id: 'deepseek-v4.1-flash' }] });
      if (String(init?.body ?? '').includes('"stream":true')) {
        return sseRes([
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }] })}`,
          '',
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}`,
          '',
          'data: [DONE]',
          '',
        ]);
      }
      return jsonRes({
        id: 'c2',
        object: 'chat.completion',
        created: 1,
        model: 'deepseek-v4.1-flash',
        choices: [{ index: 0, message: { role: 'assistant', content: SAMPLE_INSIGHT_JSON }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      });
    });

    // 测试接口直接传脱敏后的敏感头 + 新加的自定义头：应自动还原数据库里保存的敏感头
    const testRes = await adminJson('/api/admin/ai/test', {
      method: 'POST',
      body: {
        channel: {
          id: 'gw',
          name: 'Gateway',
          provider: 'openai',
          baseUrl: OPENAI_BASE,
          headers: {
            'x-opencode-session': '550e8400-e29b-41d4-a716-446655440000',
            'cf-aig-authorization': 'Bear********9999',
            'X-Draft-Only': 'draft-secret-val',
          },
          models: ['deepseek-v4.1-flash'],
          modelsSyncedAt: null,
          prices: {},
          priceRate: 1,
          concurrency: null,
        },
        model: 'deepseek-v4.1-flash',
        effort: 'low',
      },
    });
    assert.equal(testRes.status, 200);
    assert.equal(testRes.data.ok, true);
    assert.equal(captured[0]!.headers.get('x-opencode-session'), '550e8400-e29b-41d4-a716-446655440000');
    assert.equal(captured[0]!.headers.get('cf-aig-authorization'), 'Bearer cf-aig-super-secret-9999');
    assert.equal(captured[0]!.headers.get('x-draft-only'), 'draft-secret-val');

    // 同步上游模型接口同样透传自定义请求头
    const syncRes = await adminJson('/api/admin/ai/models/sync', {
      method: 'POST',
      body: {
        channel: {
          id: 'gw',
          name: 'Gateway',
          provider: 'openai',
          baseUrl: OPENAI_BASE,
          headers: {
            'x-opencode-session': '550e8400-e29b-41d4-a716-446655440000',
            'cf-aig-authorization': 'Bear********9999',
          },
          models: [],
          modelsSyncedAt: null,
          prices: {},
          priceRate: 1,
          concurrency: null,
        },
      },
    });
    assert.equal(syncRes.status, 200);
    assert.deepEqual(syncRes.data.models, ['deepseek-v4.1-flash']);
    assert.equal(captured[1]!.headers.get('x-opencode-session'), '550e8400-e29b-41d4-a716-446655440000');
    assert.equal(captured[1]!.headers.get('cf-aig-authorization'), 'Bearer cf-aig-super-secret-9999');

    // 站内助手流式对话同样透传自定义请求头（包含覆盖后的 User-Agent）
    const events: unknown[] = [];
    await assistantMod.runAssistant(auth(), [{ role: 'user', content: 'hi' }], (e) => events.push(e), new AbortController().signal);
    assert.equal(captured[2]!.headers.get('x-opencode-session'), '550e8400-e29b-41d4-a716-446655440000');
    assert.equal(captured[2]!.headers.get('cf-aig-authorization'), 'Bearer cf-aig-super-secret-9999');
    assert.equal(captured[2]!.headers.get('user-agent'), 'DaMail-Custom/1.0');

    // 验证 /api/admin/ai/test 的通用审计日志也不会记录任何请求头的值
    await new Promise((r) => setTimeout(r, 50));
    const testLogs = await env.db
      .select()
      .from(env.schema.auditLogs)
      .where(eq(env.schema.auditLogs.action, 'POST /api/admin/ai/test'))
      .orderBy(desc(env.schema.auditLogs.id));
    assert.ok(testLogs.length >= 1);
    assert.ok(!JSON.stringify(testLogs).includes('draft-secret-val'), 'POST /api/admin/ai/test 审计日志不应包含请求头的值');
  });

  test('无 apiKey 且在自定义头里显式传 Authorization 时不丢弃该头', async () => {
    let seenAuth: string | null = null;
    stubFetch((_url, init) => {
      seenAuth = new Headers(init?.headers).get('authorization');
      return jsonRes({ object: 'list', data: [{ id: 'local-model' }] });
    });

    const models = await aiMod.fetchUpstreamModels({
      provider: 'openai',
      baseUrl: OPENAI_BASE,
      apiKey: null,
      headers: { authorization: 'Custom token-123' },
    });
    assert.deepEqual(models, ['local-model']);
    assert.equal(seenAuth, 'Custom token-123');
  });

  test('OpenAI Responses 与 Anthropic（含站内助手流式调用）均透传自定义请求头', async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    stubFetch((url, init) => {
      captured.push({ url, headers: new Headers(init?.headers) });
      if (url.startsWith(OPENAI_BASE)) {
        return jsonRes({
          id: 'resp_1',
          object: 'response',
          status: 'completed',
          output_text: 'ok',
          output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 5, output_tokens: 2 },
        });
      }
      if (url.endsWith('/v1/models')) return jsonRes({ data: [{ id: 'claude-sonnet-5-5', type: 'model', created_at: '2026-01-01T00:00:00Z', display_name: 'Claude' }], has_more: false });
      return sseRes([
        'event: message_start',
        `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-5-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } })}`,
        '',
        'event: content_block_start',
        `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
        '',
        'event: content_block_delta',
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } })}`,
        '',
        'event: content_block_stop',
        `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
        '',
        'event: message_delta',
        `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })}`,
        '',
        'event: message_stop',
        `data: ${JSON.stringify({ type: 'message_stop' })}`,
        '',
      ]);
    });

    await aiMod.saveAiSettings({
      enabled: true,
      channels: [
        {
          id: 'resp',
          name: 'Responses',
          provider: 'openai-responses',
          baseUrl: OPENAI_BASE,
          apiKey: 'sk-resp',
          headers: { 'x-opencode-session': '11111111-1111-4111-8111-111111111111' },
          models: ['gpt-6.2-sol'],
          modelsSyncedAt: null,
          prices: {},
          priceRate: 1,
        },
        {
          id: 'claude',
          name: 'Claude Proxy',
          provider: 'anthropic',
          baseUrl: ANTHROPIC_BASE,
          apiKey: 'sk-ant-test',
          headers: { 'x-proxy-route': 'claude-pool', 'x-opencode-session': '22222222-2222-4222-8222-222222222222' },
          models: ['claude-sonnet-5-5'],
          modelsSyncedAt: null,
          prices: {},
          priceRate: 1,
        },
      ],
      channelId: 'resp',
      model: 'gpt-6.2-sol',
      effort: 'low',
      assistantChannelId: 'claude',
      assistantModel: 'claude-sonnet-5-5',
      assistantEffort: null,
      translateChannelId: null,
      translateModel: null,
      translateLanguage: '简体中文',
      analysisEnabled: true,
      accountIds: null,
    });

    const out = await aiMod.generateText('sys', 'user', { purpose: 'report' });
    assert.equal(out, 'ok');
    assert.equal(captured[0]!.url, `${OPENAI_BASE}/responses`);
    assert.equal(captured[0]!.headers.get('x-opencode-session'), '11111111-1111-4111-8111-111111111111');

    const events: unknown[] = [];
    await assistantMod.runAssistant(auth(), [{ role: 'user', content: 'hi' }], (e) => events.push(e), new AbortController().signal);
    const antReq = captured.find((c) => c.url.startsWith(ANTHROPIC_BASE));
    assert.ok(antReq, '应调用 Anthropic 代理接口');
    assert.equal(antReq.headers.get('x-proxy-route'), 'claude-pool');
    assert.equal(antReq.headers.get('x-opencode-session'), '22222222-2222-4222-8222-222222222222');
  });
});

describe('OpenCode Go：按 Base URL 自动补请求头', () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  function chatStub(captured: Array<{ url: string; headers: Headers }>) {
    stubFetch((url, init) => {
      captured.push({ url, headers: new Headers(init?.headers) });
      if (String(init?.body ?? '').includes('"stream":true')) {
        return sseRes([
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}`,
          '',
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}`,
          '',
          'data: [DONE]',
          '',
        ]);
      }
      return jsonRes({
        id: 'c2',
        object: 'chat.completion',
        created: 1,
        model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    });
  }

  async function saveChannel(baseUrl: string, headers: Record<string, string> = {}) {
    await aiMod.saveAiSettings({
      enabled: true,
      channels: [{ id: 'oc', name: 'OpenCode Go', provider: 'openai', baseUrl, apiKey: 'sk-oc', headers, models: ['m'], modelsSyncedAt: null, prices: {}, priceRate: 1 }],
      channelId: 'oc',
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

  test('只认 opencode.ai 及其子域名，不认仿冒域名', () => {
    assert.equal(aiMod.isOpencodeGateway('https://opencode.ai/zen/go/v1'), true);
    assert.equal(aiMod.isOpencodeGateway('https://api.opencode.ai/v1'), true);
    assert.equal(aiMod.isOpencodeGateway('https://opencode.ai.evil.example/v1'), false);
    assert.equal(aiMod.isOpencodeGateway('https://notopencode.ai/v1'), false);
    assert.equal(aiMod.isOpencodeGateway(OPENAI_BASE), false);
    assert.equal(aiMod.isOpencodeGateway(null), false);
    assert.equal(aiMod.isOpencodeGateway('not a url'), false);
  });

  test('后台任务：同一用途 session 稳定、不同用途不同，并带 DaMail User-Agent', async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    chatStub(captured);
    await saveChannel(OPENCODE_BASE);

    await aiMod.generateText('sys', 'a', { purpose: 'report' });
    await aiMod.generateText('sys', 'b', { purpose: 'report' });
    await aiMod.generateText('sys', 'c', { purpose: 'reply' });
    const [r1, r2, r3] = captured.map((c) => c.headers.get('x-opencode-session'));
    assert.match(r1!, UUID_RE);
    assert.equal(r1, r2, '同一用途应复用同一个 session');
    assert.notEqual(r1, r3, '不同用途应使用不同 session');
    assert.equal(captured[0]!.headers.get('user-agent'), 'DaMail');
  });

  test('站内助手：同一对话 session 稳定、不同对话不同', async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    chatStub(captured);
    await saveChannel(OPENCODE_BASE);

    const run = (conversationId: number) =>
      assistantMod.runAssistant(auth(), [{ role: 'user', content: 'hi' }], () => {}, new AbortController().signal, undefined, { conversationId });
    await run(101);
    await run(101);
    await run(202);
    const [a1, a2, b1] = captured.map((c) => c.headers.get('x-opencode-session'));
    assert.match(a1!, UUID_RE);
    assert.equal(a1, a2, '同一对话应复用同一个 session');
    assert.notEqual(a1, b1, '不同对话应使用不同 session');
  });

  test('自定义请求头优先；其他服务商不带 x-opencode-session', async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    chatStub(captured);

    await saveChannel(OPENCODE_BASE, { 'X-OpenCode-Session': 'manual-session', 'user-agent': 'MyAgent/2.0' });
    await aiMod.generateText('sys', 'u', { purpose: 'report' });
    assert.equal(captured[0]!.headers.get('x-opencode-session'), 'manual-session');
    assert.equal(captured[0]!.headers.get('user-agent'), 'MyAgent/2.0');

    await saveChannel(OPENAI_BASE);
    await aiMod.generateText('sys', 'u', { purpose: 'report' });
    assert.equal(captured[1]!.headers.get('x-opencode-session'), null);
    assert.notEqual(captured[1]!.headers.get('user-agent'), 'DaMail');
  });
});
