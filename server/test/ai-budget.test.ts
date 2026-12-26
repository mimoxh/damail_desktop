import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Browser, callTool, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let browser: Browser;
let budget: typeof import('../src/services/ai-budget.js');
let usage: typeof import('../src/services/ai-usage.js');
let gate: typeof import('../src/services/ai-limit.js');
let jobs: typeof import('../src/services/jobs.js');
const url = '/api/admin/ai/budget';
const daily = { daily: 10, monthly: null, warningPercent: 80 };
const channel = { channelId: 'test', channelName: 'test', provider: 'openai' as const, model: 'mock', price: { input: 1, output: 2 }, concurrency: 1 };
const charge = (dollars: number) =>
  usage.recordAiRequest(channel, 'assistant', {
    started: Date.now(),
    usage: { inputTokens: dollars * 1e6, outputTokens: 0 },
  });
function request(path: string, body: unknown, confirmed = false) {
  return browser.request(path, {
    method: path === url ? 'PUT' : 'POST',
    headers: { 'content-type': 'application/json', 'x-damail': '1', ...(confirmed ? { 'x-damail-ai-budget': 'confirm' } : {}) },
    body: JSON.stringify(body),
  });
}

before(async () => {
  env = await setup();
  browser = new Browser(env.base);
  budget = await import('../src/services/ai-budget.js');
  usage = await import('../src/services/ai-usage.js');
  gate = await import('../src/services/ai-limit.js');
  jobs = await import('../src/services/jobs.js');
  assert.equal((await request('/api/auth/login', { username: 'alice', password: PASSWORD })).status, 200);
  const ai = await import('../src/services/ai.js');
  await ai.saveAiSettings({
    ...(await ai.getAiSettings()),
    enabled: true,
    analysisEnabled: true,
    model: 'mock',
    channelId: 'test',
    channels: [
      {
        id: 'test',
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:9',
        apiKey: 'fake',
        name: 'test',
        models: ['mock'],
        modelsSyncedAt: null,
        prices: { mock: channel.price },
        priceRate: 1,
        concurrency: 1,
        headers: {},
      },
    ],
  });
});

beforeEach(async () => {
  gate.resetAiGates();
  await env.db.delete(env.schema.settings).where(eq(env.schema.settings.key, 'ai_budget'));
  await env.db.delete(env.schema.aiRequests);
  await env.db.delete(env.schema.jobs);
  await env.db.delete(env.schema.channels);
});

after(async () => {
  jobs?.stopJobs();
  await env?.close();
});

test('预算管理仅限登录会话，默认关闭，启用时计入历史请求，调高或关闭后立即恢复', async () => {
  assert.equal((await fetch(env.base + url)).status, 401);
  const initial = await browser.request(url);
  assert.equal(initial.status, 200);
  assert.deepEqual((await initial.json()).config, { ...daily, daily: null });
  for (const invalid of [{ daily: 0 }, { monthly: -1 }, { warningPercent: 100 }, { warningPercent: 0.5 }]) {
    assert.equal((await request(url, { ...daily, ...invalid })).status, 400);
  }
  await charge(10);
  await budget.checkAiBudget();
  assert.equal((await request(url, daily)).status, 200);
  assert.equal((await budget.getAiBudget()).paused, true);
  assert.equal((await budget.saveAiBudget({ ...daily, daily: 12 })).daily.remaining, 2);
  await budget.checkAiBudget();
  assert.equal((await budget.saveAiBudget({ ...daily, daily: null, monthly: 8 })).paused, true);
  assert.equal((await budget.saveAiBudget({ ...daily, daily: null })).paused, false);
});

