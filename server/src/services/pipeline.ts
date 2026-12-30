import { and, arrayOverlaps, desc, eq, inArray, isNull, not, sql } from 'drizzle-orm';
import type { AuthContext } from '../auth/index.js';
import { db } from '../db/index.js';
import {
  accounts,
  channels,
  folders,
  jobs,
  messageInsights,
  messageLabels,
  messages,
  rules,
  type Message,
  type MessageInsight,
  type Rule,
} from '../db/schema.js';
import { L } from '../i18n/index.js';
import { errorMessage } from '../lib/db-errors.js';
import { audit } from '../lib/audit.js';
import { bus } from '../lib/events.js';
import { moveMessages, setFlags } from './actions.js';
import { classifyMessage, getAiConfig, categoryLabel } from './ai.js';
import { AiBudgetExceeded } from './ai-budget.js';
import { isIgnoredSender, isIgnoredSql } from './contacts.js';
import { createDraft, ownAddresses, submitDraft, updateDraft } from './drafts.js';
import { DeferredError, enqueue, registerJob, RetryableError } from './jobs.js';
import { appUrl, notifyChannel, type EventName, type Notice } from './notify.js';
import { listRules, ruleMatches } from './rules.js';
import { allLabelIds, applyAiLabels, messageLabelIds, promptLabels } from './labels.js';
import { aiSecurityFacts, ensureSecurity, guardInsight, resolveFor, SAFE_REPORT } from './security.js';
import type { ResolvedSecurity, SecurityReport, SecurityVerdict } from '../lib/phishing.js';

const ALL = { accountIds: null };

/** mailbox 是收到这封邮件的邮箱地址：接了多个邮箱时，靠它分辨是哪个邮箱收到的 */
function messageNotice(m: Message, insight: MessageInsight | null, event: EventName, mailbox: string | undefined, security?: SecurityVerdict): Notice {
  const from = m.fromName || m.fromAddress || L('未知发件人', 'Unknown sender');
  const code = insight?.extracted.codes[0];
  const lines = [insight?.summary || m.snippet];
  if (mailbox) lines.unshift(L(`收件邮箱：${mailbox}`, `Mailbox: ${mailbox}`));
  if (code) lines.unshift(L(`验证码：${code}`, `Code: ${code}`));
  if (security && security !== 'safe') lines.unshift(L('⚠️ 疑似钓鱼邮件，不要点击其中的链接', '⚠️ Suspected phishing — do not click its links'));
  if (insight?.extracted.dueDate) lines.push(L(`截止：${insight.extracted.dueDate}`, `Due: ${insight.extracted.dueDate}`));
  return {
    event,
    title:
      event === 'message.verification' && code
        ? L(`验证码 ${code}（${from}）`, `Code ${code} (${from})`)
        : `${from}${L('：', ': ')}${m.subject || L('(无主题)', '(no subject)')}`,
    body: lines.filter(Boolean).join('\n'),
    url: appUrl(`/mail?thread=${encodeURIComponent(m.threadId)}`),
    copy: code,
    data: {
      messageId: m.id,
      threadId: m.threadId,
      accountId: m.accountId,
      mailbox,
      from: { name: m.fromName, address: m.fromAddress },
      subject: m.subject,
      date: m.date.toISOString(),
      ...(insight
        ? {
            category: insight.category,
            categoryLabel: categoryLabel(insight.category),
            priority: insight.priority,
            summary: insight.summary,
            needsReply: insight.needsReply && !insight.replyDismissedAt,
            extracted: insight.extracted,
          }
        : {}),
    },
  };
}

export async function saveInsight(
  messageId: number,
  insight: Omit<MessageInsight, 'messageId' | 'createdAt' | 'replyDismissedAt'>,
  opts?: { initialReplyDismissedAt?: Date | null },
) {
  // 只更新 AI 分析产生的字段；replyDismissedAt 是用户显式操作，重新分析（onConflictDoUpdate）绝不覆盖。
  // 只有从同邮件副本首次复用分析结果时，才在初次插入时继承源副本的 replyDismissedAt。
  const fields = {
    category: insight.category,
    priority: insight.priority,
    summary: insight.summary,
    needsReply: insight.needsReply,
    extracted: insight.extracted,
    phishing: insight.phishing,
    model: insight.model,
  };
  const [row] = await db
    .insert(messageInsights)
    .values({ messageId, ...fields, ...(opts?.initialReplyDismissedAt ? { replyDismissedAt: opts.initialReplyDismissedAt } : {}) })
    .onConflictDoUpdate({ target: messageInsights.messageId, set: { ...fields, createdAt: new Date() } })
    .returning();
  return row!;
}

