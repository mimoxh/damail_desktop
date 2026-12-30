import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DrizzleQueryError } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { config } from '../config.js';
import { noteStatement } from '../lib/data-cache.js';
import { errorMessage } from '../lib/db-errors.js';
import * as schema from './schema.js';

// 不设 connectionTimeoutMillis：它连排队等空闲连接的时间也算，导入、搜索繁忙时正常的排队会变成报错
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  // 这里的查询都是毫秒级的，即时编译（JIT）花的时间常常比查询本身还长。
  // 连上后再设置，不放进启动参数：PgBouncer 等连接池会拒绝不认识的启动参数
  onConnect: async (client) => {
    // 事务占用连接期间，连接池不监听它的 error；断线的错误由正在执行或下一条语句抛出，这里只避免进程退出
    client.on('error', () => {});
    trackWrites(client);
    await client.query('SET jit = off');
  },
});
// 数据库重启或断开空闲连接时会触发，没有监听整个进程就会退出；坏掉的连接已被移出连接池，下次查询会重新连接。
// 只记错误文字：错误对象上挂着整个连接，里面有数据库地址和用户名
pool.on('error', (err) => console.warn('[db] 空闲连接断开：', errorMessage(err)));

/** 每条语句执行完后告诉读缓存，写到相关的表时缓存作废 */
function trackWrites(client: pg.ClientBase) {
  // 调用时才从原型上取，测试和链路追踪工具之后替换原型方法仍然有效
  const prototype = Object.getPrototypeOf(client) as { query: (...args: unknown[]) => unknown };
  const query = (...args: unknown[]) => prototype.query.apply(client, args);
  client.query = ((...args: unknown[]) => {
    const first = args[0] as string | { text?: string } | undefined;
    const text = typeof first === 'string' ? first : (first?.text ?? '');
    const done = () => noteStatement(client, text);
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      args[args.length - 1] = (...result: unknown[]) => {
        done();
        (callback as (...r: unknown[]) => void)(...result);
      };
      return query(...args);
    }
    const out = query(...args);
    if (out instanceof Promise) return out.finally(done);
    done();
    return out;
  }) as pg.ClientBase['query'];
}

const options = { schema, casing: 'snake_case' } as const;
export const db = drizzle(pool, options);

/** 每个连接对应的 drizzle 实例，创建时要解析整个 schema，不必每个事务都来一遍 */
const bound = new WeakMap<pg.PoolClient, Pick<typeof db, 'transaction'>>();

/**
 * drizzle 自带的 transaction 在 BEGIN 失败时不归还连接，断线几次连接池就空了，之后所有查询一直等下去。
 * 改为在这里借还连接，事务本身（配置、保存点、提交回滚）仍由 drizzle 执行。
 */
db.transaction = async (run, config) => {
  // 和语句执行失败用同一种错误：原始错误里有数据库地址，也不好和邮件服务器的连接错误区分
  const client = await pool.connect().catch((err: Error) => {
    throw new DrizzleQueryError('begin', [], err);
  });
  let begun = false;
  let reusable = false;
  try {
    let conn = bound.get(client);
    if (!conn) bound.set(client, (conn = drizzle(client, options)));
    const result = await conn.transaction((tx) => {
      begun = true;
      return run(tx);
    }, config);
    reusable = true;
    return result;
  } catch (err) {
    // 正常回滚后连接还能用；BEGIN、COMMIT 或 ROLLBACK 没执行成的连接可能已断开或还留在事务里，不能再借给别人
    reusable = begun && client.getTransactionStatus() === 'I';
    throw err;
  } finally {
    client.release(!reusable);
  }
};

/** 查询失败是不是因为连不上数据库（断线、重启、连接数用完）：恢复后重试就能成功 */
export function isConnectionLost(err: unknown): boolean {
  const cause = err instanceof DrizzleQueryError ? err.cause : err;
  if (cause instanceof pg.DatabaseError) return /^(08|53|57P)/.test(cause.code ?? '');
  // 不是数据库返回的错误，就是驱动没能把语句送到或没等到回应
  return err instanceof DrizzleQueryError;
}

export async function runMigrations() {
  // 开发时位于 src/db/../../drizzle，打包后位于 dist/drizzle
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, 'drizzle'), path.join(here, '../../drizzle')];
  const migrationsFolder = candidates.find((p) => existsSync(p));
  if (!migrationsFolder) throw new Error('找不到 drizzle 迁移目录');
  await migrate(db, { migrationsFolder });
}
