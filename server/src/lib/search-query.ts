import { L } from '../i18n/context.js';
import { ActionError } from './action-error.js';

/** 搜索语句的最大长度（字符） */
export const MAX_QUERY_LENGTH = 2000;
/** 去重后的最大条件数：关键词、排除词和各种前缀都算。每个条件都要逐封匹配，耗时随条件数线性增长 */
export const MAX_QUERY_CONDITIONS = 30;

export const queryTooLong = () => L(`搜索语句过长，最多 ${MAX_QUERY_LENGTH} 个字符`, `The search query is too long (max ${MAX_QUERY_LENGTH} characters)`);

/**
 * 解析类 Gmail 搜索语法：
 *   from:alice to:bob subject:发票 account:qq folder:inbox
 *   is:unread is:read is:starred is:answered has:attachment
 *   after:2026-01-01 before:2026-02-01 "精确短语" -排除词 其他关键词
 *   after:today after:yesterday after:7d after:2w after:3m after:1y（相对日期，按服务器时区算）
 *   category:finance priority:high is:needs-reply has:code（依赖 AI 分析结果）
 *   label:券商交易通知 label:"带空格的名字"（标签名，不区分大小写）
 *   is:risky is:dangerous is:suspicious（钓鱼与安全检测的结果；-is:risky 是没有风险的）
 *   每种条件前面加 - 都表示排除：-from:alice -folder:archive -category:marketing；-after:X 是 X 以前，-before:X 是 X 及以后
 */
export type ParsedQuery = {
  terms: string[];
  excludes: string[];
  from: string[];
  to: string[];
  subject: string[];
  account: string[];
  folder: string[];
  category: string[];
  priority: string[];
  label: string[];
  /** 前面加了 - 的条件，和上面的分开放：folder、category 非空有「指定了文件夹 / 只看某分类」的含义，排除不能算进去 */
  notFrom: string[];
  notTo: string[];
  notSubject: string[];
  notAccount: string[];
  notFolder: string[];
  notCategory: string[];
  notPriority: string[];
  notLabel: string[];
  needsReply?: boolean;
  hasCode?: boolean;
  /** 安全检测：risky 是可疑或危险；negate 表示排除 */
  risk?: { level: 'risky' | 'dangerous' | 'suspicious'; negate: boolean };
  isUnread?: boolean;
  isStarred?: boolean;
  isAnswered?: boolean;
  hasAttachment?: boolean;
  after?: Date;
  before?: Date;
  /** -after:X / -before:X；和 after、before 同时出现时都要满足，所以不能互相覆盖 */
  notAfter?: Date;
  notBefore?: Date;
};

const NEGATED = {
  from: 'notFrom',
  to: 'notTo',
  subject: 'notSubject',
  account: 'notAccount',
  folder: 'notFolder',
  category: 'notCategory',
  priority: 'notPriority',
  label: 'notLabel',
  after: 'notAfter',
  before: 'notBefore',
} as const;

const TOKEN = /(-?)(?:(\w+):)?(?:"([^"]*)"|(\S+))/g;

/**
 * 相对日期，都从某天零点算：today 今天，yesterday 昨天；
 * Nd / Nw 是含今天在内的最近 N 天 / N 周（after:7d 从 6 天前开始），Nm / Ny 是 N 个月 / N 年前的同一天。
 * before:today 是今天以前。
 */
function relativeDate(value: string, now: Date): Date | undefined {
  const v = value.toLowerCase();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (v === 'today') return d;
  if (v === 'yesterday') {
    d.setDate(d.getDate() - 1);
    return d;
  }
  const m = /^(\d{1,4})([dwmy])$/.exec(v);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (m[2] === 'd') d.setDate(d.getDate() - Math.max(n - 1, 0));
  else if (m[2] === 'w') d.setDate(d.getDate() - Math.max(n * 7 - 1, 0));
  else if (m[2] === 'm') d.setMonth(d.getMonth() - n);
  else d.setFullYear(d.getFullYear() - n);
  return d;
}

function parseDate(value: string, now: Date): Date | undefined {
  const rel = relativeDate(value, now);
  if (rel) return rel;
  const d = new Date(/^\d{4}-\d{1,2}-\d{1,2}$/.test(value) ? `${value}T00:00:00` : value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * 超过长度或条件数上限时抛出 400，不截断。重复的条件只算一次、只留一个（匹配都不区分大小写）。
 * now 只给测试用，用来固定「今天」。
 */
export function parseSearchQuery(input: string | undefined | null, now = new Date()): ParsedQuery {
  const q: ParsedQuery = {
    terms: [],
    excludes: [],
    from: [],
    to: [],
    subject: [],
    account: [],
    folder: [],
    category: [],
    priority: [],
    label: [],
    notFrom: [],
    notTo: [],
    notSubject: [],
    notAccount: [],
    notFolder: [],
    notCategory: [],
    notPriority: [],
    notLabel: [],
  };
  if (!input) return q;
  if (input.length > MAX_QUERY_LENGTH) throw new ActionError(queryTooLong());
  const seen = new Set<string>();
  /** 登记一个条件，已经有同样的就返回 false */
  const add = (kind: string, value: string) => {
    const id = `${kind}:${value.toLowerCase()}`;
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > MAX_QUERY_CONDITIONS)
      throw new ActionError(
        L(
          `搜索条件过多，最多 ${MAX_QUERY_CONDITIONS} 个。要搜索一整句话，请加上引号`,
          `Too many search conditions (max ${MAX_QUERY_CONDITIONS}). To search for a whole sentence, put it in quotes`,
        ),
      );
    return true;
  };
  for (const m of input.matchAll(TOKEN)) {
    const negate = m[1] === '-';
    const key = m[2]?.toLowerCase();
    const value = (m[3] ?? m[4] ?? '').trim();
    if (!value) continue;
    switch (key) {
      case 'from':
      case 'to':
      case 'subject':
      case 'account':
      case 'folder':
      case 'label':
        if (add(negate ? `-${key}` : key, value)) q[negate ? NEGATED[key] : key].push(value);
        break;
      case 'category':
      case 'priority':
        if (add(negate ? `-${key}` : key, value)) q[negate ? NEGATED[key] : key].push(value.toLowerCase());
        break;
      case 'is': {
        const v = value.toLowerCase();
        // 同类条件以最后一个为准，重复的也要处理
        add(negate ? '-is' : 'is', v);
        if (v === 'unread') q.isUnread = !negate;
        else if (v === 'read') q.isUnread = negate;
        else if (v === 'starred' || v === 'flagged') q.isStarred = !negate;
        else if (v === 'answered' || v === 'replied') q.isAnswered = !negate;
        else if (v === 'needs-reply' || v === 'needsreply') q.needsReply = !negate;
        else if (v === 'risky' || v === 'dangerous' || v === 'suspicious') q.risk = { level: v, negate };
        break;
      }
      case 'has':
        add(negate ? '-has' : 'has', value);
        if (/^attachments?$/i.test(value)) q.hasAttachment = !negate;
        else if (/^codes?$/i.test(value)) q.hasCode = !negate;
        break;
      case 'after':
      case 'since':
      case 'before': {
        const name = key === 'before' ? 'before' : 'after';
        const field = negate ? NEGATED[name] : name;
        add(negate ? `-${name}` : name, value);
        q[field] = parseDate(value, now) ?? q[field];
        break;
      }
      default: {
        // 未知前缀按普通关键词处理（例如时间 10:30）
        const term = key ? `${m[2]}:${value}` : value;
        if (add(negate ? '-' : '', term)) (negate ? q.excludes : q.terms).push(term);
      }
    }
  }
  return q;
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}
