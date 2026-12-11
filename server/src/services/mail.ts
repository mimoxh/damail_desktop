import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { findAttachmentPart } from '../lib/mime-part.js';
import { accounts, drafts, folders, messageInsights, messages, type Message, type MessageInsight } from '../db/schema.js';
import { escapeLike, parseSearchQuery } from '../lib/search-query.js';
import { isIgnoredSql } from './contacts.js';
import { dueFollowUpCount, findWaiting, followUpsFor, type WaitingInfo } from './followups.js';
import { parseRaw, readRaw } from './ingest.js';
import { unsubscribeInfoFor } from './subscriptions.js';
import { translationsFor } from './translate.js';
import { labelsForMessages, labelsForThreads } from './labels.js';
import { guardInsight, riskCondSql, risksFor, securityFor, securityMode, type RiskFilter } from './security.js';
import { L } from '../i18n/index.js';
import { completeMessage } from './message-source.js';

/** 访问范围：API Key 可以限定只能看某些账户，null 表示全部 */
export type Scope = { accountIds: number[] | null };

export type View = 'inbox' | 'important' | 'sent' | 'junk' | 'starred' | 'unread' | 'all' | 'waiting' | 'risky';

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

function isInbox() {
  return sql`(${folders.specialUse} = '\\Inbox' OR upper(${folders.path}) = 'INBOX')`;
}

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
    q.needsReply !== undefined ||
    q.hasCode !== undefined;
  const mode = needsRiskSql ? await securityMode() : null;
  const riskCond = (level: RiskFilter) => riskCondSql(mode!, level, sql`${messages.id}`, sql`${messageInsights.phishing}`);
  const isDangerousSql = () => sql`coalesce(${riskCond('dangerous')}, false)`;

  if (view === 'important') conds.push(and(eq(messageInsights.priority, 'high'), sql`NOT ${isDangerousSql()}`)!);
  // 风险邮件：和其他跨文件夹视图一样不含垃圾箱、垃圾邮件；等级按当前检测方式合并规则和 AI 的结果
  if (view === 'risky') conds.push(riskCond('risky'));
  if (q.risk) conds.push(q.risk.negate ? sql`NOT coalesce(${riskCond(q.risk.level)}, false)` : riskCond(q.risk.level));

  for (const t of q.terms) conds.push(sql`${messages.searchText} ILIKE ${like(t)}`);
  for (const t of q.excludes) conds.push(sql`${messages.searchText} NOT ILIKE ${like(t)}`);
  for (const v of q.from) conds.push(sql`(${messages.fromAddress} ILIKE ${like(v)} OR ${messages.fromName} ILIKE ${like(v)})`);
  for (const v of q.to) conds.push(sql`(${messages.to}::text ILIKE ${like(v)} OR ${messages.cc}::text ILIKE ${like(v)})`);
  for (const v of q.subject) conds.push(sql`${messages.subject} ILIKE ${like(v)}`);
  for (const v of q.account) {
    conds.push(
      sql`(${accounts.email} ILIKE ${like(v)} OR ${accounts.name} ILIKE ${like(v)} OR ${accounts.provider} = ${v.toLowerCase()} OR ${accounts.id}::text = ${v})`,
    );
  }
  for (const v of q.folder) {
    const special = FOLDER_ALIASES[v.toLowerCase()];
    if (special === '\\Inbox') conds.push(isInbox());
    else if (special) conds.push(sql`${folders.specialUse} = ${special}`);
    else conds.push(sql`(${folders.path} ILIKE ${like(v)} OR ${folders.name} ILIKE ${like(v)})`);
  }
  if (q.isUnread !== undefined) conds.push(eq(messages.seen, !q.isUnread));
  if (q.isStarred !== undefined) conds.push(eq(messages.flagged, q.isStarred));
  if (q.isAnswered !== undefined) conds.push(eq(messages.answered, q.isAnswered));
  if (q.hasAttachment !== undefined) conds.push(eq(messages.hasAttachments, q.hasAttachment));
  if (q.category.length) conds.push(inArray(messageInsights.category, q.category));
  if (q.priority.length) {
    const effectivePriority = sql`(CASE WHEN ${messageInsights.priority} = 'high' AND ${isDangerousSql()} THEN 'normal' ELSE ${messageInsights.priority} END)`;
    conds.push(sql`${effectivePriority} IN (${sql.join(q.priority.map((p) => sql`${p}`), sql`, `)})`);
  }
  // 标签按名字匹配（任意一种语言的名称，不区分大小写）；多个 label: 表示都要有
  const hasLabel = (name: string) =>
    sql`EXISTS (SELECT 1 FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.message_id = ${messages.id} AND NOT ml.removed AND EXISTS (SELECT 1 FROM jsonb_each(l.i18n) e WHERE lower(e.value->>'name') = lower(${name})))`;
  for (const v of q.label) conds.push(hasLabel(v));
  for (const v of q.notLabel) conds.push(sql`NOT ${hasLabel(v)}`);
  if (q.needsReply !== undefined)
    conds.push(
      sql`(coalesce(${messageInsights.needsReply}, false) AND ${messageInsights.replyDismissedAt} IS NULL AND NOT ${isDangerousSql()}) = ${q.needsReply}`,
    );
  if (q.hasCode !== undefined) {
    conds.push(sql`(coalesce(jsonb_array_length(${messageInsights.extracted}->'codes'), 0) > 0 AND NOT ${isDangerousSql()}) = ${q.hasCode}`);
  }
  if (q.after) conds.push(sql`${messages.date} >= ${q.after.toISOString()}`);
  if (q.before) conds.push(sql`${messages.date} < ${q.before.toISOString()}`);
  return conds;
}

