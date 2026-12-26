import { onDataWrite } from './data-cache.js';

export type ContactEntry = {
  address: string;
  /** 这个地址用过的名字，常用的在前 */
  names: string[];
  alias: string | null;
  n: number;
};

/**
 * 按往来次数排好序的联系人；地址、名字、备注名里包含关键词（不分大小写）就算匹配。
 * 按排名顺序扫一遍，够数就停。每人的几个字段拼成一个小写字符串，比各存一个省内存、扫得也快：
 * 5 万个联系人约 17 MB，最慢（没有匹配）2 毫秒左右
 */
export class ContactIndex {
  private readonly keys: string[];

  constructor(private readonly entries: ContactEntry[]) {
    // 数据库的文本里不会有 NUL，用它隔开，关键词不会跨字段匹配
    this.keys = entries.map((e) => [e.address, ...e.names, ...(e.alias ? [e.alias] : [])].join('\0').toLowerCase());
  }

  get size() {
    return this.entries.length;
  }

  search(q: string, limit: number) {
    const needle = q.toLowerCase();
    const ids: number[] = [];
    for (let id = 0; id < this.keys.length && ids.length < limit; id++) if (this.keys[id]!.includes(needle)) ids.push(id);
    return ids.map((id) => {
      const { address, names, alias } = this.entries[id]!;
      // 关键词匹配到某个旧名字时显示那个名字，否则显示最常用的
      const name = names.find((x) => x.toLowerCase().includes(needle)) ?? names[0];
      // alias 是用户的备注名，只用于显示；收件人地址仍用 name（对方看到的名字）
      return { name, address, ...(alias ? { alias } : {}) };
    });
  }
}

type Cached = { index: Promise<ContactIndex>; builtAt: number; stale: boolean; size: number };
/** 最久没用的排在前面 */
const cache = new Map<string, Cached>();
const REFRESH_MIN_MS = 30_000;
const MAX_AGE_MS = 600_000;
/**
 * 网页登录共用一份，限定了邮箱的 API Key 按范围各存一份。按联系人总数限制（约 35 MB），
 * 超出时先丢最久没用的，至少留最近用的那一份
 */
const MAX_CONTACTS = 100_000;
const MAX_SCOPES = 20;

function store(key: string, entry: Cached) {
  cache.delete(key);
  cache.set(key, entry);
  let total = 0;
  for (const e of cache.values()) total += e.size;
  for (const [oldest, e] of cache) {
    if (cache.size === 1 || (total <= MAX_CONTACTS && cache.size <= MAX_SCOPES)) break;
    cache.delete(oldest);
    total -= e.size;
  }
}

// 删邮件、删邮箱、改备注名：下次联想必须看到结果。新来信、改已发送：先用旧的，后台重建
const DROP = /\b(?:delete\s+from|truncate(?:\s+table)?|insert\s+into|update)\s+"?contact_aliases\b|\b(?:delete\s+from|truncate(?:\s+table)?)\s+"?(?:messages|accounts|folders)\b/i;
const REFRESH = /\binsert\s+into\s+"?messages\b/i;
onDataWrite((statement) => {
  if (DROP.test(statement)) cache.clear();
  else if (REFRESH.test(statement)) for (const entry of cache.values()) entry.stale = true;
});

/**
 * 每次按键都汇总全部邮件太慢，联系人索引缓存在内存里。
 * 新邮件带来的变化晚几十秒出现在联想里没有影响，所以先返回旧索引、后台重建，输入时不用等
 */
export function contactIndex(key: string, load: () => Promise<ContactEntry[]>): Promise<ContactIndex> {
  const hit = cache.get(key);
  if (hit) store(key, hit);
  const age = hit ? Date.now() - hit.builtAt : Infinity;
  if (hit && !(age > MAX_AGE_MS || (hit.stale && age > REFRESH_MIN_MS))) return hit.index;
  const next: Cached = { index: load().then((rows) => new ContactIndex(rows)), builtAt: Date.now(), stale: false, size: 0 };
  // 加载完才知道有多少联系人，这时再按总数清理；加载期间被清掉或换掉的不放回去
  const loaded = (current: Cached) =>
    next.index.then((index) => {
      next.size = index.size;
      if (cache.get(key) === current) store(key, next);
    });
  if (hit) {
    // 重建期间继续用旧的
    hit.builtAt = Date.now();
    hit.stale = false;
    loaded(hit).catch(() => (hit.stale = true));
    return hit.index;
  }
  store(key, next);
  loaded(next).catch(() => cache.get(key) === next && cache.delete(key));
  return next.index;
}
