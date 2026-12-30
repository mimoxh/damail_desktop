import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { findAttachmentPart } from '../lib/mime-part.js';
import { accounts, drafts, folders, messageInsights, messages, threadAliases, type Message, type MessageInsight } from '../db/schema.js';
import { isCaseless, shortTermGrams } from '../lib/cjk-grams.js';
import { escapeLike, parseSearchQuery } from '../lib/search-query.js';
import { gramsReady } from './message-grams.js';
import { isIgnoredSql } from './contacts.js';
import { dueFollowUpCount, findWaiting, followUpsFor, type WaitingInfo } from './followups.js';
import { parseRaw, readRaw } from './ingest.js';
import { unsubscribeInfoFor } from './subscriptions.js';
import { translationsFor } from './translate.js';
import { labelsForMessages, labelsForThreads } from './labels.js';
import { guardInsight, riskCondSql, risksFor, securityFor, securityMode, type RiskFilter } from './security.js';
import { cached } from '../lib/data-cache.js';
import { contactIndex, type ContactEntry } from '../lib/contact-index.js';
import { L } from '../i18n/index.js';
import { completeMessage } from './message-source.js';
import { accountOrder } from './account-order.js';
import { runSearch } from './search-timeout.js';

/** 访问范围：API Key 可以限定只能看某些账户，null 表示全部 */
export type Scope = { accountIds: number[] | null };

export type View = 'inbox' | 'important' | 'sent' | 'junk' | 'starred' | 'unread' | 'all' | 'waiting' | 'risky' | 'archive';

export type ListOptions = {
  scope: Scope;
  view?: View;
  accountId?: number;
  folderId?: number;
  q?: string;
  cursor?: string;
  limit?: number;
};

const FOLDER_ALIASES: Record<string, string> = {
  inbox: '\\Inbox',
  sent: '\\Sent',
  junk: '\\Junk',
  spam: '\\Junk',
  trash: '\\Trash',
  drafts: '\\Drafts',
  archive: '\\Archive',
};

const like = (v: string) => `%${escapeLike(v)}%`;

/** 正文等全文里包含 t。不分大小写；没有大小写之分的词用 LIKE，省去把每封正文转成小写 */
const textHas = (t: string) => sql`${messages.searchText} ${isCaseless(t) ? sql`LIKE` : sql`ILIKE`} ${like(t)}`;

/** 一两个字的中日韩词走短词索引，返回查出邮件 ID 的子查询；用不上时返回 null */
function shortTermIds(t: string) {
  const short = gramsReady() ? shortTermGrams(t) : null;
  return short && { exact: short.exact, ids: sql`SELECT g.message_id FROM message_grams g WHERE g.grams @> ${sql.param(short.grams)}::int4[]` };
}

/** 邮件包含关键词 t，结果和 textHas 相同 */
function hasTerm(t: string): SQL {
  const short = shortTermIds(t);
  if (!short) return textHas(t);
  const hit = sql`${messages.id} IN (${short.ids})`;
  return short.exact ? hit : sql`(${hit} AND ${textHas(t)})`;
}

function isInbox() {
  return sql`(${folders.specialUse} = '\\Inbox' OR upper(${folders.path}) = 'INBOX')`;
}

/** 已归档：各邮箱的归档文件夹，加上 Gmail「所有邮件」里已归档的邮件 */
const isArchivedSql = () => sql`(${folders.specialUse} = '\\Archive' OR ${messages.archived})`;

const onlyVerification = (categories: string[]) => categories.length > 0 && categories.every((c) => c === 'verification');

async function buildFilters(opts: ListOptions): Promise<SQL[]> {
  const conds: SQL[] = [];
  const { scope } = opts;
  if (scope.accountIds) conds.push(scope.accountIds.length ? inArray(messages.accountId, scope.accountIds) : sql`false`);
  if (opts.accountId) conds.push(eq(messages.accountId, opts.accountId));
  if (opts.folderId) conds.push(eq(messages.folderId, opts.folderId));

  const q = parseSearchQuery(opts.q);
  const hasFolderFilter = Boolean(opts.folderId || q.folder.length);
  // 带搜索词时默认搜全部已同步文件夹
  const view = opts.view ?? (opts.q ? 'all' : 'inbox');
  if (!hasFolderFilter) {
    if (view === 'inbox' || view === 'important') conds.push(isInbox());
    else if (view === 'sent') conds.push(sql`${folders.specialUse} = '\\Sent'`);
    else if (view === 'archive') conds.push(isArchivedSql());
    else if (view === 'junk') conds.push(sql`${folders.specialUse} = '\\Junk'`);
    // 跨文件夹的视图和搜索不含垃圾箱、垃圾邮件，要看用 folder:trash / folder:junk；
    // 只看验证码分类时算上垃圾邮件，验证码常被误判进去
    else if (onlyVerification(q.category)) conds.push(sql`coalesce(${folders.specialUse}, '') <> '\\Trash'`);
    else conds.push(sql`coalesce(${folders.specialUse}, '') NOT IN ('\\Trash', '\\Junk')`);
  }
  if (view === 'starred') conds.push(eq(messages.flagged, true));
  if (view === 'unread') conds.push(eq(messages.seen, false));
  const needsRiskSql =
    view === 'risky' ||
    view === 'important' ||
    Boolean(q.risk) ||
    q.priority.length > 0 ||
    q.notPriority.length > 0 ||
    q.needsReply !== undefined ||
    q.hasCode !== undefined;
  const mode = needsRiskSql ? await securityMode() : null;
  const riskCond = (level: RiskFilter) => riskCondSql(mode!, level, sql`${messages.id}`, sql`${messageInsights.phishing}`);
  const isDangerousSql = () => sql`coalesce(${riskCond('dangerous')}, false)`;

  if (view === 'important') conds.push(and(eq(messageInsights.priority, 'high'), sql`NOT ${isDangerousSql()}`)!);
  // 风险邮件：和其他跨文件夹视图一样不含垃圾箱、垃圾邮件；等级按当前检测方式合并规则和 AI 的结果
  if (view === 'risky') conds.push(riskCond('risky'));
  if (q.risk) conds.push(q.risk.negate ? sql`NOT coalesce(${riskCond(q.risk.level)}, false)` : riskCond(q.risk.level));

  for (const t of q.terms) conds.push(hasTerm(t));
  for (const t of q.excludes) conds.push(sql`NOT ${textHas(t)}`);
  // 排除条件：没有发件人、没有 AI 分析的邮件比较结果是 NULL，要算「不符合」而留下来
  const matchAll = (cond: (v: string) => SQL, include: string[], exclude: string[]) => {
    for (const v of include) conds.push(cond(v));
    for (const v of exclude) conds.push(sql`NOT coalesce(${cond(v)}, false)`);
  };
  matchAll((v) => sql`(${messages.fromAddress} ILIKE ${like(v)} OR ${messages.fromName} ILIKE ${like(v)})`, q.from, q.notFrom);
  matchAll((v) => sql`(${messages.to}::text ILIKE ${like(v)} OR ${messages.cc}::text ILIKE ${like(v)})`, q.to, q.notTo);
  matchAll((v) => sql`(${messages.subject} ILIKE ${like(v)})`, q.subject, q.notSubject);
  matchAll(
    (v) =>
      sql`(${accounts.email} ILIKE ${like(v)} OR ${accounts.name} ILIKE ${like(v)} OR ${accounts.provider} = ${v.toLowerCase()} OR ${accounts.id}::text = ${v})`,
    q.account,
    q.notAccount,
  );
  const inFolder = (v: string) => {
    const special = FOLDER_ALIASES[v.toLowerCase()];
    if (special === '\\Inbox') return isInbox();
    if (special === '\\Archive') return isArchivedSql();
    if (special) return sql`(${folders.specialUse} = ${special})`;
    return sql`(${folders.path} ILIKE ${like(v)} OR ${folders.name} ILIKE ${like(v)})`;
  };
  matchAll(inFolder, q.folder, q.notFolder);
  if (q.isUnread !== undefined) conds.push(eq(messages.seen, !q.isUnread));
  if (q.isStarred !== undefined) conds.push(eq(messages.flagged, q.isStarred));
  if (q.isAnswered !== undefined) conds.push(eq(messages.answered, q.isAnswered));
  if (q.hasAttachment !== undefined) conds.push(eq(messages.hasAttachments, q.hasAttachment));
  if (q.category.length) conds.push(inArray(messageInsights.category, q.category));
  if (q.notCategory.length) conds.push(sql`NOT coalesce(${inArray(messageInsights.category, q.notCategory)}, false)`);
  if (q.priority.length || q.notPriority.length) {
    const effectivePriority = sql`(CASE WHEN ${messageInsights.priority} = 'high' AND ${isDangerousSql()} THEN 'normal' ELSE ${messageInsights.priority} END)`;
    const priorityIn = (list: string[]) => sql`${effectivePriority} IN (${sql.join(list.map((p) => sql`${p}`), sql`, `)})`;
    if (q.priority.length) conds.push(priorityIn(q.priority));
    if (q.notPriority.length) conds.push(sql`NOT coalesce(${priorityIn(q.notPriority)}, false)`);
  }
  // 标签按名字匹配（任意一种语言的名称，不区分大小写）；多个 label: 表示都要有
  const hasLabel = (name: string) =>
    sql`EXISTS (SELECT 1 FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.message_id = ${messages.id} AND NOT ml.removed AND EXISTS (SELECT 1 FROM jsonb_each(l.i18n) e WHERE lower(e.value->>'name') = lower(${name})))`;
  matchAll(hasLabel, q.label, q.notLabel);
  if (q.needsReply !== undefined)
    conds.push(
      sql`(coalesce(${messageInsights.needsReply}, false) AND ${messageInsights.replyDismissedAt} IS NULL AND NOT ${isDangerousSql()}) = ${q.needsReply}`,
    );
  if (q.hasCode !== undefined) {
    conds.push(sql`(coalesce(jsonb_array_length(${messageInsights.extracted}->'codes'), 0) > 0 AND NOT ${isDangerousSql()}) = ${q.hasCode}`);
  }
  if (q.after) conds.push(sql`${messages.date} >= ${q.after.toISOString()}`);
  if (q.before) conds.push(sql`${messages.date} < ${q.before.toISOString()}`);
  if (q.notAfter) conds.push(sql`${messages.date} < ${q.notAfter.toISOString()}`);
  if (q.notBefore) conds.push(sql`${messages.date} >= ${q.notBefore.toISOString()}`);
  return conds;
}