function encodeCursor(date: Date, id: number) {
  return Buffer.from(`${date.toISOString()}|${id}`).toString('base64url');
}

function decodeCursor(cursor?: string): { date: string; id: number } | null {
  if (!cursor) return null;
  const [date, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!date || !id || Number.isNaN(Date.parse(date))) return null;
  return { date, id: Number(id) };
}

function clampLimit(limit?: number, max = 100) {
  return Math.min(Math.max(Number(limit) || 30, 1), max);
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
  const result = await db.execute<{ id: string }>(sql`
    SELECT ${messages.id} AS id
    FROM ${messages}
    JOIN ${folders} ON ${folders.id} = ${messages.folderId}
    JOIN ${accounts} ON ${accounts.id} = ${messages.accountId}
    LEFT JOIN ${messageInsights} ON ${messageInsights.messageId} = ${messages.id}
    ${whereSql(conds)}
    ORDER BY ${messages.date} DESC
    LIMIT ${max}
  `);
  return result.rows.map((r) => Number(r.id));
}

/** 会话列表：按会话最新一封邮件排序 */
export type ThreadSummary = Awaited<ReturnType<typeof hydrateThreads>>[number] & { waiting?: WaitingInfo };

export async function listThreads(opts: ListOptions): Promise<{ items: ThreadSummary[]; nextCursor: string | null }> {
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
  const limit = clampLimit(opts.limit);
  const cursor = decodeCursor(opts.cursor);
  const conds = await buildFilters(opts);
  // 全部邮箱视图：同一封邮件收到多个邮箱时合成一条，单个邮箱、单个文件夹里照旧各显示各的。
  // 一个会话的最新一封也出现在另一个邮箱的会话里，就并进那个会话（比如汇总邮箱那边后来多了一封回复）；
  // 两边互相包含（最新一封是同一封）时留邮件多的那个。被并进去的会话放进 copy_threads
  const merge = !opts.accountId && !opts.folderId;

  const result = await db.execute<{
    thread_id: string;
    last_date: Date;
    latest_id: string;
    match_count: string;
    copy_threads?: string[];
  }>(sql`
    WITH matched AS (
      SELECT ${messages.id} AS id, ${messages.threadId} AS thread_id, ${messages.date} AS date${
        merge ? sql`, ${messages.accountId} AS account_id, ${sameMailKey(sql`${messages}`, sql`${messages.id}::text`)} AS mail_key` : sql``
      }
      FROM ${messages}
      JOIN ${folders} ON ${folders.id} = ${messages.folderId}
      JOIN ${accounts} ON ${accounts.id} = ${messages.accountId}
      LEFT JOIN ${messageInsights} ON ${messageInsights.messageId} = ${messages.id}
      ${whereSql(conds)}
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
    ${cursor ? sql`WHERE (last_date, latest_id) < (${cursor.date}::timestamptz, ${cursor.id})` : sql``}
    ORDER BY last_date DESC, latest_id DESC
    LIMIT ${limit + 1}
  `);

  const rows = result.rows.slice(0, limit);
  const hasMore = result.rows.length > limit;
  if (!rows.length) return { items: [], nextCursor: null };
  const items = await hydrateThreads(rows, opts.scope);
  const last = rows[rows.length - 1]!;
  return { items, nextCursor: hasMore ? encodeCursor(new Date(last.last_date), Number(last.latest_id)) : null };
}

