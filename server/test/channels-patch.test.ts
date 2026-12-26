/**
 * 修改通知渠道：请求里没有提交的字段保持不变（events 和 enabled 在创建时有默认值，修改时不能套用），
 * 提交了的字段照常生效；创建时的默认值不变。
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let notify: typeof import('../src/services/notify.js');

type PublicChannel = { id: number; name: string; type: string; events: string[]; enabled: boolean; config: Record<string, string> };

function admin(path: string, method: string, body?: unknown) {
  return web.request(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-damail': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function create(body: Record<string, unknown>) {
  const res = await admin('/api/admin/channels', 'POST', body);
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()) as PublicChannel;
}

const row = async (id: number) => (await env.db.query.channels.findFirst({ where: (c, { eq }) => eq(c.id, id) }))!;

/** 一个订阅了两个事件、已停用的 webhook 渠道 */
const disabledWebhook = () =>
  create({ name: '原名称', type: 'webhook', config: { url: 'https://example.com/hook', secret: 'top-secret-value' }, events: ['message.received', 'draft.sent'], enabled: false });

before(async () => {
  env = await setup();
  notify = await import('../src/services/notify.js');
  web = new Browser(env.base);
  const res = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(res.status, 200);
});

after(async () => {
  await env?.close();
});

describe('PATCH /api/admin/channels/:id', () => {
  test('只提交 config：events 和停用状态保持不变', async () => {
    const ch = await disabledWebhook();
    const res = await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { config: { url: 'https://example.com/other', secret: ch.config.secret } });
    assert.equal(res.status, 200);
    const out = (await res.json()) as PublicChannel;
    assert.deepEqual(out.events, ['message.received', 'draft.sent']);
    assert.equal(out.enabled, false);
    const saved = await row(ch.id);
    assert.deepEqual(saved.events, ['message.received', 'draft.sent']);
    assert.equal(saved.enabled, false);
    assert.equal(saved.name, '原名称');
    // config 已更新，遮盖的 secret 沿用原值
    assert.deepEqual(notify.readChannelConfig(saved), { url: 'https://example.com/other', secret: 'top-secret-value' });
  });

  test('只提交 name：events、enabled 和 config 保持不变', async () => {
    const ch = await disabledWebhook();
    const original = notify.readChannelConfig(await row(ch.id));
    const res = await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { name: '新名称' });
    assert.equal(res.status, 200);
    const saved = await row(ch.id);
    assert.equal(saved.name, '新名称');
    assert.deepEqual(saved.events, ['message.received', 'draft.sent']);
    assert.equal(saved.enabled, false);
    assert.deepEqual(notify.readChannelConfig(saved), original);
  });

  test('只提交 enabled 或只提交 events：另一个保持不变', async () => {
    const ch = await disabledWebhook();
    assert.equal((await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { enabled: true })).status, 200);
    let saved = await row(ch.id);
    assert.equal(saved.enabled, true);
    assert.deepEqual(saved.events, ['message.received', 'draft.sent']);
    assert.equal((await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { events: ['account.error'] })).status, 200);
    saved = await row(ch.id);
    assert.deepEqual(saved.events, ['account.error']);
    assert.equal(saved.enabled, true);
  });

  test('明确提交的值照常生效，包括清空 events 和停用', async () => {
    const ch = await create({ name: '渠道', type: 'webhook', config: { url: 'https://example.com/hook' }, events: ['message.received'], enabled: true });
    assert.equal((await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { events: [], enabled: false })).status, 200);
    const saved = await row(ch.id);
    assert.deepEqual(saved.events, []);
    assert.equal(saved.enabled, false);
  });

  test('网页的完整提交（名称、类型、事件、启用状态和遮盖后的配置）照常工作', async () => {
    const ch = await disabledWebhook();
    const res = await admin(`/api/admin/channels/${ch.id}`, 'PATCH', {
      name: '网页改名',
      type: 'webhook',
      events: ['message.important'],
      enabled: true,
      config: ch.config,
    });
    assert.equal(res.status, 200);
    const saved = await row(ch.id);
    assert.equal(saved.name, '网页改名');
    assert.deepEqual(saved.events, ['message.important']);
    assert.equal(saved.enabled, true);
    assert.deepEqual(notify.readChannelConfig(saved), { url: 'https://example.com/hook', secret: 'top-secret-value' });
  });

  test('Web Push 客户端换了推送地址：只提交 config，订阅的事件不丢', async () => {
    const key = () => Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString('base64url');
    const sub = { p256dh: key(), auth: randomBytes(16).toString('base64url') };
    const ch = await create({
      name: '手机',
      type: 'webpush',
      config: { endpoint: 'https://push.example.com/up/old', ...sub },
      events: ['message.received', 'message.important'],
      enabled: true,
    });
    // 先在网页上停用，再由客户端更新地址：不能被重新启用
    assert.equal((await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { enabled: false })).status, 200);
    const res = await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { config: { endpoint: 'https://push.example.com/up/new', ...sub } });
    assert.equal(res.status, 200);
    const saved = await row(ch.id);
    assert.deepEqual(saved.events, ['message.received', 'message.important']);
    assert.equal(saved.enabled, false);
    assert.deepEqual(notify.readChannelConfig(saved), { endpoint: 'https://push.example.com/up/new', ...sub });
  });

  test('创建时没有提交 events 和 enabled：默认为空事件、启用', async () => {
    const ch = await create({ name: '默认值', type: 'webhook', config: { url: 'https://example.com/hook' } });
    assert.deepEqual(ch.events, []);
    assert.equal(ch.enabled, true);
  });
});