test('并发记账只触发一次预警和一次暂停，反复保存和重读持久状态不重复通知', async () => {
  await env.db.insert(env.schema.channels).values({ name: 'test', type: 'webhook', configEnc: 'unused', events: ['ai.budget'] });
  const alerts = () => env.db.select().from(env.schema.jobs).where(eq(env.schema.jobs.type, 'notify'));
  await budget.saveAiBudget(daily);
  await Promise.all(Array.from({ length: 8 }, () => charge(1)));
  const first = await budget.getAiBudget();
  assert.equal(first.daily.warning, true);
  assert.equal(first.daily.remaining, 2);
  assert.equal((await alerts()).length, 1);
  await Promise.all([charge(1), charge(1), charge(1)]);
  await budget.saveAiBudget(daily);
  const reached = await budget.getAiBudget();
  assert.equal(reached.daily.spent, 11);
  assert.equal(reached.daily.remaining, 0);
  assert.equal(reached.paused, true);
  assert.equal((await alerts()).length, 2);
  assert.equal((await usage.getAiStats(1)).totals.cost, reached.daily.spent);
});

test('日月分别重置，跨日仍受月限额约束，跨年恢复', async (t) => {
  const now = new Date(2026, 11, 24, 12);
  t.mock.timers.enable({ apis: ['Date'], now });
  await budget.saveAiBudget({ ...daily, monthly: 10 });
  await charge(10);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const current = await budget.getAiBudget();
  assert.equal(current.daily.resetAt, tomorrow.toISOString());
  assert.equal(current.monthly.resetAt, nextMonth.toISOString());
  t.mock.timers.setTime(tomorrow.getTime());
  const next = await budget.getAiBudget();
  assert.equal(next.daily.spent, 0);
  assert.equal(next.paused, true);
  t.mock.timers.setTime(nextMonth.getTime());
  assert.equal((await budget.getAiBudget()).paused, false);
  assert.equal(budget.budgetWindow('monthly', new Date(2026, 11, 31)).end.getTime(), new Date(2027, 0, 1).getTime());
});

test('无单价、缺少用量分开记账，补算触发预算，重复补算不重复累计', async () => {
  await budget.saveAiBudget(daily);
  await usage.recordAiRequest({ ...channel, price: null }, 'test', { started: Date.now(), usage: { inputTokens: 2e6, outputTokens: 4e6 } });
  await usage.recordAiRequest(channel, 'reply', { started: Date.now(), error: 'no usage' });
  assert.equal((await budget.getAiBudget()).daily.missing, 2);
  const { totals } = await usage.getAiStats(1);
  assert.equal(totals.missingUsage, 1);
  assert.equal(totals.unpriced, 1);
  const { recostAiRequests } = await import('../src/services/ai-prices.js');
  assert.equal(await recostAiRequests(), 1);
  assert.equal(await recostAiRequests(), 0);
  const result = await budget.getAiBudget();
  assert.equal(result.daily.missing, 1);
  assert.equal(result.daily.spent, 10);
  assert.equal(result.paused, true);
});

test('小额预算精确触发预警，缓存命中与写入按各自单价累计', async () => {
  await budget.saveAiBudget({ ...daily, daily: 0.07 });
  await usage.recordAiRequest({ ...channel, price: { ...channel.price, cacheRead: 0.5, cacheWrite: 2 } }, 'classify', {
    started: Date.now(),
    usage: { inputTokens: 46000, outputTokens: 5000, cacheReadTokens: 20000, cacheWriteTokens: 10000 },
  });
  const { daily: day } = await budget.getAiBudget();
  assert.equal(day.spent, 0.056);
  assert.equal(day.warning, true);
  assert.equal(day.reached, false);
});

