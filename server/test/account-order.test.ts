import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;

async function login(username: string) {
  const browser = new Browser(env.base);
  const res = await browser.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  return browser;
}

before(async () => {
  env = await setup();
  web = await login('alice');
});
after(async () => { await env?.close(); });

const order = '/api/admin/accounts/order';
const headers = { 'content-type': 'application/json', 'x-damail': '1' };
const save = (ids: number[]) => web.request(order, { method: 'PUT', headers, body: JSON.stringify({ ids }) });

async function ids(browser: Browser, path = '/api/v1/accounts', init?: RequestInit) {
  const res = await browser.request(path, init);
  assert.equal(res.status, 200);
  return (await res.json() as { id: number }[]).map((a) => a.id);
}

test('只有带防跨站请求头的网页登录会话能修改顺序', async () => {
  const anon = new Browser(env.base);
  assert.equal((await anon.request(order, { method: 'PUT', headers })).status, 401);
  assert.equal((await anon.request(order, { method: 'PUT', headers: { ...headers, authorization: `Bearer ${env.apiKey.value}` } })).status, 401);
  assert.equal((await web.request(order, { method: 'PUT' })).status, 403);
});

test('排序跨会话保存，管理和侧栏一致，其他用户和 API Key 仍按添加顺序返回', async () => {
  const { work, home } = env.accounts;
  const original = [work.id, home.id];
  const custom = [home.id, work.id];
  assert.deepEqual(await ids(web), original);
  assert.equal((await save(custom)).status, 200);
  assert.deepEqual(await ids(web, '/api/admin/accounts'), custom);
  assert.deepEqual(await ids(await login('alice')), custom);
  assert.deepEqual(await ids(await login('bob')), original);
  assert.deepEqual(await ids(web, '/api/v1/accounts', { headers: { authorization: `Bearer ${env.apiKey.value}` } }), original);
  assert.equal((await save(original)).status, 200);
  assert.deepEqual(await ids(web), original);
});

test('拒绝重复、无效及过期列表，不覆盖已有顺序', async () => {
  const { work, home } = env.accounts;
  const custom = [home.id, work.id];
  assert.equal((await save(custom)).status, 200);
  assert.equal((await save([work.id, work.id])).status, 400);
  assert.equal((await save([work.id, -1])).status, 400);
  assert.equal((await save([work.id])).status, 409);
  assert.equal((await save([work.id, 99999])).status, 409);
  assert.deepEqual(await ids(web), custom);
});

test('新增邮箱排到末尾，删除后保留其他邮箱的相对顺序', async () => {
  const { work, home } = env.accounts;
  const custom = [home.id, work.id];
  assert.equal((await save(custom)).status, 200);
  const created = await web.request('/api/admin/accounts', {
    method: 'POST', headers,
    body: JSON.stringify({
      name: 'New', email: 'new@local.test', imapHost: 'localhost', imapPort: 993, imapSecure: true,
      username: 'new', secret: 'test', enabled: false,
    }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: number };
  assert.deepEqual(await ids(web), [...custom, id]);
  assert.equal((await save(custom)).status, 409);
  assert.equal((await save([home.id, id, work.id])).status, 200);
  assert.equal((await web.request(`/api/admin/accounts/${id}`, { method: 'DELETE', headers })).status, 200);
  assert.deepEqual(await ids(web), custom);
});