/**
 * 同一封邮件的判断：Message-ID、发件人（不分大小写）、主题都一致（和 AI 分析复用、日报周报去重一样）。
 * 没有 Message-ID 的用 fallback 区分，不和别的合并
 */
function sameMailKey(m: SQL, fallback: SQL) {
  return sql`CASE WHEN ${m}.message_id IS NULL THEN 'id:' || ${fallback}
    ELSE ${m}.message_id || chr(10) || lower(coalesce(${m}.from_address, '')) || chr(10) || ${m}.subject END`;
}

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
      .select({ m: messages, insight: messageInsights })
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

/** 扁平邮件搜索（给 Agent 用，不按会话聚合） */
export async function searchMessages(opts: ListOptions) {
  const limit = clampLimit(opts.limit, 50);
  const cursor = decodeCursor(opts.cursor);
  const conds = await buildFilters({ ...opts, view: opts.view ?? 'all' });
  if (cursor) conds.push(sql`(${messages.date}, ${messages.id}) < (${cursor.date}::timestamptz, ${cursor.id})`);

  const rows = await db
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
    })
    .from(messages)
    .innerJoin(folders, eq(folders.id, messages.folderId))
    .innerJoin(accounts, eq(accounts.id, messages.accountId))
    .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
    .where(and(...conds))
    .orderBy(sql`${messages.date} DESC, ${messages.id} DESC`)
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const risks = await risksFor(page.map((r) => ({ id: r.id, phishing: r.phishing })));
  const items = page.map(({ phishing: _p, ...r }) => ({
    ...r,
    priority: r.priority === 'high' && risks.get(r.id) === 'dangerous' ? 'normal' : r.priority,
  }));
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.date, last.id) : null };
}

export function inScope(scope: Scope, accountId: number) {
  return !scope.accountIds || scope.accountIds.includes(accountId);
}