test('等待渠道时预算耗尽，不发出排队请求，不虚增用量，归还渠道名额', async () => {
  await budget.saveAiBudget(daily);
  const release = await gate.acquireAiSlot(channel);
  let sent = 0;
  const waiting = usage.trackAi(channel, 'classify', async () => ++sent);
  for (let i = 0; i < 100 && !gate.aiGateState('test')?.waiting; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(gate.aiGateState('test')?.waiting, 1);
  await charge(10);
  release();
  await assert.rejects(waiting, budget.AiBudgetExceeded);
  assert.equal(sent, 0);
  assert.equal(gate.aiGateState('test')?.active, 0);
  assert.equal((await usage.getAiStats(1)).totals.requests, 1);
});

test('重试前重新核对预算，已确认的手动请求仍计费', async () => {
  await budget.saveAiBudget(daily);
  let sent = 0;
  await assert.rejects(
    usage.trackAi(channel, 'classify', async (u) => {
      sent++;
      u.inputTokens = 10e6;
      u.outputTokens = 0;
      throw new gate.RateLimitError('429', 1);
    }),
    budget.AiBudgetExceeded,
  );
  assert.equal(sent, 1);
  await usage.trackAi({ ...channel, budgetConfirmed: true }, 'classify', async (u) => {
    u.inputTokens = 1e6;
    u.outputTokens = 0;
  });
  assert.equal((await budget.getAiBudget()).daily.spent, 11);
});

test('预算充足时报告摘要遇到连接错误和 503 后恢复，每次尝试都经过外层记账', async (t) => {
  await budget.saveAiBudget(daily);
  const ai = await import('../src/services/ai.js');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) throw new TypeError('connection reset');
    if (calls === 2) return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
    return Response.json({ choices: [{ message: { content: 'summary' } }], usage: { prompt_tokens: 1e6, completion_tokens: 0 } });
  });
  assert.equal(await ai.generateText('system', 'user', { purpose: 'report' }), 'summary');
  assert.equal(calls, 3);
  const { totals } = await usage.getAiStats(1);
  assert.equal(totals.requests, 3);
  assert.equal(totals.errors, 2);
  assert.equal((await budget.getAiBudget()).daily.spent, 1);
  assert.equal(gate.aiChannelStatus().test?.limitedCount, 0);
});

test('瞬态故障最多重试两次，保留 SDK 重试时不叠加，永久错误直接返回', async () => {
  async function attempts(error: Error, expectedRetries?: number, budgetConfirmed = false) {
    let calls = 0;
    await assert.rejects(
      usage.trackAi({ ...channel, budgetConfirmed }, 'labels', async (_, maxRetries) => {
        assert.equal(maxRetries, expectedRetries);
        calls++;
        throw error;
      }),
      (err) => err === error,
    );
    return calls;
  }
  const transient = new jobs.RetryableError('503');
  assert.equal(await attempts(transient), 1);
  await budget.saveAiBudget({ ...daily, daily: null, monthly: 10 });
  assert.equal(await attempts(transient, undefined, true), 1);
  assert.equal(await attempts(new Error('400'), 0), 1);
  assert.equal(await attempts(transient, 0), 3);
});

test('标签推荐退避时释放渠道名额，其他请求耗尽预算后不再重试', async () => {
  await budget.saveAiBudget(daily);
  let calls = 0;
  const pending = usage.trackAi(channel, 'labels', async () => {
    calls++;
    throw new jobs.RetryableError('connection reset');
  });
  const stopped = assert.rejects(pending, budget.AiBudgetExceeded);
  for (let i = 0; i < 100 && (!calls || gate.aiGateState('test')?.active); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(gate.aiGateState('test')?.active, 0);
  await charge(10);
  await stopped;
  assert.equal(calls, 1);
});

test('MCP 搜索和翻译只接受本次超额确认，读取已有译文免费，重新翻译仍需确认', async (t) => {
  await budget.saveAiBudget(daily);
  await charge(10);
  const realFetch = globalThis.fetch;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('http://127.0.0.1:9/')) return realFetch(input, init);
    calls++;
    const content = JSON.stringify({ intent: 'find', filters: '', keywords: [], results: [], subject: 'subject', body: 'translated' });
    return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 1e6, completion_tokens: 0 } });
  });
  const id = env.messages.home.id;
  for (const [name, args] of [['semantic_search', { query: 'work' }], ['translate_email', { id, force: true }]] as const) {
    const before = calls;
    const blocked = await callTool(env, env.apiKey.value, name, args);
    assert.equal(blocked.json.result?.isError, true);
    assert.match(blocked.json.result?.content?.[0]?.text ?? '', /ai_budget_exceeded.*confirm_budget/);
    assert.equal(calls, before);
    const ok = await callTool(env, env.apiKey.value, name, { ...args, confirm_budget: true });
    assert.equal(ok.json.result?.isError, undefined, ok.text);
    assert.ok(calls > before);
    const after = calls;
    assert.equal((await callTool(env, env.apiKey.value, name, args)).json.result?.isError, true);
    assert.equal(calls, after);
  }
  const beforeCache = calls;
  const cached = await callTool(env, env.apiKey.value, 'translate_email', { id });
  assert.match(cached.json.result?.content?.[0]?.text ?? '', /translated/);
  assert.equal(calls, beforeCache);
  assert.equal((await budget.getAiBudget()).daily.spent, 10 + calls);
});

