/**
 * 进程内的读缓存，给扫全表的统计类查询用。
 *
 * 失效靠「数据版本号」：db/index.ts 在本进程执行的每条写语句后（事务则在提交后）调用 noteStatement，
 * 写到缓存依赖的表时版本号加一，之前缓存的结果全部作废。不依赖各处手动发事件，漏不掉。
 * 另有过期时间兜底：「今天收到」「到期提醒」这类随时间变化的数，以及进程外直接改库的情况。
 */
const WRITE =
  /\b(?:insert\s+into|update|delete\s+from|truncate(?:\s+table)?)\s+(?:only\s+)?"?(?:accounts|folders|messages|message_insights|message_security|message_labels|labels|drafts|follow_ups|settings|ignored_senders|contact_aliases|users|thread_aliases)\b/i;

let version = 0;
const dirty = new WeakSet<object>();

export const isDataWrite = (text: string) => WRITE.test(text);

const listeners: ((statement: string) => void)[] = [];
/** 订阅写语句，给需要按写入类型决定怎么失效的缓存用 */
export function onDataWrite(listener: (statement: string) => void) {
  listeners.push(listener);
}

/** 一条语句执行完（成功或失败）后调用；client 用来记住事务里写过东西 */
export function noteStatement(client: object, text: string) {
  if (isDataWrite(text)) {
    dirty.add(client);
    version++;
    for (const listener of listeners) listener(text);
  } else if (/^\s*(?:commit|rollback)\b/i.test(text) && dirty.delete(client)) {
    // 提交前别的连接读到的还是旧数据，提交后要再作废一次
    version++;
  }
}

type Entry = { version: number; expires: number; value: Promise<unknown> };
const entries = new Map<string, Entry>();
const MAX_ENTRIES = 200;

/** 同一版本内相同 key 只算一次，并发请求共用同一次计算。返回值是共享的，调用方不要修改 */
export function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit && hit.version === version && hit.expires > Date.now()) return hit.value as Promise<T>;
  const entry: Entry = { version, expires: Date.now() + ttlMs, value: load() };
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
  entry.value.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  return entry.value as Promise<T>;
}
