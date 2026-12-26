import { DrizzleQueryError } from 'drizzle-orm';
import pg from 'pg';
import { L } from '../i18n/context.js';

/**
 * 判断入库失败是不是「这封邮件本身的数据有问题」：重试也一定失败，只能跳过。
 * PostgreSQL 错误码 22xxx（数据异常，如非法字符、编码错误）、54xxx（超出限制，如索引行过大、tsvector 太长）。
 * 连接断开、磁盘写满、锁超时等基础设施错误不算，应该中断本次同步、不推进游标，下次重试。
 * drizzle 把驱动的错误包在 cause 里，沿着 cause 链找错误码。
 */
export function isMessageDataError(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === 'object' && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^(22|54)[0-9A-Z]{3}$/.test(code)) return true;
  }
  return false;
}

/**
 * 数据库错误的安全描述，不是数据库错误返回 null。
 * drizzle 的 message 含整条 SQL 和全部参数（整封邮件），PostgreSQL 的 message / detail / where 也会带字段值，
 * 所以只保留错误码和约束名（没有约束时用列名）。
 */
export function describeDbError(err: unknown): string | null {
  if (!(err instanceof DrizzleQueryError || err instanceof pg.DatabaseError)) return null;
  const e = ((err instanceof DrizzleQueryError ? err.cause : err) ?? {}) as { code?: unknown; constraint?: unknown; column?: unknown };
  const info = [e.code, e.constraint ?? e.column].filter((v) => typeof v === 'string' && v).join(' ');
  return info ? L(`数据库操作失败（${info}）`, `Database operation failed (${info})`) : L('数据库操作失败', 'Database operation failed');
}

/** 错误文字，用于返回给用户、存库或写日志：数据库错误只给安全描述，其他错误用原来的 message */
export function errorMessage(err: unknown): string {
  return describeDbError(err) ?? ((err as Error | undefined)?.message || String(err));
}

/** 需要把整个错误对象写进日志时用：数据库错误换成安全描述加调用栈，其他错误原样返回 */
export function loggableError(err: unknown): unknown {
  const text = describeDbError(err);
  if (!text) return err;
  // stack 开头是完整的 message，按原文定位后截掉；不能按「at」查找，参数里可能有一样的文字
  const { stack = '', message } = err as Error;
  const at = stack.indexOf(message);
  return at < 0 ? text : text + stack.slice(at + message.length);
}
