import type { Context } from 'hono';
import { requestIp } from './audit.js';

/**
 * 密码尝试限流（单实例，内存计数），网页登录、修改账号和 MCP 授权页的登录共用同一份计数：
 * - 按 IP 每 10 分钟 10 次失败；IP 取 X-Real-IP / X-Forwarded-For 最后一跳，客户端自己填的前几跳不算
 * - 按账号每 10 分钟 30 次失败，换 IP 也绕不过。只给真实存在的账号计数（user:<id>），
 *   条目数不超过账号数，计数表再满也不会被挤掉；不存在的用户名单独计数（name:<用户名>）
 * - 检查和计数在同一个同步调用里完成，紧挨着密码校验，并发猜密码也会被计入
 */
const WINDOW_MS = 10 * 60_000;
const LIMITS = { ip: 10, account: 30 };
const MAX_KEYS = 10_000;
const failures = new Map<string, { count: number; until: number }>();

export function attemptKeys(c: Context, account: { userId: number } | { username: string | undefined }) {
  const keys = [`ip:${requestIp(c)}`];
  if ('userId' in account) keys.push(`user:${account.userId}`);
  else if (account.username) keys.push(`name:${account.username.toLowerCase()}`);
  return keys;
}
const limitOf = (key: string) => (key.startsWith('ip:') ? LIMITS.ip : LIMITS.account);

/**
 * 开始一次密码校验：没超限就先把计数加上并返回 true，超限返回 false。
 * 整个函数是同步的，检查和计数之间不会插进别的请求；调用方在这之后立刻校验密码。
 */
export function tryBeginAttempt(keys: string[]) {
  const now = Date.now();
  const blocked = keys.some((k) => {
    const f = failures.get(k);
    return Boolean(f && f.until > now && f.count >= limitOf(k));
  });
  if (blocked) return false;
  if (failures.size >= MAX_KEYS) {
    for (const [k, v] of failures) if (v.until <= now) failures.delete(k);
    // 清完还是太多（大量不同 IP / 用户名在试）：丢掉最早的 IP / 用户名条目，真实账号的计数不动
    for (const k of failures.keys()) {
      if (failures.size < MAX_KEYS) break;
      if (!k.startsWith('user:')) failures.delete(k);
    }
  }
  for (const k of keys) {
    const f = failures.get(k);
    if (f && f.until > now) f.count += 1;
    else failures.set(k, { count: 1, until: now + WINDOW_MS });
  }
  return true;
}

/** 密码正确：清掉这次用到的计数 */
export function attemptSucceeded(keys: string[]) {
  for (const k of keys) failures.delete(k);
}