function encodeCursor(date: Date, id: number) {
  return Buffer.from(`${date.toISOString()}|${id}`).toString('base64url');
}

function decodeCursor(cursor?: string): { date: string; id: number } | null {
  if (!cursor) return null;
  const [date, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || !id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date) || date.startsWith('0000') || new Date(date).toJSON() !== date) return null;
  return { date, id: Number(id) };
}

function clampLimit(limit?: number, max = 100) {
  return Math.min(Math.max(Math.trunc(limit ?? 30) || 30, 1), max);
}

function whereSql(conds: SQL[]) {
  return conds.length ? sql`WHERE ${sql.join(conds, sql` AND `)}` : sql``;
}

export function addressLabel(name?: string | null, address?: string | null) {
  return name || address || L('(未知发件人)', '(unknown sender)');
}

/** 「全部标为已读」：和会话列表同样的筛选条件下所有未读邮件的 id（等回复视图不支持，按全部算） */
export async function unreadMessageIds(opts: Omit<ListOptions, 'cursor' | 'limit'>, max = 5000): Promise<number[]> {
  const conds = [...(await buildFilters({ ...opts, view: opts.view === 'waiting' ? 'all' : opts.view })), eq(messages.seen, false)];
  const result = await runSearch(Boolean(opts.q), (conn) => conn.execute<{ id: string }>(sql`
    SELECT ${messages.id} AS id
    FROM ${messages}
    JOIN ${folders} ON ${folders.id} = ${messages.folderId}
    JOIN ${accounts} ON ${accounts.id} = ${messages.accountId}
    LEFT JOIN ${messageInsights} ON ${messageInsights.messageId} = ${messages.id}
    ${whereSql(conds)}
    ORDER BY ${messages.date} DESC NULLS LAST
    LIMIT ${max}
  `));
  return result.rows.map((r) => Number(r.id));
}

/** 会话列表：按会话最新一封邮件排序 */
export type ThreadSummary = Awaited<ReturnType<typeof hydrateThreads>>[number] & { waiting?: WaitingInfo };

export async function listThreads(opts: ListOptions & { group?: 'thread' | 'message' }): Promise<{ items: ThreadSummary[]; nextCursor: string | null }> {
  if (opts.view === 'waiting' && !opts.q && !opts.folderId) {
    const rows = await findWaiting(opts.scope, opts.accountId);
    if (!rows.length) return { items: [], nextCursor: null };
    const items = await hydrateThreads(
      rows.map((r) => ({ thread_id: r.threadId, last_date: r.lastDate, latest_id: String(r.latestId) })),
      opts.scope,
    );
    const waiting = new Map(rows.map((r) => [r.threadId, r.waiting]));
    return { items: items.map((t) => ({ ...t, waiting: waiting.get(t.threadId) })), nextCursor: null };
  }
  if (opts.group === 'message') return listIndividualMessages(opts);
  const limit = clampLimit(opts.limit);
  const cursor = decodeCursor(opts.cursor);
  const conds = await buildFilters(opts);
  // 匹配少的关键词走全文索引，找出全部匹配再分组；匹配多的（常见词）和其他列表一样从新到旧分批取，
  // 不用给几万封匹配邮件全部分组。两种取法结果相同
  const byKeyword = parseSearchQuery(opts.q).terms.length > 0;
  const rows = await runSearch(Boolean(opts.q), async (conn) => {
    const ids = byKeyword ? await matchingIds(conn, conds, DENSE_MATCHES) : null;
    // 不到上限说明已经是全部匹配，直接用这些邮件分组，不必按原条件再查一遍
    return ids && ids.length < DENSE_MATCHES
      ? groupThreads(conn, opts, [sql`${messages.id} = ANY(${sql.param(ids)}::bigint[])`], { cursor, limit: limit + 1 })
      : recentThreads(conn, opts, conds, cursor, limit + 1);
  });

  const page = rows.slice(0, limit);
  if (!page.length) return { items: [], nextCursor: null };
  const items = await hydrateThreads(page, opts.scope);
  const last = page[page.length - 1]!;
  return { items, nextCursor: rows.length > limit ? encodeCursor(new Date(last.last_date), Number(last.latest_id)) : null };
}

type Conn = Parameters<Parameters<typeof runSearch>[1]>[0];
type Cursor = { date: string; id: number };
type ThreadRow = { thread_id: string; last_date: Date; latest_id: string; match_count: string; copy_threads?: string[] };

/** 全部邮箱视图才合并不同邮箱里的同一封邮件；单个邮箱、单个文件夹里照旧各显示各的 */
const mergesCopies = (opts: ListOptions) => !opts.accountId && !opts.folderId;

const matchedFrom = sql`FROM ${messages}
      JOIN ${folders} ON ${folders.id} = ${messages.folderId}
      JOIN ${accounts} ON ${accounts.id} = ${messages.accountId}
      LEFT JOIN ${messageInsights} ON ${messageInsights.messageId} = ${messages.id}`;

const DENSE_MATCHES = 2000;

