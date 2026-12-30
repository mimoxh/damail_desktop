import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { callTool, mcp, obtainTokens, setup, type Env } from './helpers.js';

let env: Env;
before(async () => {
  env = await setup();
});
after(() => env?.close());

async function capabilities(token: string) {
  const res = await callTool(env, token, 'get_capabilities');
  assert.equal(res.status, 200, res.text);
  assert.ok(res.json.result?.content?.[0], res.text);
  const result = JSON.parse(res.json.result.content[0].text);
  assert.deepEqual((res.json.result as { structuredContent?: unknown }).structuredContent, result);
  assert.ok(!res.text.includes(token));
  return result;
}

test('API Key 返回实际授权的工具、运行版本和限额，开发环境版本与 MCP 握手一致', async () => {
  const key = env.apiKey.value;
  const init = await mcp(env, key, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  const result = await capabilities(key);
  assert.equal(result.version, 'dev');
  assert.equal(result.commit, null);
  assert.equal(JSON.parse(init.text).result.serverInfo.version, result.version);
  assert.ok(result.uptimeSeconds >= 0);
  assert.equal(result.authKind, 'apiKey');
  assert.deepEqual(result.scopes, env.apiKey.row.scopes);
  const tools = (await mcp(env, key, 'tools/list')).json.result!.tools!;
  assert.deepEqual(result.authorizedTools.sort(), tools.map((t) => t.name).sort());
  assert.ok(result.authorizedTools.includes('send_draft'));
  assert.equal(result.limits.sendDelaySec, 600);
  assert.equal(result.limits.maxSearchResults, 50);
  assert.equal(result.limits.sendLimitPerHour, null);
  assert.equal(result.sync.enabled, false);
  assert.equal(result.sync.accounts.length, 2);
  assert.deepEqual(result.features, { aiEnabled: false, semanticSearchConfigured: false });
});

test('OAuth 只读授权不包含需要额外权限的工具，仅显示授权邮箱的同步状态', async () => {
  const { accounts } = env.schema;
  const id = env.accounts.work.id;
  const lastSyncAt = new Date('2026-01-02T03:04:05Z');
  await env.db.update(accounts).set({ lastSyncAt, status: 'error', lastError: 'private details' }).where(eq(accounts.id, id));
  const { access_token } = await obtainTokens(env, { scope: 'mail:read', mailboxes: [id] });
  const tools = (await mcp(env, access_token!, 'tools/list')).json.result!.tools!;
  assert.ok(tools.some((t) => t.name === 'send_draft'));
  const tool = tools.find((t) => t.name === 'get_capabilities');
  assert.deepEqual(tool?._meta?.securitySchemes, [{ type: 'oauth2', scopes: ['mail:read'] }]);
  const result = await capabilities(access_token!);
  assert.equal(result.authKind, 'oauth');
  assert.deepEqual(result.scopes, ['mail:read']);
  assert.ok(result.authorizedTools.includes('get_capabilities'));
  for (const name of ['send_draft', 'update_draft', 'mark_emails', 'get_report', 'list_reports']) {
    assert.ok(!result.authorizedTools.includes(name), name);
  }
  assert.equal(result.limits.sendLimitPerHour, 2);
  assert.deepEqual(result.sync.accounts, [{ id, enabled: false, status: 'error', lastSyncAt: lastSyncAt.toISOString() }]);
  assert.doesNotMatch(JSON.stringify(result), /private details|@local\.test/);
});

test('仅暴露 AI 开关和语义搜索配置状态，不调用模型或返回其连接信息', async () => {
  const { getAiSettings, saveAiSettings } = await import('../src/services/ai.js');
  const original = await getAiSettings();
  try {
    await saveAiSettings({
      ...original,
      enabled: true,
      channelId: 'private',
      model: 'private-model',
      channels: [{
        id: 'private', name: 'private-channel', provider: 'openai', baseUrl: 'https://private.example',
        apiKey: 'private-key', models: [], modelsSyncedAt: null, prices: {}, priceRate: 1,
      }],
    });
    const result = await capabilities(env.apiKey.value);
    assert.deepEqual(result.features, { aiEnabled: true, semanticSearchConfigured: true });
    assert.doesNotMatch(JSON.stringify(result), /private|baseUrl|apiKeyEnc|headers/);
  } finally {
    await saveAiSettings({ ...original, channels: original.channels.map((ch) => ({ ...ch, apiKey: ch.apiKey ?? '' })) });
  }
});