/** 列表里只带标签需要的字段 */
function briefInsight(i: MessageInsight | null) {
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

export async function getThread(scope: Scope, threadId: string) {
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
export async function getThreadSubject(scope: Scope, threadId: string) {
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

export async function listAccountsWithStats(scope: Scope) {
  const rows = await db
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
      inboxUnread: sql<number>`coalesce((
        SELECT sum(f.unread_count) FROM folders f
        WHERE f.account_id = "accounts"."id" AND (f.special_use = '\\Inbox' OR upper(f.path) = 'INBOX')
      ), 0)::int`,
      messageCount: sql<number>`(SELECT count(*) FROM messages mm WHERE mm.account_id = "accounts"."id")::int`,
    })
    .from(accounts)
    .orderBy(asc(accounts.id));
  return rows.filter((r) => inScope(scope, r.id));
}

export async function listFolders(scope: Scope, accountId?: number) {
  const rows = await db
    .select({
      id: folders.id,
      accountId: folders.accountId,
      path: folders.path,
      name: folders.name,
      specialUse: folders.specialUse,
      syncEnabled: folders.syncEnabled,
      totalCount: folders.totalCount,
      unreadCount: folders.unreadCount,
      // 本地已同步的封数，和点进文件夹看到的一致；totalCount 是服务器上的总数
      localCount: sql<number>`(SELECT count(*) FROM messages m WHERE m.folder_id = "folders"."id")::int`,
      lastSyncAt: folders.lastSyncAt,
    })
    .from(folders)
    .where(accountId ? eq(folders.accountId, accountId) : undefined)
    .orderBy(asc(folders.accountId), asc(folders.path));
  return rows.filter((r) => inScope(scope, r.accountId));
}

const OPEN_DRAFT_STATUSES = ['draft', 'rejected', 'queued', 'sending', 'failed'];

export async function getStats(scope: Scope) {
  const list = await listAccountsWithStats(scope);
  const ids = list.map((a) => a.id);
  // 重要未读只排除危险邮件；风险视图同时包含可疑和危险邮件。
  const mode = await securityMode();
  const risky = riskCondSql(mode, 'risky', sql`m.id`, sql`i.phishing`);
  const dangerous = riskCondSql(mode, 'dangerous', sql`m.id`, sql`i.phishing`);
  const [today] = ids.length
    ? (
        await db.execute<{ received_today: string; unread_total: string; important_unread: string }>(sql`
          SELECT count(*) FILTER (WHERE m.date >= date_trunc('day', now()) AND NOT ${isIgnoredSql(sql`m.from_address`)}) AS received_today,
                 count(*) FILTER (WHERE NOT m.seen) AS unread_total,
                 count(*) FILTER (WHERE NOT m.seen AND i.priority = 'high' AND NOT coalesce(${dangerous}, false)) AS important_unread
          FROM messages m JOIN folders f ON f.id = m.folder_id
          LEFT JOIN message_insights i ON i.message_id = m.id
          WHERE m.account_id = ANY(${sql.param(ids)}::int[]) AND (f.special_use = '\\Inbox' OR upper(f.path) = 'INBOX')
        `)
      ).rows
    : [];
  const [views] = ids.length
    ? (
        await db.execute<{ unread: string; starred: string; sent: string; total: string; junk: string; risky: string; risky_unread: string }>(sql`
          SELECT count(*) FILTER (WHERE NOT junk AND NOT m.seen) AS unread,
                 count(*) FILTER (WHERE NOT junk AND m.flagged) AS starred,
                 count(*) FILTER (WHERE f.special_use = '\\Sent') AS sent,
                 count(*) FILTER (WHERE NOT junk) AS total,
                 count(*) FILTER (WHERE junk) AS junk,
                 count(*) FILTER (WHERE NOT junk AND ${risky}) AS risky,
                 count(*) FILTER (WHERE NOT junk AND NOT m.seen AND ${risky}) AS risky_unread
          FROM messages m JOIN folders f ON f.id = m.folder_id
               LEFT JOIN message_insights i ON i.message_id = m.id,
               LATERAL (SELECT coalesce(f.special_use, '') = '\\Junk' AS junk) j
          WHERE m.account_id = ANY(${sql.param(ids)}::int[]) AND coalesce(f.special_use, '') <> '\\Trash'
        `)
      ).rows
    : [];
  // AI 分类的数量，口径和点分类进去的列表一致（全部邮件视图，不含垃圾箱和垃圾邮件；验证码算上垃圾邮件）
  const categories = ids.length
    ? (
        await db.execute<{ category: string; total: number; unread: number }>(sql`
          SELECT i.category, count(*)::int AS total, (count(*) FILTER (WHERE NOT m.seen))::int AS unread
          FROM messages m JOIN folders f ON f.id = m.folder_id
          JOIN message_insights i ON i.message_id = m.id
          WHERE m.account_id = ANY(${sql.param(ids)}::int[]) AND coalesce(f.special_use, '') <> '\\Trash'
            AND (coalesce(f.special_use, '') <> '\\Junk' OR i.category = 'verification')
          GROUP BY i.category
        `)
      ).rows
    : [];
  // 标签的数量，口径同分类
  const labelCounts = ids.length
    ? (
        await db.execute<{ label_id: number; total: number; unread: number }>(sql`
          SELECT ml.label_id, count(*)::int AS total, (count(*) FILTER (WHERE NOT m.seen))::int AS unread
          FROM message_labels ml JOIN messages m ON m.id = ml.message_id JOIN folders f ON f.id = m.folder_id
          WHERE NOT ml.removed AND m.account_id = ANY(${sql.param(ids)}::int[]) AND coalesce(f.special_use, '') NOT IN ('\\Trash', '\\Junk')
          GROUP BY ml.label_id
        `)
      ).rows
    : [];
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
    inboxUnreadTotal: Number(today?.unread_total ?? 0),
    receivedToday: Number(today?.received_today ?? 0),
    importantUnread: Number(today?.important_unread ?? 0),
    followUpsDue: await dueFollowUpCount(ids),
    unreadTotal: Number(views?.unread ?? 0),
    starredTotal: Number(views?.starred ?? 0),
    sentTotal: Number(views?.sent ?? 0),
    junkTotal: Number(views?.junk ?? 0),
    riskyTotal: Number(views?.risky ?? 0),
    riskyUnread: Number(views?.risky_unread ?? 0),
    allTotal: Number(views?.total ?? 0),
    waitingTotal: waiting,
    // 草稿、待发和发送失败的，不含待审批（单独提醒）和已发送
    draftsTotal: draftCount,
    categories: Object.fromEntries(categories.map((c) => [c.category, { total: c.total, unread: c.unread }])),
    labels: Object.fromEntries(labelCounts.map((c) => [c.label_id, { total: c.total, unread: c.unread }])),
  };
}

