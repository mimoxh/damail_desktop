/** 数据库重启、断开连接时进程不能退出，恢复后同步要能自己接着跑 */
import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { setup, TEST_DB, type Env } from './helpers.js';

let env: Env;
let pool: pg.Pool;
before(async () => {
  env = await setup({ SYNC_ENABLED: 'true' });
  pool = (await import('../src/db/index.js')).pool;
});
after(() => env?.close());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(ok: () => boolean | Promise<boolean>, what: string) {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(20)) if (await ok()) return;
  assert.fail(`等不到：${what}`);
}
async function terminate(pids: number[]) {
  const admin = new pg.Client({ connectionString: TEST_DB });
  await admin.connect();
  for (const pid of pids) await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  await admin.end();
}
const account = async (id: number) => (await env.db.query.accounts.findFirst({ where: eq(env.schema.accounts.id, id) }))!;
/** fails 返回 true 的查询按数据库断开处理 */
function outage(t: TestContext, fails: (n: number) => boolean) {
  const real = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  let n = 0;
  return t.mock.method(pool, 'query', ((...args: unknown[]) => (fails(++n) ? Promise.reject(new Error('database is down')) : real(...args))) as typeof pool.query);
}

test('空闲连接被断开：进程不退出，日志不含连接信息，下次查询重新连接', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { rows } = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  await terminate([rows[0]!.pid]);
  await waitFor(() => warn.mock.callCount() > 0, '断开日志');
  assert.ok(warn.mock.calls.every((c) => c.arguments.every((a) => typeof a === 'string')), '不能记录挂着连接的错误对象');
  assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);
});

test('事务执行到一半连接被断开：只有这个事务失败', async () => {
  await assert.rejects(
    env.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      await terminate([rows[0]!.pid]);
      // 两条语句之间断开，这时没有正在执行的查询能接住错误
      await sleep(100);
      await tx.execute(sql`SELECT 1`);
    }),
  );
  assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);
});

test('启动同步时数据库断开：引擎和 Graph worker 都会重试到成功', async (t) => {
  const { syncEngine } = await import('../src/sync/engine.js');
  const { accounts } = env.schema;
  const id = env.accounts.home.id;
  await env.db.update(accounts).set({ protocol: 'graph', enabled: false, status: 'idle' }).where(eq(accounts.id, id));
  t.mock.method(console, 'warn', () => {});
  // 第 1 次是引擎查账户类型，第 3 次是 worker 自己读账户
  const mock = outage(t, (n) => n === 1 || n === 3);
  syncEngine.startAccount(id);
  t.after(() => syncEngine.stopAccount(id));
  await waitFor(() => mock.mock.callCount() >= 5, '重试');
  mock.mock.restore();
  await waitFor(async () => (await account(id)).status === 'disabled', 'worker 启动后写入状态');
});

test('停止账户后不再重试启动', async (t) => {
  const { syncEngine } = await import('../src/sync/engine.js');
  t.mock.method(console, 'warn', () => {});
  const mock = outage(t, () => true);
  syncEngine.startAccount(env.accounts.home.id);
  await waitFor(() => mock.mock.callCount() === 1, '第一次查询');
  await syncEngine.stopAccount(env.accounts.home.id);
  await sleep(2_500);
  assert.equal(mock.mock.callCount(), 1);
});

test('IMAP worker 运行中数据库断开：不退出，恢复后继续重连', async (t) => {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const { accounts } = env.schema;
  const id = env.accounts.work.id;
  await env.db.update(accounts).set({ enabled: true, status: 'idle' }).where(eq(accounts.id, id));
  t.mock.method(console, 'warn', () => {});
  let down = true;
  outage(t, () => down);
  const worker = new AccountWorker(id);
  worker.start();
  t.after(() => worker.stop());
  await waitFor(() => worker['wakeBackoff'] !== null, '进入退避等待');
  down = false;
  worker.requestSync('all');
  // 测试账户连不上邮件服务器，能写入异常状态就说明循环还在跑
  await waitFor(async () => (await account(id)).status === 'error', '恢复后写入状态');
});