/** 匹配的邮件 ID，找到 max 封就停 */
async function matchingIds(conn: Conn, conds: SQL[], max: number) {
  const { rows } = await conn.execute<{ id: string }>(sql`SELECT ${messages.id} AS id ${matchedFrom} ${whereSql(conds)} LIMIT ${max}`);
  return rows.map((r) => r.id);
}

/**
 * 从 cursor 往前取最近的 want 个会话。按时间倒序一批批取匹配的邮件：最新一封落在这一批里的会话，这一批里一定都有，
 * 所以每批只需要给这些会话分组。被合并掉的会话不占位置，不够时接着取更早的一批。
 */
async function recentThreads(conn: Conn, opts: ListOptions, conds: SQL[], cursor: Cursor | null, want: number): Promise<ThreadRow[]> {
  const out: ThreadRow[] = [];
  for (let size = want * 4; ; size = Math.min(size * 4, 5000)) {
    const before = cursor
      ? [sql`${messages.date} <= ${cursor.date}::timestamptz`, sql`(${messages.date}, ${messages.id}) < (${cursor.date}::timestamptz, ${cursor.id}::bigint)`]
      : [];
    // NULLS LAST 和索引的顺序一致，才能沿索引取到够数就停
    const { rows: batch } = await conn.execute<{ id: string; thread_id: string; date: Date }>(sql`
      SELECT ${messages.id} AS id, ${messages.threadId} AS thread_id, ${messages.date} AS date
      ${matchedFrom}
      ${whereSql([...conds, ...before])}
      ORDER BY ${messages.date} DESC NULLS LAST, ${messages.id} DESC
      LIMIT ${size}
    `);
    if (!batch.length) return out;
    const threadIds = [...new Set(batch.map((r) => r.thread_id))];
    out.push(...(await groupThreads(conn, opts, conds, { cursor, limit: want - out.length, threadIds })));
    if (out.length >= want || batch.length < size) return out;
    const last = batch[batch.length - 1]!;
    cursor = { date: new Date(last.date).toISOString(), id: Number(last.id) };
  }
}

/**
 * 把匹配的邮件按会话分组，按最新一封排序。给了 threadIds 时只返回这些会话，结果和全部分组后再挑出它们一样。
 *
 * 全部邮箱视图：同一封邮件收到多个邮箱时合成一条。一个会话的最新一封也出现在另一个邮箱的会话里，
 * 就并进那个会话（比如汇总邮箱那边后来多了一封回复）；两边互相包含（最新一封是同一封）时留邮件多的那个。
 * 被并进去的会话放进 copy_threads
 */
async function groupThreads(
  conn: Conn,
  opts: ListOptions,
  conds: SQL[],
  { cursor, limit, threadIds }: { cursor: Cursor | null; limit: number; threadIds?: string[] },
): Promise<ThreadRow[]> {
  const merge = mergesCopies(opts);
  const wanted = sql`${sql.param(threadIds ?? [])}::text[]`;
  // 会不会合并只取决于含有同一封邮件的会话，把它们也算进来
  const related = sql`(
        SELECT unnest(${wanted})
        UNION
        SELECT o.thread_id FROM messages c JOIN messages o ON o.message_id = c.message_id AND o.account_id <> c.account_id
        WHERE c.thread_id = ANY(${wanted})
      )`;
  const inThreads = !threadIds ? [] : [merge ? sql`${messages.threadId} IN ${related}` : sql`${messages.threadId} = ANY(${wanted})`];
  const page = [
    ...(cursor ? [sql`(last_date, latest_id) < (${cursor.date}::timestamptz, ${cursor.id}::bigint)`] : []),
    ...(threadIds && merge ? [sql`thread_id = ANY(${wanted})`] : []),
  ];

  const result = await conn.execute<ThreadRow>(sql`
    WITH matched AS (
      SELECT ${messages.id} AS id, ${messages.threadId} AS thread_id, ${messages.date} AS date${
        merge ? sql`, ${messages.accountId} AS account_id, ${sameMailKey(sql`${messages}`, sql`${messages.id}::text`)} AS mail_key` : sql``
      }
      ${matchedFrom}
      ${whereSql([...conds, ...inThreads])}
    ), grouped AS (
      SELECT thread_id, max(date) AS last_date,
             (array_agg(id ORDER BY date DESC, id DESC))[1] AS latest_id,
             count(*) AS match_count${merge ? sql`, min(account_id) AS account_id, (array_agg(mail_key ORDER BY date DESC, id DESC))[1] AS latest_key` : sql``}
      FROM matched GROUP BY thread_id
    )${
      merge
        ? sql`, contains AS (
      -- h 包含 g 的最新一封（另一个邮箱里的同一封邮件）
      SELECT DISTINCT g.thread_id AS absorbed, x.thread_id AS absorber
      FROM grouped g JOIN matched x ON x.mail_key = g.latest_key AND x.account_id <> g.account_id
    ), edges AS (
      -- 互相包含时只留一个方向：邮件多的、再按 id 小的作为代表
      SELECT c.absorbed, c.absorber
      FROM contains c
      JOIN grouped g ON g.thread_id = c.absorbed
      JOIN grouped h ON h.thread_id = c.absorber
      LEFT JOIN contains r ON r.absorbed = c.absorber AND r.absorber = c.absorbed
      WHERE r.absorbed IS NULL OR h.match_count > g.match_count OR (h.match_count = g.match_count AND h.latest_id < g.latest_id)
    ), copies AS (
      SELECT absorber, array_agg(absorbed) AS copy_threads FROM edges GROUP BY absorber
    ), merged AS (
      SELECT g.thread_id, g.last_date, g.latest_id, g.match_count, coalesce(cp.copy_threads, ARRAY[]::text[]) AS copy_threads
      FROM grouped g
      LEFT JOIN copies cp ON cp.absorber = g.thread_id
      LEFT JOIN (SELECT DISTINCT absorbed FROM edges) hidden ON hidden.absorbed = g.thread_id
      WHERE hidden.absorbed IS NULL
    )
    SELECT * FROM merged`
        : sql`
    SELECT * FROM grouped`
    }
    ${whereSql(page)}
    ORDER BY last_date DESC, latest_id DESC
    LIMIT ${limit}
  `);
  return result.rows;
}

/**
 * 同一封邮件的判断：Message-ID、发件人（不分大小写）、主题都一致（和 AI 分析复用、日报周报去重一样）。
 * 没有 Message-ID 的用 fallback 区分，不和别的合并
 */
function sameMailKey(m: SQL, fallback: SQL) {
  return sql`CASE WHEN ${m}.message_id IS NULL THEN 'id:' || ${fallback}
    ELSE ${m}.message_id || chr(10) || lower(coalesce(${m}.from_address, '')) || chr(10) || ${m}.subject END`;
}

/**
 * 同一封邮件的几个副本里选哪个作代表，小的优先：收件箱、普通文件夹、「所有邮件」、其他汇总文件夹（星标、Gmail 的「重要」）。
 * 归档会跳过已经在「所有邮件」里的那一份，选它作代表的话，按搜索结果的 id 归档时邮件会留在收件箱
 */
function copyRank() {
  return sql`CASE WHEN ${isInbox()} THEN 0
    WHEN ${folders.specialUse} = '\\All' THEN 2
    WHEN ${folders.specialUse} = '\\Flagged' OR (${folders.specialUse} IS NULL AND ${folders.path} ~ '^\\[(Gmail|Google Mail)\\]/') THEN 3
    ELSE 1 END`;
}

