import { open } from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, inArray, isNull, lt, ne, not, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { folders, messageSecurity, messages, settings, type Message, type MessageInsight, type MessageSecurity } from '../db/schema.js';
import { L } from '../i18n/index.js';
import { errorMessage } from '../lib/db-errors.js';
import { bus } from '../lib/events.js';
import { headerBlock } from '../lib/list-headers.js';
import {
  analyzeSecurity,
  resolveSecurity,
  securityFacts,
  type AiPhishing,
  type AnalyzeInput,
  type ResolvedSecurity,
  type SecurityReport,
  type SecurityVerdict,
} from '../lib/phishing.js';
import {
  compileRules,
  DEFAULT_PACK,
  EMPTY_SETTINGS,
  securitySettingsSchema,
  type CompiledRules,
  type SecurityMode,
  type SecuritySettings,
} from '../lib/phishing-rules.js';
import { stripNul } from '../lib/strip-nul.js';

const HEAD_BYTES = 128 * 1024;
export const SAFE_REPORT: SecurityReport = { verdict: 'safe', score: 0, signals: [], links: [], auth: null };

// ---------------- 规则与设置 ----------------

const SETTINGS_KEY = 'security';
const CACHE_MS = 60_000;
let cached: { rules: CompiledRules; at: number } | null = null;

/** 管理员对内置规则包的覆盖（阈值、单条信号分数、受信任的发件人）；读不出来时按没有覆盖处理 */
export async function getSecuritySettings(reader: Pick<typeof db, 'query'> = db): Promise<SecuritySettings> {
  const row = await reader.query.settings.findFirst({ where: eq(settings.key, SETTINGS_KEY) });
  const parsed = securitySettingsSchema.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : EMPTY_SETTINGS;
}