for (const kind of ['imap', 'graph'] as const)
  test(`${kind} 同步出错、状态也写不进数据库时：同步任务正常结束，之后还能再同步`, async (t) => {
    const { AccountWorker } = await import('../src/sync/account-worker.js');
    const { GraphWorker } = await import('../src/sync/graph-worker.js');
    const worker = kind === 'imap' ? new AccountWorker(env.accounts.work.id) : new GraphWorker(env.accounts.home.id);
    let closed = false;
    if (worker instanceof AccountWorker) Reflect.set(worker, 'client', { usable: true, close: () => (closed = true) });
    else worker['running'] = true;
    t.mock.method(console, 'warn', () => {});
    const mock = outage(t, () => true);
    worker.requestSync('inbox');
    await Reflect.get(worker, 'draining');
    assert.equal(Reflect.get(worker, 'draining'), null);
    if (kind === 'imap') assert.ok(closed, '要关掉连接，由 loop 重连');
    const before = mock.mock.callCount();
    worker.requestSync('inbox');
    await Reflect.get(worker, 'draining');
    assert.ok(mock.mock.callCount() > before);
  });

test('数据库断开时没发出去的异常通知不占用冷却时间', async (t) => {
  const { StatusReporter } = await import('../src/sync/status.js');
  t.mock.method(console, 'warn', () => {});
  const status = new StatusReporter(env.accounts.home.id);
  const mock = outage(t, () => true);
  assert.equal(await status.fail('x'), false);
  assert.equal(status.lastAlertAt, 0);
  mock.mock.restore();
  assert.equal(await status.fail('x'), true);
  assert.ok(status.lastAlertAt > 0);
});

/** 执行到以 start 开头的语句之前，真的把这个连接断开 */
function cutBefore(t: TestContext, start: string) {
  const real = pg.Client.prototype.query as (...args: unknown[]) => Promise<unknown>;
  return t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client & { processID: number }, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : ((args[0] as { text?: string })?.text ?? '');
    if (!text.startsWith(start)) return real.apply(this, args);
    return terminate([this.processID]).then(() => real.apply(this, args));
  } as typeof pg.Client.prototype.query);
}

for (const statement of ['begin', 'commit', 'rollback'])
  test(`执行 ${statement} 时断线：连接都还回去，超过连接池上限的次数之后仍能查询`, async (t) => {
    const cut = cutBefore(t, statement);
    for (let i = 0; i < 12; i++)
      await assert.rejects(
        env.db.transaction(async (tx) => {
          await tx.execute(sql`SELECT 1`);
          if (statement === 'rollback') throw new Error('业务错误');
        }),
      );
    cut.mock.restore();
    const ok = await Promise.race([pool.query('SELECT 1 AS ok').then((r) => r.rows[0].ok as number), sleep(3000).then(() => 0)]);
    assert.equal(ok, 1, '连接池被占满');
    assert.equal(pool.totalCount, pool.idleCount);
  });

test('连不上数据库时开始事务：错误里不含数据库地址，能认出是连接问题', async (t) => {
  const { isConnectionLost } = await import('../src/db/index.js');
  const { errorMessage } = await import('../src/lib/db-errors.js');
  t.mock.method(pool, 'connect', () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:5432'), { code: 'ECONNREFUSED' })));
  const err = await env.db.transaction(async () => {}).catch((e: unknown) => e);
  assert.doesNotMatch(errorMessage(err), /192\.0\.2\.1/);
  assert.equal(isConnectionLost(err), true);
  assert.equal(isConnectionLost(new Error('connect ECONNREFUSED')), false);
});

test('事务的配置、保存点、返回值照旧；普通错误回滚后连接继续用', async () => {
  const { labels } = env.schema;
  const pidOf = async (conn: Pick<typeof env.db, 'execute'>) => (await conn.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
  const mode = await env.db.transaction(async (tx) => (await tx.execute<{ m: string }>(sql`SELECT current_setting('transaction_read_only') AS m`)).rows[0]!.m, { accessMode: 'read only' });
  assert.equal(mode, 'on');
  const count = await env.db.$count(labels);
  let pid = 0;
  await assert.rejects(
    env.db.transaction(async (tx) => {
      pid = await pidOf(tx);
      await assert.rejects(tx.transaction((sp) => sp.execute(sql`SELECT 1/0`)));
      assert.equal((await tx.execute<{ ok: number }>(sql`SELECT 1 AS ok`)).rows[0]!.ok, 1, '保存点回滚后外层事务还能继续');
      await tx.execute(sql`DELETE FROM labels`);
      throw new Error('业务错误');
    }),
    /业务错误/,
  );
  assert.equal(await env.db.$count(labels), count);
  assert.equal(await env.db.transaction(pidOf), pid, '没有断开的连接不必重连');
});