// 两种列表都只取摘要列，长正文、附件清单、搜索全文等留到阅读时再取。
const summaryColumns = {
  id: messages.id,
  accountId: messages.accountId,
  subject: messages.subject,
  snippet: messages.snippet,
  fromName: messages.fromName,
  fromAddress: messages.fromAddress,
  seen: messages.seen,
  flagged: messages.flagged,
  hasAttachments: messages.hasAttachments,
};
const insightColumns = {
  messageId: messageInsights.messageId,
  category: messageInsights.category,
  priority: messageInsights.priority,
  needsReply: messageInsights.needsReply,
  replyDismissedAt: messageInsights.replyDismissedAt,
  extracted: messageInsights.extracted,
  phishing: messageInsights.phishing,
};

/** 按会话补全列表需要的字段：最后一封的内容、参与人、未读和星标汇总；合并了副本的，未读、星标、邮箱把副本也算上 */
async function hydrateThreads(rows: { thread_id: string; last_date: Date; latest_id: string; copy_threads?: string[] }[], scope: Scope) {
  const scopeCond = scope.accountIds ? (scope.accountIds.length ? sql`AND m2.account_id = ANY(${sql.param(scope.accountIds)}::int[])` : sql`AND false`) : sql``;
  const threadIds = rows.map((r) => r.thread_id);
  const allThreadIds = [...threadIds, ...rows.flatMap((r) => r.copy_threads ?? [])];
  const latestIds = rows.map((r) => Number(r.latest_id));

  const mode = await securityMode();
  const isDangerous2 = sql`coalesce(${riskCondSql(mode, 'dangerous', sql`m2.id`, sql`i2.phishing`)}, false)`;

  const [latest, aggregates, threadLabels] = await Promise.all([
    db
      .select({ m: summaryColumns, insight: insightColumns })
      .from(messages)
      .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
      .where(inArray(messages.id, latestIds)),
    db.execute<{
      thread_id: string;
      message_count: string;
      unread: boolean;
      flagged: boolean;
      has_attachments: boolean;
      has_needs_reply: boolean;
      has_reply_dismissed: boolean;
      participants: string[];
      account_ids: number[];
    }>(sql`
      SELECT m2.thread_id,
             count(DISTINCT coalesce(m2.message_id, m2.id::text)) AS message_count,
             bool_or(NOT m2.seen) AS unread,
             bool_or(m2.flagged) AS flagged,
             bool_or(m2.has_attachments) AS has_attachments,
             bool_or(coalesce(i2.needs_reply, false) AND i2.reply_dismissed_at IS NULL AND NOT ${isDangerous2}) AS has_needs_reply,
             bool_or(coalesce(i2.needs_reply, false) AND i2.reply_dismissed_at IS NOT NULL AND NOT ${isDangerous2}) AS has_reply_dismissed,
             (array_agg(DISTINCT coalesce(nullif(m2.from_name, ''), m2.from_address)))[1:4] AS participants,
             array_agg(DISTINCT m2.account_id) AS account_ids
      FROM messages m2
      LEFT JOIN message_insights i2 ON i2.message_id = m2.id
      WHERE m2.thread_id = ANY(${sql.param(allThreadIds)}::text[]) ${scopeCond}
      GROUP BY m2.thread_id
    `),
    labelsForThreads(threadIds, scope),
  ]);
  // 最新一封的风险等级，列表上显示标签
  const risks = await risksFor(latest.map((r) => ({ id: r.m.id, phishing: r.insight?.phishing })));

  const latestById = new Map(latest.map((r) => [r.m.id, r]));
  const aggByThread = new Map(aggregates.rows.map((a) => [a.thread_id, a]));

  return rows.map((r) => {
    const { m, insight } = latestById.get(Number(r.latest_id))!;
    const agg = aggByThread.get(r.thread_id);
    const copies = (r.copy_threads ?? []).map((id) => aggByThread.get(id)).filter((a) => !!a);
    const risk = risks.get(m.id);
    const guarded = risk ? guardInsight(insight, risk) : insight;
    return {
      threadId: r.thread_id,
      latestMessageId: m.id,
      subject: m.subject,
      snippet: m.snippet,
      from: { name: m.fromName, address: m.fromAddress },
      participants: agg?.participants?.filter(Boolean) ?? [],
      lastDate: new Date(r.last_date).toISOString(),
      messageCount: Number(agg?.message_count ?? 1),
      unread: (agg?.unread ?? !m.seen) || copies.some((c) => c.unread),
      flagged: (agg?.flagged ?? m.flagged) || copies.some((c) => c.flagged),
      hasAttachments: agg?.has_attachments ?? m.hasAttachments,
      hasNeedsReply: Boolean(agg?.has_needs_reply) || copies.some((c) => c.has_needs_reply),
      hasReplyDismissed: Boolean(agg?.has_reply_dismissed) || copies.some((c) => c.has_reply_dismissed),
      accountIds: [...new Set([...(agg?.account_ids ?? [m.accountId]), ...copies.flatMap((c) => c.account_ids)])],
      // 其他邮箱里同一封邮件的会话：在全部邮箱视图里对这一条的操作（已读、星标、归档、删除）也作用到它们
      ...(r.copy_threads?.length ? { copyThreadIds: r.copy_threads } : {}),
      insight: briefInsight(guarded),
      // suspicious / dangerous；safe 和还没检测过的不带
      ...(risk ? { risk } : {}),
      labels: threadLabels.get(r.thread_id) ?? [],
    };
  });
}

/** 先按单封邮件筛选和分页。同一会话的多封邮件可以分布在不同页。 */
async function messagePage(opts: ListOptions, limit: number) {
  const cursor = decodeCursor(opts.cursor);
  const conds = await buildFilters(opts);
  if (cursor) conds.push(sql`${messages.date} <= ${cursor.date}::timestamptz`, sql`(${messages.date}, ${messages.id}) < (${cursor.date}::timestamptz, ${cursor.id})`);

  const rows = await runSearch(Boolean(opts.q), (conn) => conn
    .select({
      ...summaryColumns,
      threadId: messages.threadId,
      accountEmail: accounts.email,
      folder: folders.path,
      to: messages.to,
      date: messages.date,
      insight: { ...insightColumns, summary: messageInsights.summary },
    })
    .from(messages)
    .innerJoin(folders, eq(folders.id, messages.folderId))
    .innerJoin(accounts, eq(accounts.id, messages.accountId))
    .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
    .where(and(...conds))
    .orderBy(sql`${messages.date} DESC NULLS LAST, ${messages.id} DESC`)
    .limit(limit + 1));

  const page = rows.slice(0, limit);
  const risks = await risksFor(page.map((r) => ({ id: r.id, phishing: r.insight?.phishing })));
  const last = page.at(-1);
  return { page, risks, nextCursor: rows.length > limit && last ? encodeCursor(last.date, last.id) : null };
}

/** 列表模式的状态、标签和操作都只对应当前这一封。保留真实 threadId，便于进入完整会话。 */
async function listIndividualMessages(opts: ListOptions) {
  const { page, risks, nextCursor } = await messagePage(opts, clampLimit(opts.limit));
  const labels = await labelsForMessages(page.map((m) => m.id));
  const items = page.map((m) => {
    const risk = risks.get(m.id);
    const insight = briefInsight(risk ? guardInsight(m.insight, risk) : m.insight);
    return {
      threadId: m.threadId,
      latestMessageId: m.id,
      subject: m.subject,
      snippet: m.snippet,
      from: { name: m.fromName, address: m.fromAddress },
      participants: [],
      lastDate: m.date.toISOString(),
      messageCount: 1,
      unread: !m.seen,
      flagged: m.flagged,
      hasAttachments: m.hasAttachments,
      hasNeedsReply: !!insight?.needsReply,
      hasReplyDismissed: !!insight?.replyDismissed,
      accountIds: [m.accountId],
      insight,
      ...(risk ? { risk } : {}),
      labels: labels.get(m.id) ?? [],
    };
  });
  return { items, nextCursor };
}

export type SearchInclude = 'attachments' | 'text';
type Copy = { id: number; accountId: number; folder: string; phishing: MessageInsight['phishing'] };