test('手动操作必须确认，未确认前不创建会话、任务或请求，已缓存的译文可读', async () => {
  await budget.saveAiBudget(daily);
  await charge(10);
  const id = env.messages.work.id;
  const paths: Array<[string, object]> = [
    ['/api/admin/ai/backfill', { limit: 1 }],
    ['/api/admin/assistant/chat', { content: 'hello' }],
    ['/api/admin/label-suggestions/run', {}],
    ['/api/v1/search/semantic', { q: 'test' }],
    [`/api/v1/messages/${id}/translate`, {}],
    [`/api/v1/messages/${id}/reanalyze`, {}],
  ];
  for (const [path, body] of paths) {
    const response = await request(path, body);
    assert.equal(response.status, 409, path);
    assert.equal(response.headers.get('x-damail-ai-budget'), 'exhausted');
  }
  assert.equal((await env.db.select().from(env.schema.assistantConversations)).length, 0);
  assert.equal((await env.db.select().from(env.schema.jobs)).length, 0);
  assert.equal((await usage.getAiStats(1)).totals.requests, 1);
  const ai = await import('../src/services/ai.js');
  const language = (await ai.getTranslateAiConfig()).language;
  await env.db.insert(env.schema.messageTranslations).values({ messageId: id, language, subject: 'test', body: 'saved', model: 'mock' });
  assert.equal((await request(`/api/v1/messages/${id}/translate`, {})).status, 200);
  assert.equal((await request('/api/admin/ai/backfill', { limit: 1 }, true)).status, 200);
  const queued = await env.db.query.jobs.findFirst();
  assert.equal(queued?.payload.budgetConfirmed, true);
});

test('暂停时邮件保留安全检测和普通收信规则，任务正常完成，恢复后不补跑', async () => {
  await budget.saveAiBudget(daily);
  await charge(10);
  const id = env.messages.work.id;
  // 指向本机不通的端口：只看有没有排推送任务，不真正投递
  const { encryptChannelConfig } = await import('../src/services/notify.js');
  const [target] = await env.db
    .insert(env.schema.channels)
    .values({ name: 'local', type: 'webhook', configEnc: encryptChannelConfig({ url: 'http://127.0.0.1:9/hook' }) })
    .returning();
  await env.db.insert(env.schema.rules).values({
    name: 'local',
    conditions: [{ field: 'subject', op: 'contains', value: 'work-mail' }],
    actions: [{ type: 'ai_reply' }, { type: 'notify', channelId: target!.id }],
  });
  await jobs.startJobs();
  try {
    await jobs.enqueue('process_message', { messageId: id });
    for (let i = 0; i < 100; i++) {
      const job = await env.db.query.jobs.findFirst({ where: eq(env.schema.jobs.type, 'process_message') });
      if (job?.status === 'done') {
        assert.equal(job.attempts, 1);
        assert.equal(job.result?.ai, 'budget_paused');
        assert.equal((await env.db.query.rules.findFirst())?.matchCount, 1);
        assert.ok(await env.db.query.messageSecurity.findFirst({ where: eq(env.schema.messageSecurity.messageId, id) }));
        await budget.saveAiBudget({ ...daily, daily: 20 });
        const all = await env.db.select().from(env.schema.jobs);
        assert.equal(all.filter((j) => j.type === 'process_message').length, 1);
        assert.equal(all.filter((j) => j.type === 'notify' && j.payload.channelId === target!.id).length, 1);
        assert.equal((await usage.getAiStats(1)).totals.requests, 1);
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail('等待收信任务超时');
  } finally {
    jobs.stopJobs();
  }
});
