/**
 * MCP 授权页和网页登录共用密码尝试限流：按账号的上限换入口、换 IP、并发都绕不过，失败写审计且不含密码。
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Browser, csrfOf, PASSWORD, setup, startAuthorize, type Env } from './helpers.js';

let env: Env;
let limits: typeof import('../src/lib/login-limit.js');
before(async () => {
  env = await setup();
  limits = await import('../src/lib/login-limit.js');
});
after(async () => {
  await env?.close();
});
beforeEach(() => limits.attemptSucceeded([`user:${env.users.alice.id}`, `user:${env.users.bob.id}`]));

/** 打开授权页，返回可以反复提交登录表单的函数 */
async function oauthLogin() {
  const b = new Browser(env.base);
  const { location } = await startAuthorize(env, b);
  assert.ok(location);
  const csrf = csrfOf(await (await b.request(location)).text());
  const cookies = new Map(b.cookies);
  return (username: string, password: string, ip: string) => {
    // 每次都用同一份 Cookie：并发提交时页面会轮换 CSRF Cookie
    const one = new Browser(env.base);
    one.cookies = new Map(cookies);
    return one.post(`${location}/login`, [['csrf', csrf], ['username', username], ['password', password]], { 'x-real-ip': ip });
  };
}

const webLogin = (username: string, password: string, ip: string) =>
  fetch(`${env.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': ip },
    body: JSON.stringify({ username, password }),
  });

async function auditRows(action: string) {
  for (let i = 0; i < 50; i++) {
    const rows = (await env.db.select().from(env.schema.auditLogs)).filter((r) => r.action === action && r.source === 'oauth');
    if (rows.length) return rows;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`没有等到审计记录：${action}`);
}

describe('MCP 授权页登录限流', () => {
  test('换 IP 并发猜密码，按账号最多校验 30 次；普通登录随之受限', async () => {
    const login = await oauthLogin();
    const res = await Promise.all(Array.from({ length: 40 }, (_, i) => login('alice', 'wrong-password', `198.51.100.${i}`)));
    const count = (s: number) => res.filter((r) => r.status === s).length;
    assert.deepEqual([count(401), count(429)], [30, 10]);
    assert.match(await res.find((r) => r.status === 429)!.text(), /尝试次数过多/);
    assert.equal((await webLogin('alice', PASSWORD, '203.0.113.1')).status, 429, '两个入口共用计数');
    assert.equal((await login('bob', PASSWORD, '203.0.113.2')).status, 303, '不影响别的账号');

    const [failed] = await auditRows('auth.login_failed');
    assert.deepEqual([failed!.actor, failed!.status, failed!.detail], ['anonymous', 401, { username: 'alice' }]);
    const [blocked] = await auditRows('auth.login_blocked');
    assert.deepEqual([blocked!.status, blocked!.detail], [429, { username: 'alice' }]);
    assert.doesNotMatch(JSON.stringify(await env.db.select().from(env.schema.auditLogs)), /wrong-password|correct horse/);
  });

  test('普通登录的失败也算进授权页的上限', async () => {
    const login = await oauthLogin();
    for (let i = 0; i < 30; i++) assert.equal((await webLogin('alice', 'wrong-password', `192.0.2.${i}`)).status, 401);
    assert.equal((await login('alice', PASSWORD, '203.0.113.3')).status, 429);
  });

  test('同一 IP 并发换用户名，最多试 10 次', async () => {
    const login = await oauthLogin();
    const res = await Promise.all(Array.from({ length: 15 }, (_, i) => login(`nobody-${i}`, 'wrong-password', '203.0.113.50')));
    assert.equal(res.filter((r) => r.status === 401).length, 10);
  });

  test('登录成功清空计数，并记录登录', async () => {
    const login = await oauthLogin();
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 9; i++) assert.equal((await login('alice', 'wrong-password', '203.0.113.60')).status, 401);
      assert.equal((await login('alice', PASSWORD, '203.0.113.60')).status, 303, `第 ${round + 1} 轮`);
    }
    assert.ok((await auditRows('auth.login')).some((r) => r.actor === `user:${env.users.alice.id}`));
  });
});