// 扁平搜索只读入库的预览，批量导出时不用逐封回源。
export async function searchMessages(opts: ListOptions & { dedupe?: boolean; include?: SearchInclude[] }) {
  const include = new Set(opts.include);
  const limit = clampLimit(opts.limit, include.has('text') ? 50 : 200);
  const cursor = decodeCursor(opts.cursor);
  const conds = await buildFilters({ ...opts, view: opts.view ?? 'all' });
  const select = (conn: Pick<typeof db, 'select'>) =>
    conn
      .select({
        id: messages.id,
        threadId: messages.threadId,
        accountId: messages.accountId,
        accountEmail: accounts.email,
        folder: folders.path,
        subject: messages.subject,
        fromName: messages.fromName,
        fromAddress: messages.fromAddress,
        to: messages.to,
        date: messages.date,
        snippet: messages.snippet,
        seen: messages.seen,
        flagged: messages.flagged,
        hasAttachments: messages.hasAttachments,
        category: messageInsights.category,
        priority: messageInsights.priority,
        summary: messageInsights.summary,
        phishing: messageInsights.phishing,
        attachments: include.has('attachments') ? messages.attachments : sql<null>`NULL`,
        text: include.has('text') ? messages.textBody : sql<null>`NULL`,
        truncated: messages.truncated,
      })
      .from(messages)
      .innerJoin(folders, eq(folders.id, messages.folderId))
      .innerJoin(accounts, eq(accounts.id, messages.accountId))
      .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id));

  let rows: (Awaited<ReturnType<typeof select>>[number] & { copies?: Copy[] })[];
  let hasMore: boolean;
  if (opts.dedupe) {
    // 只合并筛选范围内的副本，分组之后再翻页，避免旧副本在下一页重新出现。
    const grouped = sql`
      WITH matched AS (
        SELECT ${messages.id} AS id, ${messages.date} AS date, ${messages.accountId} AS account_id, ${folders.path} AS folder,
               ${messages.seen} AS seen, ${messages.flagged} AS flagged, ${messageInsights.phishing} AS phishing,
               ${copyRank()} AS rank, ${sameMailKey(sql`${messages}`, sql`${messages.id}::text`)} AS mail_key
        FROM ${messages}
        JOIN ${folders} ON ${folders.id} = ${messages.folderId}
        JOIN ${accounts} ON ${accounts.id} = ${messages.accountId}
        LEFT JOIN ${messageInsights} ON ${messageInsights.messageId} = ${messages.id}
        ${whereSql(conds)}
      ), grouped AS (
        SELECT (array_agg(id ORDER BY date DESC, rank, id DESC))[1] AS id, max(date) AS date,
               bool_and(seen) AS seen, bool_or(flagged) AS flagged,
               json_agg(json_build_object('id', id, 'accountId', account_id, 'folder', folder, 'phishing', phishing) ORDER BY date DESC, rank, id DESC) AS copies
        FROM matched GROUP BY mail_key
      )
      SELECT id, seen, flagged, copies FROM grouped
      ${cursor ? sql`WHERE (date, id) < (${cursor.date}::timestamptz, ${cursor.id}::bigint)` : sql``}
      ORDER BY date DESC, id DESC LIMIT ${limit + 1}
    `;
    // 分组和取详情用同一个快照，中间有邮件被删除或移动时也不会缺记录。
    const { groups, found, more } = await runSearch(
      Boolean(opts.q),
      async (tx) => {
        const res = await tx.execute<{ id: string; seen: boolean; flagged: boolean; copies: Copy[] }>(grouped);
        const groups = res.rows.slice(0, limit);
        const found = groups.length ? await select(tx).where(inArray(messages.id, groups.map((g) => Number(g.id)))) : [];
        return { groups, found, more: res.rows.length > limit };
      },
      { isolationLevel: 'repeatable read' },
    );
    hasMore = more;
    const byId = new Map(found.map((r) => [r.id, r]));
    rows = groups.map((g) => ({ ...byId.get(Number(g.id))!, seen: g.seen, flagged: g.flagged, copies: g.copies.slice(1) }));
  } else {
    if (cursor) conds.push(sql`${messages.date} <= ${cursor.date}::timestamptz`, sql`(${messages.date}, ${messages.id}) < (${cursor.date}::timestamptz, ${cursor.id}::bigint)`);
    const found = await runSearch(Boolean(opts.q), (conn) =>
      select(conn).where(and(...conds)).orderBy(sql`${messages.date} DESC NULLS LAST, ${messages.id} DESC`).limit(limit + 1),
    );
    hasMore = found.length > limit;
    rows = found.slice(0, limit);
  }

  const risks = await risksFor(rows.flatMap((r) => [r, ...(r.copies ?? [])]));
  const items = rows.map(({ phishing: _p, copies, attachments, text, truncated, ...r }) => {
    // 各邮箱收到的同一封邮件可能有不同的风险，保留最严重的等级。
    const levels = [risks.get(r.id), ...(copies ?? []).map((c) => risks.get(c.id))];
    const risk = levels.includes('dangerous') ? 'dangerous' : levels.find(Boolean);
    return {
      ...r,
      priority: r.priority === 'high' && risk === 'dangerous' ? 'normal' : r.priority,
      ...(copies ? { copies: copies.map(({ id, accountId, folder }) => ({ id, accountId, folder })) } : {}),
      ...(risk ? { risk } : {}),
      ...(include.has('attachments') ? { attachments } : {}),
      ...(include.has('text') ? { text } : {}),
      ...(include.size ? { truncated } : {}),
    };
  });
  const last = items.at(-1);
  return { items, nextCursor: hasMore && last ? encodeCursor(last.date, last.id) : null };
}

export function inScope(scope: Scope, accountId: number) {
  return !scope.accountIds || scope.accountIds.includes(accountId);
}

/** 列表里只带标签需要的字段 */
function briefInsight(i: Pick<MessageInsight, keyof typeof insightColumns> | null) {
  if (!i) return null;
  const dismissed = Boolean(i.replyDismissedAt);
  return {
    category: i.category,
    priority: i.priority,
    needsReply: i.needsReply && !dismissed,
    replyDismissed: i.needsReply && dismissed,
    hasCode: i.extracted.codes.length > 0,
  };
}

function fullInsight(i: MessageInsight | null) {
  if (!i) return null;
  const dismissed = Boolean(i.replyDismissedAt);
  return {
    category: i.category,
    priority: i.priority,
    summary: i.summary,
    needsReply: i.needsReply && !dismissed,
    replyDismissed: i.needsReply && dismissed,
    extracted: i.extracted,
    model: i.model,
    createdAt: i.createdAt,
  };
}

function toDetail(m: Message, extra: { accountEmail: string; folderPath: string; folderSpecialUse: string | null; insight: MessageInsight | null }) {
  return {
    id: m.id,
    threadId: m.threadId,
    accountId: m.accountId,
    accountEmail: extra.accountEmail,
    folder: extra.folderPath,
    folderSpecialUse: extra.folderSpecialUse,
    messageId: m.messageId,
    inReplyTo: m.inReplyTo,
    subject: m.subject,
    from: { name: m.fromName, address: m.fromAddress },
    to: m.to,
    cc: m.cc,
    replyTo: m.replyTo,
    date: m.date.toISOString(),
    seen: m.seen,
    flagged: m.flagged,
    answered: m.answered,
    text: m.textBody,
    html: m.htmlBody,
    attachments: m.attachments,
    truncated: m.truncated,
    size: m.size,
    insight: fullInsight(extra.insight),
  };
}

export type MessageDetail = Awaited<ReturnType<typeof withExtras>>[number];

const detailColumns = {
  m: messages,
  accountEmail: accounts.email,
  folderPath: folders.path,
  folderSpecialUse: folders.specialUse,
  insight: messageInsights,
};

