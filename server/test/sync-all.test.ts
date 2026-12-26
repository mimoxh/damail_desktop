/**
 * 立即同步：校验网页会话鉴权与 CSRF 头、SYNC_ENABLED=false 返回 409、
 * SYNC_ENABLED=true 仅触发已启用邮箱并写入审计日志，以及出错退避时手动同步能立即唤醒重连。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { asc, eq } from 'drizzle-orm';
import auditMessages from '../src/i18n/messages/audit.js';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let config: typeof import('../src/config.js').config;
let syncEngine: typeof import('../src/sync/engine.js').syncEngine;
let AccountWorker: typeof import('../src/sync/account-worker.js').AccountWorker;
let bus: typeof import('../src/lib/events.js').bus;

type AuditRow = {
  id: number;
  actor: string;
  action: string;
  target: string | null;
  source: string | null;
  status: number | null;
};

async function waitAudit(pred: (r: AuditRow) => boolean, label: string): Promise<AuditRow> {
  for (let i = 0; i < 50; i++) {
    const list = (await env.db.select().from(env.schema.auditLogs).orderBy(asc(env.schema.auditLogs.id))) as AuditRow[];
    const hit = list.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`没有等到审计记录：${label}`);
}

before(async () => {
  env = await setup();
  ({ config } = await import('../src/config.js'));
  ({ syncEngine } = await import('../src/sync/engine.js'));
  ({ AccountWorker } = await import('../src/sync/account-worker.js'));
  ({ bus } = await import('../src/lib/events.js'));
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

describe('POST /api/admin/accounts/sync', () => {
  test('需要网页登录态和 x-damail 头，不接受匿名或 API Key', async () => {
    const anon = await fetch(`${env.base}/api/admin/accounts/sync`, {
      method: 'POST',
      headers: { 'x-damail': '1' },
    });
    assert.equal(anon.status, 401);

    const apiKey = await fetch(`${env.base}/api/admin/accounts/sync`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.apiKey.value}`, 'x-damail': '1' },
    });
    assert.equal(apiKey.status, 401);

    const noCsrf = await web.request('/api/admin/accounts/sync', { method: 'POST' });
    assert.equal(noCsrf.status, 403);
  });

  test('SYNC_ENABLED=false 时全部同步和单邮箱同步返回 409', async () => {
    assert.equal(config.syncEnabled, false);

    const all = await web.request('/api/admin/accounts/sync', { method: 'POST', headers: { 'x-damail': '1' } });
    assert.equal(all.status, 409);
    const allBody = (await all.json()) as { error?: string };
    assert.match(allBody.error ?? '', /SYNC_ENABLED=false/);

    const single = await web.request(`/api/admin/accounts/${env.accounts.work.id}/sync`, {
      method: 'POST',
      headers: { 'x-damail': '1' },
    });
    assert.equal(single.status, 409);
    const singleBody = (await single.json()) as { error?: string };
    assert.match(singleBody.error ?? '', /SYNC_ENABLED=false/);

    assert.deepEqual(await syncEngine.syncAll(), { count: 0, disabled: true });
  });

  test('SYNC_ENABLED=true 时仅触发已启用邮箱，返回数量并写入审计日志', async () => {
    const called: number[] = [];
    const origEnabled = config.syncEnabled;
    const origSyncNow = syncEngine.syncNow.bind(syncEngine);
    config.syncEnabled = true;
    syncEngine.syncNow = (id: number) => {
      called.push(id);
    };
    try {
      // 初始种子数据两个邮箱都禁用
      const r0 = await web.request('/api/admin/accounts/sync', { method: 'POST', headers: { 'x-damail': '1' } });
      assert.equal(r0.status, 200);
      assert.deepEqual(await r0.json(), { ok: true, count: 0 });
      assert.deepEqual(called, []);

      // 仅启用其中一个邮箱
      await env.db.update(env.schema.accounts).set({ enabled: true }).where(eq(env.schema.accounts.id, env.accounts.work.id));
      const r1 = await web.request('/api/admin/accounts/sync', { method: 'POST', headers: { 'x-damail': '1' } });
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), { ok: true, count: 1 });
      assert.deepEqual(called, [env.accounts.work.id]);

      // 启用全部邮箱
      called.length = 0;
      await env.db.update(env.schema.accounts).set({ enabled: true }).where(eq(env.schema.accounts.id, env.accounts.home.id));
      const r2 = await web.request('/api/admin/accounts/sync', { method: 'POST', headers: { 'x-damail': '1' } });
      assert.equal(r2.status, 200);
      assert.deepEqual(await r2.json(), { ok: true, count: 2 });
      assert.deepEqual(
        [...called].sort((a, b) => a - b),
        [env.accounts.work.id, env.accounts.home.id].sort((a, b) => a - b),
      );
    } finally {
      config.syncEnabled = origEnabled;
      syncEngine.syncNow = origSyncNow;
    }

    const log = await waitAudit(
      (r) => r.action === 'POST /api/admin/accounts/sync' && r.actor === `user:${env.users.alice.id}` && r.status === 200,
      'POST /api/admin/accounts/sync',
    );
    assert.equal(log.source, 'web');
    assert.equal(log.target, '/api/admin/accounts/sync');
    assert.ok(auditMessages.zh.actions['POST /api/admin/accounts/sync']);
    assert.ok(auditMessages.en.actions['POST /api/admin/accounts/sync']);
  });
});

describe('AccountWorker 退避唤醒', () => {
  test('出错进入退避等待后，requestSync 会立即唤醒重连而非等到 5 秒退避结束', async () => {
    await env.db.update(env.schema.accounts).set({ enabled: true }).where(eq(env.schema.accounts.id, env.accounts.work.id));

    const statuses: string[] = [];
    let waiter: ((status: string) => void) | null = null;
    const unsubscribe = bus.subscribe((ev) => {
      if (ev.type !== 'account.status' || ev.accountId !== env.accounts.work.id) return;
      statuses.push(ev.status);
      waiter?.(ev.status);
    });
    const waitStatus = (target: string, timeoutMs = 2000) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = null;
          reject(new Error(`等待状态 ${target} 超时，已收到：${statuses.join(' -> ')}`));
        }, timeoutMs);
        waiter = (s) => {
          if (s !== target) return;
          clearTimeout(timer);
          waiter = null;
          resolve();
        };
      });

    const worker = new AccountWorker(env.accounts.work.id);
    try {
      const enteredError = waitStatus('error');
      worker.start();
      await enteredError;
      // 稍等让 loop 进入 5 秒退避 sleepBackoff
      await new Promise((r) => setTimeout(r, 30));

      const t0 = Date.now();
      const reconnecting = waitStatus('connecting', 1500);
      worker.requestSync('all');
      await reconnecting;
      assert.ok(Date.now() - t0 < 1500, '应立即唤醒重连，不应等待 5 秒退避');
    } finally {
      unsubscribe();
      await worker.stop();
    }
  });
});

describe('AccountWorker 连接断开', () => {
  test('同步成功过的连接被服务端断开时不报异常，刚连上就断开或其他错误照常报', async () => {
    const statuses: string[] = [];
    const unsubscribe = bus.subscribe((ev) => {
      if (ev.type === 'account.status' && ev.accountId === env.accounts.work.id) statuses.push(ev.status);
    });
    const worker = new AccountWorker(env.accounts.work.id) as any;
    let closed = 0;
    const connect = () => (worker.client = { usable: true, close: () => closed++ });
    const sync = async (err?: Error) => {
      statuses.length = 0;
      worker.syncAll = async () => {
        if (err) throw err;
      };
      worker.requestSync('all');
      await worker.draining;
      return [...statuses];
    };
    const dropped = Object.assign(new Error('Connection not available'), { code: 'NoConnection' });
    try {
      connect();
      assert.deepEqual(await sync(dropped), ['syncing', 'error']);

      connect();
      assert.deepEqual(await sync(), ['syncing', 'idle']);
      assert.deepEqual(await sync(dropped), ['syncing']);
      assert.equal(closed, 2, '断开的连接要关掉，交给 loop 重连');

      connect();
      await sync();
      assert.deepEqual(await sync(new Error('首次同步搜索失败')), ['syncing', 'error']);
    } finally {
      unsubscribe();
    }
  });
});