/** 联系人联想：从收到的邮件发件人和已发送邮件的收件人里按出现次数排序 */
export async function searchContacts(scope: Scope, q: string, limit = 10) {
  const ids = scope.accountIds;
  const pattern = like(q);
  const res = await db.execute<{ name: string | null; alias: string | null; address: string; n: number }>(sql`
    WITH c AS (
      SELECT m.from_name AS name, lower(m.from_address) AS address FROM messages m
      WHERE m.from_address IS NOT NULL AND (${ids === null} OR m.account_id = ANY(${sql.param(ids ?? [])}::int[]))
      UNION ALL
      SELECT r->>'name', lower(r->>'address') FROM messages m
      JOIN folders f ON f.id = m.folder_id AND f.special_use = '\\Sent'
      CROSS JOIN LATERAL jsonb_array_elements(m."to" || m.cc) r
      WHERE (${ids === null} OR m.account_id = ANY(${sql.param(ids ?? [])}::int[]))
    )
    SELECT (array_agg(c.name ORDER BY c.name IS NULL))[1] AS name, c.address, ca.alias, count(*)::int AS n
    FROM c LEFT JOIN contact_aliases ca ON ca.address = c.address
    WHERE c.address ILIKE ${pattern} OR c.name ILIKE ${pattern} OR ca.alias ILIKE ${pattern}
    GROUP BY c.address, ca.alias ORDER BY n DESC LIMIT ${limit}
  `);
  // alias 是用户的备注名，只用于显示；收件人地址仍用 name（对方看到的名字）
  return res.rows.map((r) => ({ name: r.name || undefined, address: r.address, ...(r.alias ? { alias: r.alias } : {}) }));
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
          g.map((t) => sql`(${messages.searchText} ILIKE ${like(t)} OR coalesce(${messageInsights.summary}, '') ILIKE ${like(t)})`),
          sql` OR `,
        )} THEN 1 ELSE 0 END)`,
    );
  const score = groupHits.length ? sql.join(groupHits, sql` + `) : sql`0::int`;
  if (groupHits.length) conds.push(sql`(${score}) > 0`);

  const rows = await db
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
    .limit(limit);
  const risks = await risksFor(rows.map((r) => ({ id: r.id, phishing: r.phishing })));
  return rows.map(({ phishing: _p, ...r }) => ({
    ...r,
    priority: r.priority === 'high' && risks.get(r.id) === 'dangerous' ? 'normal' : r.priority,
  }));
}

export type SearchCandidate = Awaited<ReturnType<typeof searchCandidates>>[number];
