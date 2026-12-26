import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let browser: Browser;
let ai: typeof import('../src/services/ai.js');
const headers = { 'content-type': 'application/json', 'x-damail': '1' };

before(async () => {
  env = await setup();
  ai = await import('../src/services/ai.js');
  browser = new Browser(env.base);
  const login = await browser.request('/api/auth/login', {
    method: 'POST',
    headers,
    body: JSON.stringify({ username: env.users.alice.username, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
});

after(async () => env?.close());

const main = { id: 'main', name: '主渠道', provider: 'openai', models: ['A', 'B'] };
const other = { id: 'other', name: '备用渠道', provider: 'openai-responses', models: ['C', 'D'] };
const initial = {
  enabled: true,
  channels: [main, other],
  channelId: main.id,
  model: 'A',
  effort: 'low',
  assistantModel: 'B',
  translateModel: 'A',
};

async function save(changes: Record<string, unknown> = {}, status = 200) {
  const res = await browser.request('/api/admin/ai', { method: 'PUT', headers, body: JSON.stringify({ ...initial, ...changes }) });
  assert.equal(res.status, status, await res.text());
  return ai.getAiSettings();
}

async function effectiveModels() {
  const configs = await Promise.all([ai.getAiConfig(), ai.getAssistantAiConfig(), ai.getTranslateAiConfig()]);
  return configs.map(({ channelId, model }) => [channelId, model]);
}

test('首次单独保存自动分析范围不会创建虚构的默认渠道', async () => {
  const saved = await ai.saveAnalysisSettings({ analysisEnabled: false, accountIds: null });
  assert.equal(saved.analysisEnabled, false);
  assert.deepEqual(saved.channels, []);
});

test('首次配置未同步的兼容渠道允许手填与初始预设同名的模型', async () => {
  const saved = await save({ channels: [{ ...main, models: [] }], model: 'claude-opus-5-5' });
  assert.equal(saved.model, 'claude-opus-5-5');
});

test('切换代理后重新手填原模型名，空列表和仅列出其他模型时均按提交值保存', async () => {
  for (const models of [[], ['gpt-4.1']]) {
    const name = 'gpt-4o';
    const current = { channels: [{ ...main, models: [name] }], model: name, assistantModel: null, translateModel: null };
    await save(current);
    await save({ ...current, channels: [...current.channels, { ...other, models }], channelId: other.id });
    assert.deepEqual(await effectiveModels(), [['other', name], ['other', name], ['other', name]]);
  }
});

test('清空列表后手填原名，助手和翻译在独立渠道也可使用同名模型', async () => {
  await save();
  await save({
    channels: [{ ...main, models: [] }, other],
    assistantChannelId: other.id,
    translateChannelId: other.id,
  });
  assert.deepEqual(await effectiveModels(), [['main', 'A'], ['other', 'B'], ['other', 'A']]);
  const res = await browser.request('/api/admin/assistant/models', { headers });
  assert.equal(res.status, 200);
  const options = (await res.json()) as { default: { channelId: string; model: string } };
  assert.equal(options.default.channelId, 'other');
  assert.equal(options.default.model, 'B');
});

test('保持指定渠道和手填名称，助手临时选项不能继续使用已删除模型', async () => {
  await save({ assistantModel: 'custom', translateModel: 'B' });
  await save({ channels: [{ ...main, models: ['B'] }, other], model: 'B', assistantModel: 'custom', translateModel: 'B' });
  assert.deepEqual(await effectiveModels(), [['main', 'B'], ['main', 'custom'], ['main', 'B']]);
  assert.equal((await ai.getAssistantAiConfig({ channelId: 'main', model: 'A' })).model, 'custom');
  assert.equal((await ai.getAssistantAiConfig({ channelId: 'other', model: 'D' })).model, 'D');
});

test('删除独立渠道清理悬空引用，已明确改为跟随默认渠道的手填值仍保留', async () => {
  const pinned = { assistantChannelId: 'other', assistantModel: 'C', translateChannelId: 'other', translateModel: 'custom' };
  await save(pinned);
  const saved = await save({ ...pinned, channels: [main], translateChannelId: null });
  assert.equal(saved.assistantChannelId, null);
  assert.equal(saved.translateChannelId, null);
  assert.deepEqual(await effectiveModels(), [['main', 'A'], ['main', 'A'], ['main', 'custom']]);
});

test('默认渠道必须存在，默认模型和独立渠道模型都不能为空，允许同渠道跟随默认模型', async () => {
  await save();
  await save({ channels: [other] }, 400);
  await save({ channelId: other.id, model: '  ' }, 400);
  await save({ assistantChannelId: other.id, assistantModel: null }, 400);
  await save({ translateChannelId: other.id, translateModel: '  ' }, 400);
  assert.equal((await ai.getAiConfig()).channelId, 'main');
  await save({ assistantChannelId: main.id, assistantModel: null, model: 'B', translateModel: null });
  assert.deepEqual(await effectiveModels(), [['main', 'B'], ['main', 'B'], ['main', 'B']]);
});

test('停用后清空所有渠道时一并清除残留的渠道和模型名', async () => {
  const stale = { channels: [], model: 'custom', assistantChannelId: main.id, assistantModel: 'x', translateChannelId: other.id, translateModel: 'y' };
  await save(stale, 400);
  const empty = await save({ ...stale, enabled: false });
  assert.equal(empty.channelId, '');
  assert.equal(empty.model, '');
  assert.equal(empty.assistantChannelId, null);
  assert.equal(empty.assistantModel, null);
  assert.equal(empty.translateChannelId, null);
  assert.equal(empty.translateModel, null);
});

test('旧配置的独立渠道缺少模型时仍可修改分析范围，运行时按实际候选回退', async () => {
  const legacy = {
    ...initial,
    channels: [main, { ...other, provider: 'anthropic', models: [] }],
    assistantChannelId: other.id,
    assistantModel: null,
    translateChannelId: 'removed',
    translateModel: 'old',
  };
  await env.db
    .insert(env.schema.settings)
    .values({ key: 'ai', value: legacy })
    .onConflictDoUpdate({ target: env.schema.settings.key, set: { value: legacy } });
  const accountIds = [env.accounts.work.id];
  const res = await browser.request('/api/admin/ai/analysis', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ enabled: false, accountIds }),
  });
  assert.equal(res.status, 200);
  const saved = await ai.getAiSettings();
  assert.equal(saved.analysisEnabled, false);
  assert.deepEqual(saved.accountIds, accountIds);
  assert.equal(saved.assistantChannelId, other.id);
  assert.equal(saved.assistantModel, null);
  assert.equal(saved.translateChannelId, 'removed');
  assert.equal(saved.translateModel, 'old');
  assert.deepEqual(await effectiveModels(), [['main', 'A'], ['main', 'A'], ['main', 'A']]);
});