/**
 * 同一封邮件收到多个邮箱时，每个邮箱各有一份副本。按 Message-ID 找其他副本，发件人和主题也要一致，
 * 免得伪造的 Message-ID 拿到别的邮件的分析结果
 */
async function copiesOf(m: Message): Promise<number[]> {
  if (!m.messageId) return [];
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.messageId, m.messageId),
        not(eq(messages.id, m.id)),
        sql`lower(coalesce(${messages.fromAddress}, '')) = lower(${m.fromAddress ?? ''})`,
        eq(messages.subject, m.subject),
      ),
    );
  return rows.map((r) => r.id);
}

/** 副本已有的分析结果（取最新的一份）和它上面 AI 打的标签；AI 钓鱼判断按单封邮件算，不跨副本复用 */
async function copiedInsight(copies: number[]) {
  if (!copies.length) return null;
  const [src] = await db.select().from(messageInsights).where(inArray(messageInsights.messageId, copies)).orderBy(desc(messageInsights.createdAt)).limit(1);
  if (!src) return null;
  const labels = await db
    .select({ labelId: messageLabels.labelId })
    .from(messageLabels)
    .where(and(eq(messageLabels.messageId, src.messageId), eq(messageLabels.source, 'ai'), eq(messageLabels.removed, false)));
  const { messageId, createdAt: _, phishing: __, replyDismissedAt, ...insight } = src;
  return { from: messageId, insight: { ...insight, phishing: null }, replyDismissedAt, labelIds: labels.map((l) => l.labelId) };
}