export async function getMessage(scope: Scope, id: number): Promise<MessageDetail | null> {
  const [row] = await db
    .select(detailColumns)
    .from(messages)
    .innerJoin(folders, eq(folders.id, messages.folderId))
    .innerJoin(accounts, eq(accounts.id, messages.accountId))
    .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
    .where(eq(messages.id, id));
  if (!row || !inScope(scope, row.m.accountId)) return null;
  return (await withExtras([row]))[0]!;
}

/** 补上跟进提醒、退订、译文、标签和安全检测信息 */
async function withExtras(rows: { m: Message; accountEmail: string; folderPath: string; folderSpecialUse: string | null; insight: MessageInsight | null }[]) {
  // 在详情里列出完整附件，避免预览末尾之外的附件不可见。
  for (const row of rows) if (row.m.truncated) row.m = await completeMessage(row.m);
  const [fus, unsub, translations, labelMap, secMap] = await Promise.all([
    followUpsFor(rows.map((r) => r.m)),
    unsubscribeInfoFor(rows.map((r) => r.m)),
    translationsFor(rows.map((r) => r.m.id)),
    labelsForMessages(rows.map((r) => r.m.id)),
    securityFor(rows),
  ]);
  return rows.map((r) => {
    const sec = secMap.get(r.m.id);
    const security = sec
      ? { verdict: sec.verdict, score: sec.score, signals: sec.signals, links: sec.links, auth: sec.auth, source: sec.source }
      : null;
    const insight = sec ? guardInsight(r.insight, sec.verdict) : r.insight;
    return {
      ...toDetail(r.m, { ...r, insight }),
      followUp: fus.get(`${r.m.accountId}|${r.m.messageId}`) ?? null,
      unsubscribe: unsub.get(r.m.id) ?? null,
      translation: translations.get(r.m.id) ?? null,
      labels: labelMap.get(r.m.id) ?? [],
      security,
    };
  });
}

/** 历史链接可能还在使用合并前的会话 ID。别名查找和目标邮件查询都受邮箱范围限制。 */
async function currentThreadId(scope: Scope, id: string) {
  const [alias] = await db
    .select({ threadId: threadAliases.threadId })
    .from(threadAliases)
    .where(and(eq(threadAliases.oldId, id), scope.accountIds ? inArray(threadAliases.accountId, scope.accountIds) : undefined));
  return alias?.threadId ?? id;
}