export async function saveSecuritySettings(input: unknown, operation: 'replace' | 'patch' = 'replace'): Promise<SecuritySettings> {
  const value = await db.transaction(async (tx) => {
    // 首次保存时还没有可锁的设置行。让不同设置页的写入依次读取最新值。
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('damail:security-settings'))`);
    const candidate = operation === 'patch' ? { ...(await getSecuritySettings(tx)), ...z.record(z.string(), z.unknown()).parse(input) } : input;
    const next = securitySettingsSchema.parse(candidate);
    await tx.insert(settings).values({ key: SETTINGS_KEY, value: next })
      .onConflictDoUpdate({ target: settings.key, set: { value: next, updatedAt: new Date() } });
    return next;
  });
  cached = null;
  // 规则变了，风险邮件列表和数量要跟着变：后台按新规则补算
  void backfillSecurity();
  return value;
}

/** 当前生效的规则：内置规则包 + 管理员覆盖。短暂缓存，保存设置时立即失效 */
export async function currentRules(): Promise<CompiledRules> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.rules;
  const rules = compileRules(DEFAULT_PACK, await getSecuritySettings());
  cached = { rules, at: Date.now() };
  return rules;
}

// ---------------- 检测 ----------------

/** 只读原始邮件前 128KB，取出展开折行后的邮件头；文件不存在或没有原始邮件时返回 null */
async function readHeaders(rawPath: string | null): Promise<string | null> {
  if (!rawPath) return null;
  try {
    const file = await open(path.join(config.rawDir, rawPath));
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await file.read(buf, 0, buf.length, 0);
      return headerBlock(buf.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** 只有真正在已发送或草稿箱里的邮件才跳过检测；收件箱里自称自己地址的邮件可能是伪造的，照常检测 */
const isSentOrDraft = (specialUse: string | null | undefined) => specialUse === '\\Sent' || specialUse === '\\Drafts';

async function folderSpecialUses(folderIds: number[]): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>();
  const unique = [...new Set(folderIds)];
  if (!unique.length) return out;
  const rows = await db.select({ id: folders.id, specialUse: folders.specialUse }).from(folders).where(inArray(folders.id, unique));
  for (const r of rows) out.set(r.id, r.specialUse);
  return out;
}

/** 除这封外，以前是否收到过同一发件地址的邮件（跨所有账户查） */
async function isFirstContact(m: Message): Promise<boolean> {
  if (!m.fromAddress) return false;
  const [prior] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(not(eq(messages.id, m.id)), lt(messages.date, m.date), sql`lower(${messages.fromAddress}) = lower(${m.fromAddress})`))
    .limit(1);
  return !prior;
}

async function inputOf(m: Message): Promise<AnalyzeInput> {
  const [headers, firstContact] = await Promise.all([readHeaders(m.rawPath), isFirstContact(m)]);
  return {
    fromName: m.fromName,
    fromAddress: m.fromAddress,
    replyTo: m.replyTo,
    subject: m.subject,
    textBody: m.textBody,
    htmlBody: m.htmlBody,
    attachments: m.attachments,
    headers,
    firstContact,
  };
}

/** 截断预览的版本带 :t 后缀，补齐完整正文后必然重算，且并发的预览计算不能覆盖完整结果 */
const versionFor = (m: Pick<Message, 'truncated'>, rules: CompiledRules) =>
  m.truncated ? `${rules.fingerprint}:t` : rules.fingerprint;

function safeRow(messageId: number, version: string): MessageSecurity {
  return { messageId, ...SAFE_REPORT, version, createdAt: new Date() };
}

function isPgError(err: unknown, code: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; cause?: unknown };
  if (e.code === code) return true;
  return e.cause ? isPgError(e.cause, code) : false;
}

/**
 * 检测出错（遇到解析不了的邮件）时按安全处理并记日志：安全检测是附加功能，不能因为它让收信、分析、通知整条流程失败。
 * 照常写入当前指纹，补算不会卡在同一封邮件上反复重试；规则更新后会再算一次
 */
async function analyzeSafely(m: Message, rules: CompiledRules): Promise<SecurityReport> {
  try {
    return analyzeSecurity(await inputOf(m), rules);
  } catch (err) {
    console.warn(`[security] 邮件 ${m.id} 检测失败，按安全处理`, errorMessage(err));
    return SAFE_REPORT;
  }
}

async function computeAndSave(m: Message, sentOrDraft: boolean, rules: CompiledRules): Promise<MessageSecurity | null> {
  // 已发送和草稿箱里的邮件不做钓鱼分析，直接视为安全
  const report: SecurityReport = sentOrDraft ? SAFE_REPORT : await analyzeSafely(m, rules);
  const clean = stripNul(report);
  const version = versionFor(m, rules);
  const values = {
    verdict: clean.verdict,
    score: clean.score,
    signals: clean.signals,
    links: clean.links,
    auth: clean.auth,
    version,
    createdAt: new Date(),
  };
  try {
    const [row] = await db
      .insert(messageSecurity)
      .values({ messageId: m.id, ...values })
      .onConflictDoUpdate({
        target: messageSecurity.messageId,
        set: values,
        ...(m.truncated ? { setWhere: ne(messageSecurity.version, rules.fingerprint) } : {}),
      })
      .returning();
    if (row) return row;
    // 截断预览计算撞上了已经落库的完整版结果：保留完整版，读回返回
    const [existing] = await db.select().from(messageSecurity).where(eq(messageSecurity.messageId, m.id));
    return existing ?? safeRow(m.id, version);
  } catch (err) {
    // 查出来和写入之间邮件被删了（外键冲突）：直接跳过
    if (isPgError(err, '23503')) return null;
    throw err;
  }
}

/** 已有按当前规则算出的检测记录就直接返回，否则当场计算并写入 */
export async function ensureSecurity(m: Message): Promise<MessageSecurity> {
  const rules = await currentRules();
  const expected = versionFor(m, rules);
  const [existing] = await db.select().from(messageSecurity).where(eq(messageSecurity.messageId, m.id));
  if (existing && existing.version === expected) return existing;
  const folder = await db.query.folders.findFirst({ columns: { specialUse: true }, where: eq(folders.id, m.folderId) });
  return (await computeAndSave(m, isSentOrDraft(folder?.specialUse), rules)) ?? safeRow(m.id, expected);
}

/**
 * 安全检测选了 AI 时，交给邮件分析一起判断的事实（认证、真实链接域名等）。
 * 只用规则、已发送 / 草稿箱、受信任的发件人返回 null，这时邮件分析不做钓鱼判断
 */
export async function aiSecurityFacts(m: Message): Promise<string | null> {
  const rules = await currentRules();
  if (rules.mode === 'rules') return null;
  const folder = await db.query.folders.findFirst({ columns: { specialUse: true }, where: eq(folders.id, m.folderId) });
  if (isSentOrDraft(folder?.specialUse)) return null;
  try {
    return securityFacts(await inputOf(m), rules);
  } catch (err) {
    // 拿不到事实就不让 AI 判断钓鱼，邮件分析照常进行
    console.warn(`[security] 邮件 ${m.id} 整理安全事实失败`, errorMessage(err));
    return null;
  }
}

/** 按当前的检测方式，把规则结果和 AI 判断合成最终结果 */
export async function resolveFor(report: SecurityReport, phishing: AiPhishing | null | undefined): Promise<ResolvedSecurity> {
  return resolveSecurity(report, phishing, (await currentRules()).mode);
}

/** 批量取邮件的规则检测结果；缺失或规则变过的当场补算，单封失败时退回安全结果，不阻断打开邮件 */
async function ruleResultsFor(list: Message[], rules: CompiledRules): Promise<Map<number, MessageSecurity>> {
  const out = new Map<number, MessageSecurity>();
  if (!list.length) return out;
  const rows = await db
    .select()
    .from(messageSecurity)
    .where(
      inArray(
        messageSecurity.messageId,
        list.map((m) => m.id),
      ),
    );
  for (const r of rows) out.set(r.messageId, r);
  const stale = list.filter((m) => out.get(m.id)?.version !== versionFor(m, rules));
  if (stale.length) {
    const specialUses = await folderSpecialUses(stale.map((m) => m.folderId));
    for (const m of stale) {
      try {
        const saved = await computeAndSave(m, isSentOrDraft(specialUses.get(m.folderId)), rules);
        out.set(m.id, saved ?? safeRow(m.id, versionFor(m, rules)));
      } catch (err) {
        console.warn(`[security] 邮件 ${m.id} 计算或保存安全检测失败，按安全处理`, errorMessage(err));
        out.set(m.id, safeRow(m.id, versionFor(m, rules)));
      }
    }
  }
  return out;
}

/** 批量取邮件的最终安全检测结果（规则结果按检测方式合并 AI 判断）；异常时按安全兜底 */
export async function securityFor(list: { m: Message; insight: Pick<MessageInsight, 'phishing'> | null }[]): Promise<Map<number, ResolvedSecurity>> {
  const out = new Map<number, ResolvedSecurity>();
  if (!list.length) return out;
  try {
    const rules = await currentRules();
    const rows = await ruleResultsFor(
      list.map((r) => r.m),
      rules,
    );
    for (const { m, insight } of list) {
      const row = rows.get(m.id) ?? safeRow(m.id, versionFor(m, rules));
      out.set(m.id, resolveSecurity(row, insight?.phishing, rules.mode));
    }
  } catch (err) {
    console.warn('[security] 批量获取安全检测失败，按安全处理', errorMessage(err));
    for (const { m } of list) out.set(m.id, { ...SAFE_REPORT, source: 'rules' });
  }
  return out;
}

/**
 * 危险邮件展示核实提醒并隐藏敏感操作。可疑邮件保留用户原有的分类、待办和提醒。
 */
export function guardInsight<T extends Pick<MessageInsight, 'priority' | 'needsReply' | 'extracted'>>(insight: T, verdict: SecurityVerdict): T;
export function guardInsight<T extends Pick<MessageInsight, 'priority' | 'needsReply' | 'extracted'>>(insight: T | null, verdict: SecurityVerdict): T | null;
export function guardInsight<T extends Pick<MessageInsight, 'priority' | 'needsReply' | 'extracted'>>(
  insight: T | null,
  verdict: SecurityVerdict,
): T | null {
  if (!insight || verdict !== 'dangerous') return insight;
  return {
    ...insight,
    priority: insight.priority === 'high' ? 'normal' : insight.priority,
    needsReply: false,
    extracted: {
      ...insight.extracted,
      codes: [],
      actionItems: [L('不要点击邮件里的链接，自己打开官网登录核实', "Don't click links in this email; sign in through the official website yourself")],
    },
  };
}

// ---------------- 列表、搜索和统计 ----------------

export async function securityMode(): Promise<SecurityMode> {
  return (await currentRules()).mode;
}

export type RiskFilter = 'risky' | 'dangerous' | 'suspicious';

/**
 * SQL：按检测方式算出的最终等级（safe / suspicious / dangerous，没检测过是 NULL），和 resolveSecurity 的口径一致。
 * messageId、phishing 是外层查询里邮件 id 和 message_insights.phishing 的列
 */
export function riskVerdictSql(
  mode: SecurityMode,
  messageId: SQL,
  phishing: SQL,
  // 规则结果：默认按邮件 id 子查询；扫全表的统计改成传 LEFT JOIN 出来的列，不用每行查一次
  rules: SQL = sql`(SELECT ms.verdict FROM message_security ms WHERE ms.message_id = ${messageId})`,
): SQL {
  const ai = sql`(${phishing}->>'verdict')`;
  if (mode === 'rules') return rules;
  if (mode === 'ai') return sql`coalesce(${ai}, ${rules})`;
  return sql`(CASE ${rules}
    WHEN 'dangerous' THEN 'dangerous'
    WHEN 'suspicious' THEN CASE WHEN ${ai} = 'dangerous' THEN 'dangerous' ELSE 'suspicious' END
    ELSE CASE WHEN ${ai} IN ('suspicious', 'dangerous') THEN 'suspicious' ELSE coalesce(${rules}, ${ai}) END END)`;
}

export function riskCondSql(mode: SecurityMode, filter: RiskFilter, messageId: SQL, phishing: SQL, rules?: SQL): SQL {
  const verdict = riskVerdictSql(mode, messageId, phishing, rules);
  return filter === 'risky' ? sql`${verdict} IN ('suspicious', 'dangerous')` : sql`${verdict} = ${filter}`;
}

/** 列表行用的风险等级：只读已有的检测结果（不当场计算），safe 和没检测过的不返回 */
export async function risksFor(list: { id: number; phishing: MessageInsight['phishing'] | null | undefined }[]): Promise<Map<number, SecurityVerdict>> {
  const out = new Map<number, SecurityVerdict>();
  if (!list.length) return out;
  const [rows, mode] = await Promise.all([
    db
      .select()
      .from(messageSecurity)
      .where(
        inArray(
          messageSecurity.messageId,
          list.map((x) => x.id),
        ),
      ),
    securityMode(),
  ]);
  const byId = new Map(rows.map((r) => [r.messageId, r]));
  for (const x of list) {
    const row = byId.get(x.id);
    if (!row && (mode === 'rules' || !x.phishing)) continue;
    const verdict = resolveSecurity(row ?? SAFE_REPORT, x.phishing, mode).verdict;
    if (verdict !== 'safe') out.set(x.id, verdict);
  }
  return out;
}

// ---------------- 补算 ----------------

const BACKFILL_BATCH = 200;
let backfilling: Promise<void> | null = null;
let backfillAgain = false;

/**
 * 给没检测过、或规则变过的邮件补算规则检测（不调用 AI），让风险邮件列表和数量完整。
 * 启动时和保存设置后各跑一次；正在跑时再次调用，跑完再从头来一遍
 */
export function backfillSecurity(): Promise<void> {
  if (backfilling) {
    backfillAgain = true;
    return backfilling;
  }
  backfilling = (async () => {
    let total = 0;
    const affected = new Map<number, number>();
    try {
      do {
        backfillAgain = false;
        const res = await backfillOnce();
        total += res.updated;
        for (const [accountId, folderId] of res.affected) if (!affected.has(accountId)) affected.set(accountId, folderId);
      } while (backfillAgain);
      if (total) {
        console.log(`[security] 补算了 ${total} 封邮件的安全检测`);
        for (const [accountId, folderId] of affected) bus.publish({ type: 'messages.updated', accountId, folderId });
      }
    } catch (err) {
      console.warn('[security] 补算安全检测失败', errorMessage(err));
    } finally {
      backfilling = null;
    }
  })();
  return backfilling;
}

async function backfillOnce(): Promise<{ updated: number; affected: Map<number, number> }> {
  let updated = 0;
  const affected = new Map<number, number>();
  let cursor: { date: Date; id: number } | null = null;
  for (;;) {
    const rules = await currentRules();
    const expectedVersion = sql`CASE WHEN ${messages.truncated} THEN ${`${rules.fingerprint}:t`} ELSE ${rules.fingerprint} END`;
    const rows: Array<{ m: Message; folderSpecialUse: string | null }> = await db
      .select({ m: messages, folderSpecialUse: folders.specialUse })
      .from(messages)
      .innerJoin(folders, eq(folders.id, messages.folderId))
      .leftJoin(messageSecurity, eq(messageSecurity.messageId, messages.id))
      .where(
        and(
          sql`coalesce(${folders.specialUse}, '') <> '\\Trash'`,
          or(isNull(messageSecurity.messageId), ne(messageSecurity.version, expectedVersion)),
          cursor ? sql`(${messages.date}, ${messages.id}) < (${cursor.date.toISOString()}::timestamptz, ${cursor.id})` : undefined,
        ),
      )
      .orderBy(desc(messages.date), desc(messages.id))
      .limit(BACKFILL_BATCH);
    if (!rows.length) return { updated, affected };
    const last = rows[rows.length - 1]!.m;
    cursor = { date: last.date, id: last.id };
    for (const { m, folderSpecialUse } of rows) {
      try {
        const saved = await computeAndSave(m, isSentOrDraft(folderSpecialUse), rules);
        if (saved) {
          updated++;
          if (!affected.has(m.accountId)) affected.set(m.accountId, m.folderId);
        }
      } catch (err) {
        console.warn(`[security] 补算邮件 ${m.id} 失败，已跳过`, errorMessage(err));
      }
    }
    // 让出事件循环，别挡住请求
    await new Promise((r) => setImmediate(r));
  }
}