/** 已经为某个副本推送过的渠道：一个渠道对同一封邮件只推送一次 */
async function notifiedForCopies(copies: number[]): Promise<number[]> {
  if (!copies.length) return [];
  const done = await db
    .select({ result: jobs.result })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, 'process_message'),
        eq(jobs.status, 'done'),
        sql`(${jobs.payload}->>'messageId')::bigint IN (${sql.join(
          copies.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      ),
    );
  const ids = done.flatMap((j) => ((j.result as { notified?: number[] } | null)?.notified ?? []).map(Number));
  for (const id of copies) ids.push(...(inflightNotified.get(id) ?? []));
  return ids;
}

/**
 * 同一封邮件的副本串行处理：后到的那份等前一份分析完，直接复用结果，不再调用 AI。
 * inflightNotified 记下刚推送过、任务结果还没写进 jobs 表的渠道
 */
const copyLocks = new Map<string, Promise<void>>();
const inflightNotified = new Map<number, number[]>();

async function serialized<T>(key: string | null, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn();
  const prev = copyLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = prev.then(() => new Promise<void>((r) => (release = r)));
  copyLocks.set(key, mine);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (copyLocks.get(key) === mine) copyLocks.delete(key);
  }
}

/** 判断发件地址是否属于任一已接入账户（主邮箱或发件别名），用于防止 ai_reply 循环起草 */
export async function isOwnSender(address: string | null | undefined): Promise<boolean> {
  const lower = address?.trim().toLowerCase();
  if (!lower) return false;
  const rows = await db.select({ email: accounts.email, aliases: accounts.aliases }).from(accounts);
  return rows.some((acc) => ownAddresses(acc).includes(lower));
}

/** 规则动作：先执行不改变位置的动作，最后再移动，避免邮件被移走后后续动作找不到它 */
async function runActions(
  rule: Rule,
  m: Message,
  insight: MessageInsight | null,
  notified: Set<number>,
  mailbox: string | undefined,
  security?: SecurityVerdict,
) {
  const done: string[] = [];
  const auth: AuthContext = { kind: 'session', userId: 0, scopes: [], scope: ALL, actor: `rule:${rule.id}` };
  const ordered = [...rule.actions].sort(
    (a, b) => Number(['archive', 'trash', 'junk', 'move'].includes(a.type)) - Number(['archive', 'trash', 'junk', 'move'].includes(b.type)),
  );
  for (const a of ordered) {
    try {
      switch (a.type) {
        case 'mark_read':
          await setFlags(ALL, [m.id], { seen: true });
          break;
        case 'star':
          await setFlags(ALL, [m.id], { flagged: true });
          break;
        case 'notify':
          if (a.channelId && !notified.has(a.channelId)) {
            // 停用的渠道不排任务，也就不会留下推送记录
            const ch = await db.query.channels.findFirst({ columns: { enabled: true }, where: eq(channels.id, a.channelId) });
            if (ch && !ch.enabled) {
              done.push('notify:跳过(渠道已停用)');
              continue;
            }
            notified.add(a.channelId);
            const notice = messageNotice(m, insight, 'message.received', mailbox, security);
            await notifyChannel(a.channelId, { ...notice, event: 'rule.matched', data: { ...notice.data, rule: { id: rule.id, name: rule.name } } });
          }
          break;
        case 'ai_reply': {
          // AI 起草的回复只进入待审批，绝不自动发出；自己账户（含发件别名）的来信不起草，避免互相回复形成循环
          if (await isOwnSender(m.fromAddress)) {
            done.push('ai_reply:跳过(来自自己的账户)');
            continue;
          }
          const { draftReplyBody } = await import('./ai.js');
          const body = await draftReplyBody(m, a.instruction ?? '');
          const d = await createDraft(auth, { mode: 'reply', sourceMessageId: m.id, body }, 'rule');
          await updateDraft(auth, d.id, { note: L(`规则「${rule.name}」自动起草`, `Rule "${rule.name}" drafted`) });
          await submitDraft(auth, d.id);
          break;
        }
        case 'archive':
        case 'trash':
        case 'junk':
          await moveMessages(ALL, [m.id], a.type);
          break;
        case 'move':
          await moveMessages(ALL, [m.id], { folderId: a.folderId! });
          break;
      }
      done.push(a.type);
    } catch (err) {
      done.push(`${a.type}:失败(${errorMessage(err)})`);
    }
  }
  return done;
}

registerJob(
  'process_message',
  async (payload, ctx) => {
    const messageId = Number(payload.messageId);
    const m = await db.query.messages.findFirst({ where: eq(messages.id, messageId) });
    if (!m) return { skipped: '邮件已不存在' };
    const progress = { acted: false };
    return serialized(m.messageId, () => processMessage(m, payload, ctx.lastAttempt, progress)).catch((err) => {
      // 数据库断开的任务默认会重试，但规则、推送已经执行过就不能重来：会重复推送、重复起草回复
      throw progress.acted ? new Error(errorMessage(err)) : err;
    });
  },
  3,
);

async function processMessage(m: Message, payload: Record<string, unknown>, lastAttempt: boolean, progress: { acted: boolean }) {
  const result: Record<string, unknown> = {};
  const copies = await copiesOf(m);

  // 0. 钓鱼与安全规则检测（先于 AI 分析）。任何安全检测异常只记日志并按安全兜底，不阻断 AI 分析、规则与通知
  let ruleSecurity: SecurityReport = SAFE_REPORT;
  try {
    ruleSecurity = await ensureSecurity(m);
  } catch (err) {
    console.warn(`[security] 邮件 ${m.id} 流水线安全检测失败，按安全处理`, errorMessage(err));
  }

  // 1. AI 分析（入库保留原始摘要，读取、规则和通知时按当前安全等级实时降级，避免误报后不可恢复）
  let insight = (await db.query.messageInsights.findFirst({ where: eq(messageInsights.messageId, m.id) })) ?? null;
  const ai = await getAiConfig();
  // 自动分析看开关和范围；补做（analyzeOnly）和重新分析是手动发起的，只要求 AI 启用
  const auto = ai.analysisEnabled && (!ai.accountIds || ai.accountIds.includes(m.accountId));
  // 忽略名单里的发件人一律不送给 AI，手动重新分析也一样
  const ignored = await isIgnoredSender(m.fromAddress);
  if (ignored) result.ai = '发件人在忽略名单里';
  const aiApplies = ai.enabled && !ignored && (auto || !!payload.analyzeOnly || !!payload.reanalyze);
  // 其他邮箱里的副本已经分析过，直接复用，不再调用 AI（重新分析除外）
  const copied = !insight && !payload.reanalyze && aiApplies ? await copiedInsight(copies) : null;
  if (copied) {
    insight = await saveInsight(m.id, copied.insight, { initialReplyDismissedAt: copied.replyDismissedAt });
    await applyAiLabels(m.id, copied.labelIds);
    result.category = insight.category;
    result.copiedFrom = copied.from;
    bus.publish({ type: 'messages.updated', accountId: m.accountId, folderId: m.folderId });
  } else if ((!insight || payload.reanalyze) && aiApplies) {
    try {
      let facts: string | null = null;
      try {
        facts = await aiSecurityFacts(m);
      } catch (err) {
        console.warn(`[security] 邮件 ${m.id} 获取 AI 安全事实失败`, errorMessage(err));
      }
      const budgetConfirmed = payload.analyzeOnly === true && payload.budgetConfirmed === true;
      const out = await classifyMessage(m, { ...ai, budgetConfirmed }, await promptLabels(), { securityFacts: facts });
      insight = await saveInsight(m.id, out.insight);
      await applyAiLabels(m.id, out.labelIds);
      result.category = insight.category;
      if (out.labelIds.length) result.labels = out.labelIds;
      bus.publish({ type: 'messages.updated', accountId: m.accountId, folderId: m.folderId });
      // 重新分析时，已有分析结果的副本一起更新（保留各自独立的 phishing 判断和 replyDismissedAt 状态），免得各邮箱看到的不一样
      if (payload.reanalyze && copies.length) {
        const { messageId: _, createdAt: __, phishing: ___, replyDismissedAt: ____, ...fresh } = insight;
        const synced = await db
          .select({ id: messages.id, accountId: messages.accountId, folderId: messages.folderId, phishing: messageInsights.phishing })
          .from(messages)
          .innerJoin(messageInsights, eq(messageInsights.messageId, messages.id))
          .where(inArray(messages.id, copies));
        for (const c of synced) {
          await saveInsight(c.id, { ...fresh, phishing: c.phishing });
          await applyAiLabels(c.id, out.labelIds);
          bus.publish({ type: 'messages.updated', accountId: c.accountId, folderId: c.folderId });
        }
        if (synced.length) result.syncedCopies = synced.map((c) => c.id);
      }
    } catch (err) {
      // 可重试的错误先重试；最后一次仍失败就跳过 AI，规则和通知照常执行。
      // AI 排队已满这类「暂时没空」的错误总是交给任务队列推迟，不算失败
      if (err instanceof DeferredError || (err instanceof RetryableError && !lastAttempt)) throw err;
      if (err instanceof AiBudgetExceeded) result.ai = 'budget_paused';
      else result.aiError = errorMessage(err);
    }
  }
  let security: ResolvedSecurity = { ...SAFE_REPORT, source: 'rules' };
  try {
    security = await resolveFor(ruleSecurity, insight?.phishing);
  } catch (err) {
    console.warn(`[security] 邮件 ${m.id} 合并安全等级失败，按安全处理`, errorMessage(err));
  }
  if (security.verdict !== 'safe') result.security = security.verdict;
  if (security.verdict !== 'safe' || security.source !== 'rules') result.securitySource = security.source;
  if (insight) insight = guardInsight(insight, security.verdict);
  if (payload.analyzeOnly) return result;

  // 垃圾邮件里的新邮件只为了不漏掉验证码：不执行规则，也只推送验证码，免得垃圾邮件触发动作、刷屏
  const junk = await inJunk(m.folderId);

  // 2. 规则：移动、标记这些动作每个邮箱的副本各自执行；推送按渠道去重，同一封邮件只推一次
  const notified = new Set<number>(await notifiedForCopies(copies));
  const already = new Set(notified);
  const matched: string[] = [];
  const [labelIds, knownLabels, acc] = await Promise.all([
    messageLabelIds(m.id),
    allLabelIds(),
    db.query.accounts.findFirst({ columns: { email: true }, where: eq(accounts.id, m.accountId) }),
  ]);
  const mailbox = acc?.email;
  for (const rule of junk ? [] : (await listRules()).filter((r) => r.enabled)) {
    if (!ruleMatches(rule, { message: m, insight, labelIds, knownLabels })) continue;
    progress.acted = true;
    const actions = await runActions(rule, m, insight, notified, mailbox, security.verdict);
    matched.push(`${rule.name}: ${actions.join(', ')}`);
    await db
      .update(rules)
      .set({ matchCount: sql`${rules.matchCount} + 1`, lastMatchedAt: new Date() })
      .where(eq(rules.id, rule.id));
    audit(`rule:${rule.id}`, 'rule.matched', { accountId: m.accountId, target: `message:${m.id}`, detail: { actions } });
    if (rule.stopProcessing) break;
  }
  if (matched.length) result.rules = matched;

  // 3. 订阅了事件的渠道：每个渠道只推送一次，取最具体的事件；危险邮件不推送重要提醒和验证码
  const dangerous = security.verdict === 'dangerous';
  const events: EventName[] = junk ? [] : ['message.received'];
  if (!junk && !dangerous && insight?.priority === 'high') events.unshift('message.important');
  if (!dangerous && insight?.extracted.codes.length) events.unshift('message.verification');
  const subscribed = events.length
    ? await db
        .select({ id: channels.id, events: channels.events })
        .from(channels)
        .where(and(eq(channels.enabled, true), arrayOverlaps(channels.events, events)))
    : [];
  for (const ch of subscribed) {
    if (notified.has(ch.id)) continue;
    const event = events.find((e) => ch.events.includes(e))!;
    notified.add(ch.id);
    progress.acted = true;
    await notifyChannel(ch.id, messageNotice(m, insight, event, mailbox, security.verdict));
  }
  const sent = [...notified].filter((id) => !already.has(id));
  if (sent.length) {
    result.notified = sent;
    // 任务结果写进 jobs 表之前，后面的副本靠这里知道已经推送过；过一会儿 jobs 表里就有了
    inflightNotified.set(m.id, sent);
    setTimeout(() => inflightNotified.delete(m.id), 60_000).unref();
  }
  if (already.size) result.notifiedByCopy = [...already];
  return result;
}

async function inJunk(folderId: number) {
  const f = await db.query.folders.findFirst({ columns: { specialUse: true }, where: eq(folders.id, folderId) });
  return f?.specialUse === '\\Junk';
}

/** 桌面通知和自动化使用相同的时间窗口，移回收件箱的旧邮件不触发。 */
export const isRecentMessage = (date: Date) => Date.now() - date.getTime() <= 3 * 86400_000;

/** 同步到新邮件时调用，只处理收件箱和垃圾邮件里的近期邮件。 */
export async function onNewMessage(messageId: number, date: Date) {
  if (!isRecentMessage(date)) return;
  await enqueue('process_message', { messageId });
}

/** 对最近的收件箱邮件补做 AI 分析（不执行规则、不推送） */
const IN_INBOX = sql`(${folders.specialUse} = '\\Inbox' OR upper(${folders.path}) = 'INBOX')`;

export async function backfillInsights(limit: number, accountIds?: number[], budgetConfirmed = false) {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(folders, eq(folders.id, messages.folderId))
    .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
    .where(
      and(
        isNull(messageInsights.messageId),
        IN_INBOX,
        not(isIgnoredSql(sql`${messages.fromAddress}`)),
        accountIds?.length ? inArray(messages.accountId, accountIds) : undefined,
      ),
    )
    .orderBy(desc(messages.date))
    .limit(Math.min(limit, 1000));
  for (const r of rows) await enqueue('process_message', { messageId: r.id, analyzeOnly: true, budgetConfirmed });
  return { queued: rows.length };
}

/** 自动分析进度：各邮箱收件箱已分析 / 总数、近 24 小时分析了多少、队列里还有多少 */
export async function analysisStatus() {
  const n = sql<number>`count(*)::int`;
  const [byAccount, [recent], [queue]] = await Promise.all([
    db
      .select({ accountId: messages.accountId, inbox: n, analyzed: sql<number>`count(${messageInsights.messageId})::int` })
      .from(messages)
      .innerJoin(folders, eq(folders.id, messages.folderId))
      .leftJoin(messageInsights, eq(messageInsights.messageId, messages.id))
      // 忽略名单里的发件人不分析，也不算进待分析总数
      .where(and(IN_INBOX, not(isIgnoredSql(sql`${messages.fromAddress}`))))
      .groupBy(messages.accountId),
    db
      .select({ n })
      .from(messageInsights)
      .where(sql`${messageInsights.createdAt} > now() - interval '24 hours'`),
    db
      .select({ n })
      .from(jobs)
      .where(and(eq(jobs.type, 'process_message'), inArray(jobs.status, ['queued', 'running']))),
  ]);
  return { accounts: byAccount, last24h: recent?.n ?? 0, queued: queue?.n ?? 0 };
}