export async function getThread(scope: Scope, id: string) {
  const threadId = await currentThreadId(scope, id);
  const conds = [eq(messages.threadId, threadId)];
  if (scope.accountIds) conds.push(scope.accountIds.length ? inArray(messages.accountId, scope.accountIds) : sql`false`);
  const rows = await db
    .select(detailColumns)
    .from(messages)
    .innerJoin(folders, eq(folders.id, messages.folderId))
    .innerJoin(accounts, eq(accounts.id, messages.accountId))
    .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
    .where(and(...conds))
    .orderBy(asc(messages.date), asc(messages.id));
  if (!rows.length) return null;
  // 同一封邮件可能出现在多个文件夹（如 Gmail 标签），按 Message-ID 去重
  const seen = new Set<string>();
  const list = rows.filter((r) => {
    const key = r.m.messageId ?? `id:${r.m.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const copies = await copyThreadsOf(scope, threadId);
  return {
    threadId,
    subject: list[0]!.m.subject,
    messages: await withExtras(list),
    copyThreadIds: copies.map((c) => c.threadId),
    copiesFlagged: copies.some((c) => c.flagged),
  };
}

/**
 * 并进这个会话的其他邮箱的会话：它们的最新一封也在这个会话里（和全部邮箱视图的合并规则一致），
 * 全部邮箱视图里打开时操作一起作用到它们
 */
async function copyThreadsOf(scope: Scope, threadId: string): Promise<{ threadId: string; flagged: boolean }[]> {
  const scopeCond = scope.accountIds ? (scope.accountIds.length ? sql`AND m.account_id = ANY(${sql.param(scope.accountIds)}::int[])` : sql`AND false`) : sql``;
  const result = await db.execute<{ thread_id: string; flagged: boolean }>(sql`
    WITH mine AS (
      SELECT DISTINCT m.message_id, ${sameMailKey(sql`m`, sql`m.id::text`)} AS mail_key, m.account_id
      FROM messages m WHERE m.thread_id = ${threadId} AND m.message_id IS NOT NULL ${scopeCond}
    ), candidates AS (
      SELECT DISTINCT m.thread_id FROM messages m
      WHERE m.message_id IN (SELECT message_id FROM mine) AND m.thread_id <> ${threadId}
        AND m.account_id NOT IN (SELECT account_id FROM mine) ${scopeCond}
    ), latest AS (
      SELECT DISTINCT ON (m.thread_id) m.thread_id, ${sameMailKey(sql`m`, sql`m.id::text`)} AS mail_key
      FROM messages m WHERE m.thread_id IN (SELECT thread_id FROM candidates) ${scopeCond}
      ORDER BY m.thread_id, m.date DESC, m.id DESC
    )
    SELECT l.thread_id, EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = l.thread_id AND m.flagged ${scopeCond}) AS flagged
    FROM latest l WHERE l.mail_key IN (SELECT mail_key FROM mine)
  `);
  return result.rows.map((r) => ({ threadId: r.thread_id, flagged: r.flagged }));
}

/** 会话主题（第一封邮件的主题），看不到这个会话时返回 null */
export async function getThreadSubject(scope: Scope, id: string) {
  const threadId = await currentThreadId(scope, id);
  const conds = [eq(messages.threadId, threadId)];
  if (scope.accountIds) conds.push(scope.accountIds.length ? inArray(messages.accountId, scope.accountIds) : sql`false`);
  const [row] = await db
    .select({ subject: messages.subject })
    .from(messages)
    .where(and(...conds))
    .orderBy(asc(messages.date), asc(messages.id))
    .limit(1);
  return row ? row.subject || L('（无主题）', '(no subject)') : null;
}

export async function getAttachment(scope: Scope, messageId: number, index: number) {
  const stored = await db.query.messages.findFirst({ where: eq(messages.id, messageId) });
  if (!stored || !inScope(scope, stored.accountId)) return null;
  const msg = await completeMessage(stored);
  if (!msg.rawPath) return null;
  const raw = await readRaw(msg.rawPath);
  // 快速路径：只解码目标附件；和入库时记录的大小一致才采用，否则退回完整解析
  const meta = msg.attachments[index];
  if (meta) {
    try {
      const part = findAttachmentPart(raw, index);
      if (part && part.content.length === meta.size) {
        return {
          filename: meta.filename ?? part.filename ?? `attachment-${index}`,
          contentType: meta.contentType || part.contentType || 'application/octet-stream',
          content: part.content,
        };
      }
    } catch {
      // 结构不规范的邮件交给 mailparser
    }
  }
  const parsed = await parseRaw(raw);
  const att = parsed.attachments[index];
  if (!att) return null;
  return {
    filename: att.filename ?? `attachment-${index}`,
    contentType: att.contentType || 'application/octet-stream',
    content: att.content,
  };
}

export async function getRaw(scope: Scope, messageId: number) {
  const stored = await db.query.messages.findFirst({ where: eq(messages.id, messageId) });
  if (!stored || !inScope(scope, stored.accountId)) return null;
  const msg = await completeMessage(stored);
  if (!msg.rawPath) return null;
  return readRaw(msg.rawPath);
}

/** 统计类结果的最长缓存时间；有写入时立即失效（lib/data-cache.ts） */
const STATS_TTL_MS = 30_000;

export async function listAccountsWithStats(scope: Scope, userId?: number) {
  const rows = await cached(`accounts|${userId ?? ''}`, STATS_TTL_MS, () => queryAccountsWithStats(userId));
  return structuredClone(rows.filter((r) => inScope(scope, r.id)));
}

async function queryAccountsWithStats(userId?: number) {
  const counts = db
    .select({ accountId: messages.accountId, n: sql<number>`count(*)::int`.as('n') })
    .from(messages)
    .groupBy(messages.accountId)
    .as('message_counts');
  return db
    .select({
      id: accounts.id,
      name: accounts.name,
      email: accounts.email,
      displayName: accounts.displayName,
      aliases: accounts.aliases,
      provider: accounts.provider,
      color: accounts.color,
      enabled: accounts.enabled,
      status: accounts.status,
      lastError: accounts.lastError,
      lastSyncAt: accounts.lastSyncAt,
      syncSinceDays: accounts.syncSinceDays,
      inboxUnread: sql<number>`coalesce((
        SELECT sum(f.unread_count) FROM folders f
        WHERE f.account_id = "accounts"."id" AND (f.special_use = '\\Inbox' OR upper(f.path) = 'INBOX')
      ), 0)::int`,
      messageCount: sql<number>`coalesce(${counts.n}, 0)`.mapWith(Number),
    })
    .from(accounts)
    .leftJoin(counts, eq(counts.accountId, accounts.id))
    .orderBy(...accountOrder(userId));
}

export async function listFolders(scope: Scope, accountId?: number) {
  const rows = await cached(`folders|${accountId ?? ''}`, STATS_TTL_MS, () => queryFolders(accountId));
  return structuredClone(rows.filter((r) => inScope(scope, r.accountId)));
}

async function queryFolders(accountId?: number) {
  const counts = db
    .select({
      folderId: messages.folderId,
      n: sql<number>`count(*)::int`.as('n'),
      archived: sql<number>`(count(*) FILTER (WHERE ${messages.archived}))::int`.as('archived_n'),
    })
    .from(messages)
    .where(accountId ? eq(messages.accountId, accountId) : undefined)
    .groupBy(messages.folderId)
    .as('folder_counts');
  return db
    .select({
      id: folders.id,
      accountId: folders.accountId,
      path: folders.path,
      name: folders.name,
      delimiter: folders.delimiter,
      specialUse: folders.specialUse,
      syncEnabled: folders.syncEnabled,
      syncArchived: folders.syncArchived,
      totalCount: folders.totalCount,
      unreadCount: folders.unreadCount,
      // 本地已同步的封数，和点进文件夹看到的一致；totalCount 是服务器上的总数
      localCount: sql<number>`coalesce(${counts.n}, 0)`.mapWith(Number),
      archivedCount: sql<number>`coalesce(${counts.archived}, 0)`.mapWith(Number),
      lastSyncAt: folders.lastSyncAt,
    })
    .from(folders)
    .leftJoin(counts, eq(counts.folderId, folders.id))
    .where(accountId ? eq(folders.accountId, accountId) : undefined)
    .orderBy(asc(folders.accountId), asc(folders.path));
}

const OPEN_DRAFT_STATUSES = ['draft', 'rejected', 'queued', 'sending', 'failed'];

export async function getStats(scope: Scope) {
  const key = scope.accountIds ? [...scope.accountIds].sort((x, y) => x - y).join(',') : '*';
  return structuredClone(await cached(`stats|${key}`, STATS_TTL_MS, () => queryStats(scope)));
}

async function queryStats(scope: Scope) {
  const list = await listAccountsWithStats(scope);
  const ids = list.map((a) => a.id);
  // 重要未读只排除危险邮件；风险视图同时包含可疑和危险邮件。
  const mode = await securityMode();
  const risky = riskCondSql(mode, 'risky', sql`m.id`, sql`i.phishing`);
  const dangerous = riskCondSql(mode, 'dangerous', sql`m.id`, sql`i.phishing`);
  const owned = sql`m.account_id = ANY(${sql.param(ids)}::int[])`;
  const inbox = sql`(f.special_use = '\\Inbox' OR upper(f.path) = 'INBOX')`;
  type Totals = Record<'unread_total' | 'unread' | 'starred' | 'sent' | 'total' | 'junk' | 'archive', string>;
  const none = <T>(): Promise<{ rows: T[] }> => Promise.resolve({ rows: [] });
  // 这几个查询互不依赖，并发执行
  const [totals, received, important, riskCounts, categories, labelCounts] = await Promise.all([
    // 收件箱未读数和各视图的总数：一次扫描算完。扫全表，里面不放逐行的子查询
    (ids.length
      ? db.execute<Totals>(sql`
          SELECT count(*) FILTER (WHERE inbox AND NOT m.seen) AS unread_total,
                 count(*) FILTER (WHERE NOT junk AND NOT m.seen) AS unread,
                 count(*) FILTER (WHERE NOT junk AND m.flagged) AS starred,
                 count(*) FILTER (WHERE f.special_use = '\\Sent') AS sent,
                 count(*) FILTER (WHERE NOT junk) AS total,
                 count(*) FILTER (WHERE junk) AS junk,
                 count(*) FILTER (WHERE f.special_use = '\\Archive' OR m.archived) AS archive
          FROM messages m JOIN folders f ON f.id = m.folder_id,
               LATERAL (SELECT coalesce(f.special_use, '') = '\\Junk' AS junk,
                               coalesce(f.special_use = '\\Inbox', false) OR upper(f.path) = 'INBOX' AS inbox) j
          WHERE ${owned} AND coalesce(f.special_use, '') <> '\\Trash'
        `)
      : none<Totals>()),
    // 今天收到的：按日期索引只看今天的邮件
    (ids.length
      ? db.execute<{ n: string }>(sql`
          SELECT count(*) AS n FROM messages m JOIN folders f ON f.id = m.folder_id
          WHERE ${owned} AND ${inbox} AND m.date >= date_trunc('day', now()) AND NOT ${isIgnoredSql(sql`m.from_address`)}
        `)
      : none<{ n: string }>()),
    // 重要未读：从高优先级的分析结果出发
    (ids.length
      ? db.execute<{ n: string }>(sql`
          SELECT count(*) AS n FROM message_insights i
          JOIN messages m ON m.id = i.message_id JOIN folders f ON f.id = m.folder_id
          WHERE i.priority = 'high' AND NOT m.seen AND ${owned} AND ${inbox} AND NOT coalesce(${dangerous}, false)
        `)
      : none<{ n: string }>()),
    // 风险邮件很少：先从检测结果和 AI 判断里取出可能有风险的，再按当前检测方式判断，不用给全部邮件关联检测结果
    (ids.length
      ? db.execute<{ risky: string; risky_unread: string }>(sql`
          SELECT count(*) AS risky, count(*) FILTER (WHERE NOT m.seen) AS risky_unread
          FROM (
            SELECT message_id FROM message_security WHERE verdict <> 'safe'
            UNION
            SELECT message_id FROM message_insights WHERE phishing->>'verdict' IN ('suspicious', 'dangerous')
          ) candidate
          JOIN messages m ON m.id = candidate.message_id
          JOIN folders f ON f.id = m.folder_id
          LEFT JOIN message_insights i ON i.message_id = m.id
          WHERE ${owned} AND coalesce(f.special_use, '') NOT IN ('\\Trash', '\\Junk') AND ${risky}
        `)
      : none<{ risky: string; risky_unread: string }>()),
    // AI 分类的数量，口径和点分类进去的列表一致（全部邮件视图，不含垃圾箱和垃圾邮件；验证码算上垃圾邮件）
    (ids.length
      ? db.execute<{ category: string; total: number; unread: number }>(sql`
          SELECT i.category, count(*)::int AS total, (count(*) FILTER (WHERE NOT m.seen))::int AS unread
          FROM messages m JOIN folders f ON f.id = m.folder_id
          JOIN message_insights i ON i.message_id = m.id
          WHERE ${owned} AND coalesce(f.special_use, '') <> '\\Trash'
            AND (coalesce(f.special_use, '') <> '\\Junk' OR i.category = 'verification')
          GROUP BY i.category
        `)
      : none<{ category: string; total: number; unread: number }>()),
    // 标签的数量，口径同分类
    (ids.length
      ? db.execute<{ label_id: number; total: number; unread: number }>(sql`
          SELECT ml.label_id, count(*)::int AS total, (count(*) FILTER (WHERE NOT m.seen))::int AS unread
          FROM message_labels ml JOIN messages m ON m.id = ml.message_id JOIN folders f ON f.id = m.folder_id
          WHERE NOT ml.removed AND ${owned} AND coalesce(f.special_use, '') NOT IN ('\\Trash', '\\Junk')
          GROUP BY ml.label_id
        `)
      : none<{ label_id: number; total: number; unread: number }>()),
  ]);
  const t = totals.rows[0];
  const [waiting, draftCount] = await Promise.all([
    ids.length ? findWaiting(scope).then((r) => r.length) : 0,
    ids.length ? db.$count(drafts, and(inArray(drafts.accountId, ids), inArray(drafts.status, OPEN_DRAFT_STATUSES))) : 0,
  ]);
  return {
    accounts: list.map((a) => ({
      id: a.id,
      email: a.email,
      status: a.status,
      inboxUnread: a.inboxUnread,
      messageCount: a.messageCount,
      lastSyncAt: a.lastSyncAt,
    })),
    inboxUnreadTotal: Number(t?.unread_total ?? 0),
    receivedToday: Number(received.rows[0]?.n ?? 0),
    importantUnread: Number(important.rows[0]?.n ?? 0),
    followUpsDue: await dueFollowUpCount(ids),
    unreadTotal: Number(t?.unread ?? 0),
    starredTotal: Number(t?.starred ?? 0),
    sentTotal: Number(t?.sent ?? 0),
    junkTotal: Number(t?.junk ?? 0),
    archiveTotal: Number(t?.archive ?? 0),
    riskyTotal: Number(riskCounts.rows[0]?.risky ?? 0),
    riskyUnread: Number(riskCounts.rows[0]?.risky_unread ?? 0),
    allTotal: Number(t?.total ?? 0),
    waitingTotal: waiting,
    // 草稿、待发和发送失败的，不含待审批（单独提醒）和已发送
    draftsTotal: draftCount,
    categories: Object.fromEntries(categories.rows.map((c) => [c.category, { total: c.total, unread: c.unread }])),
    labels: Object.fromEntries(labelCounts.rows.map((c) => [c.label_id, { total: c.total, unread: c.unread }])),
  };
}

/** 联系人联想：从收到的邮件发件人和已发送邮件的收件人里按出现次数排序 */
export async function searchContacts(scope: Scope, q: string, limit = 10) {
  const key = scope.accountIds ? [...scope.accountIds].sort((x, y) => x - y).join(',') : '*';
  const index = await contactIndex(key, () => loadContacts(scope));
  return index.search(q, limit);
}

async function loadContacts(scope: Scope): Promise<ContactEntry[]> {
  const ids = scope.accountIds;
  const res = await db.execute<ContactEntry>(sql`
    WITH c AS (
      SELECT m.from_name AS name, lower(m.from_address) AS address FROM messages m
      WHERE m.from_address IS NOT NULL AND (${ids === null} OR m.account_id = ANY(${sql.param(ids ?? [])}::int[]))
      UNION ALL
      SELECT r->>'name', lower(r->>'address') FROM messages m
      JOIN folders f ON f.id = m.folder_id AND f.special_use = '\\Sent'
      CROSS JOIN LATERAL jsonb_array_elements(m."to" || m.cc) r
      WHERE (${ids === null} OR m.account_id = ANY(${sql.param(ids ?? [])}::int[]))
    ), named AS (
      SELECT address, nullif(name, '') AS name, count(*)::int AS n FROM c WHERE address IS NOT NULL GROUP BY address, nullif(name, '')
    )
    SELECT named.address, coalesce(array_agg(named.name ORDER BY named.n DESC, named.name) FILTER (WHERE named.name IS NOT NULL), '{}') AS names,
           ca.alias, sum(named.n)::int AS n
    FROM named LEFT JOIN contact_aliases ca ON ca.address = named.address
    GROUP BY named.address, ca.alias ORDER BY n DESC, named.address
  `);
  return res.rows;
}

/** 全文或 AI 摘要包含任意一个词的邮件 */
function candidateIds(terms: string[]) {
  const branches: SQL[] = [];
  const texts: SQL[] = [];
  for (const t of terms) {
    const short = shortTermIds(t);
    if (short?.exact) branches.push(short.ids);
    else if (short) branches.push(sql`SELECT ${messages.id} FROM ${messages} WHERE ${hasTerm(t)}`);
    else texts.push(textHas(t));
  }
  if (texts.length) branches.push(sql`SELECT ${messages.id} FROM ${messages} WHERE ${sql.join(texts, sql` OR `)}`);
  branches.push(sql`SELECT i.message_id FROM message_insights i WHERE ${sql.join(terms.map((t) => sql`i.summary ILIKE ${like(t)}`), sql` OR `)}`);
  return sql.join(branches, sql` UNION `);
}

/**
 * 语义搜索的候选召回：先套用搜索语法里的过滤条件，再按命中的关键词组数打分。
 * groups 里每组是同义词（任一命中即算这一组命中），至少命中一组才算候选。
 */
export async function searchCandidates(scope: Scope, q: string, groups: string[][], limit: number) {
  const conds = await buildFilters({ scope, q, view: 'all' });
  const groupHits = groups
    .filter((g) => g.length)
    .map(
      (g) =>
        sql`(CASE WHEN ${sql.join(
          g.map((t) => sql`(${textHas(t)} OR coalesce(${messageInsights.summary}, '') ILIKE ${like(t)})`),
          sql` OR `,
        )} THEN 1 ELSE 0 END)`,
    );
  const score = groupHits.length ? sql.join(groupHits, sql` + `) : sql`0::int`;
  // 打分的 CASE 用不上索引：先用能走索引的查询找出命中任意一个词的邮件，只给这些打分
  if (groupHits.length) conds.push(sql`${messages.id} IN (${candidateIds(groups.flat())})`);

  const rows = await runSearch(true, (conn) => conn
    .select({
      id: messages.id,
      threadId: messages.threadId,
      accountId: messages.accountId,
      accountEmail: accounts.email,
      folder: folders.path,
      subject: messages.subject,
      fromName: messages.fromName,
      fromAddress: messages.fromAddress,
      date: messages.date,
      snippet: messages.snippet,
      seen: messages.seen,
      flagged: messages.flagged,
      hasAttachments: messages.hasAttachments,
      category: messageInsights.category,
      priority: messageInsights.priority,
      summary: messageInsights.summary,
      phishing: messageInsights.phishing,
      score: sql<number>`${score}`.mapWith(Number),
    })
    .from(messages)
    .innerJoin(folders, eq(folders.id, messages.folderId))
    .innerJoin(accounts, eq(accounts.id, messages.accountId))
    .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
    .where(and(...conds))
    .orderBy(sql`(${score}) DESC, ${messages.date} DESC, ${messages.id} DESC`)
    .limit(limit));
  const risks = await risksFor(rows.map((r) => ({ id: r.id, phishing: r.phishing })));
  return rows.map(({ phishing: _p, ...r }) => ({
    ...r,
    priority: r.priority === 'high' && risks.get(r.id) === 'dangerous' ? 'normal' : r.priority,
  }));
}

export type SearchCandidate = Awaited<ReturnType<typeof searchCandidates>>[number];
