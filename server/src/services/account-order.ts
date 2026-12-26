import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, settings } from '../db/schema.js';

const orderKey = (userId: number) => `account-order:${userId}`;

/** 只对网页登录用户应用偏好。未排序的邮箱排在最后，按添加顺序显示。 */
export function accountOrder(userId?: number) {
  if (userId === undefined) return [accounts.id];
  const position = sql`array_position(ARRAY(
    SELECT jsonb_array_elements_text(value->'ids')::int FROM settings WHERE key = ${orderKey(userId)}
  ), ${accounts.id}) NULLS LAST`;
  return [position, accounts.id];
}

export async function saveAccountOrder(userId: number, ids: number[]) {
  const current = await db.select({ id: accounts.id }).from(accounts);
  const requested = new Set(ids);
  if (current.length !== ids.length || current.some(({ id }) => !requested.has(id))) return false;

  const value = { ids };
  await db
    .insert(settings)
    .values({ key: orderKey(userId), value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  return true;
}
