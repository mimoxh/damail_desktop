import { and, arrayContains, eq, gte, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { aiRequests, channels, jobs, settings } from '../db/schema.js';
import { L } from '../i18n/index.js';
import { bus } from '../lib/events.js';
import { appUrl } from './notify.js';
import { TZ, startOfDay } from './reports.js';

const KEY = 'ai_budget';
const limit = z.number().min(0.01).max(1_000_000).nullable();
const schema = z.object({
  daily: limit,
  monthly: limit,
  warningPercent: z.number().int().min(1).max(99),
});
type Config = z.infer<typeof schema>;
const defaults: Config = { daily: null, monthly: null, warningPercent: 80 };
const periods = ['daily', 'monthly'] as const;
type Period = (typeof periods)[number];
type Totals = { start: string; spent: number; missing: number; alerted: number };
type State = { config: Config; daily: Totals; monthly: Totals };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Charge = typeof aiRequests.$inferInsert;

export function budgetWindow(period: Period, now: Date) {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  // 以服务器本地日历为准，跨夏令时的一天不一定是 24 小时。
  const start = period === 'daily' ? startOfDay(now) : new Date(y, m, 1);
  const end = period === 'daily' ? new Date(y, m, d + 1) : new Date(y, m + 1, 1);
  return { start, end };
}

function empty(start: Date): Totals {
  return { start: start.toISOString(), spent: 0, missing: 0, alerted: 0 };
}

function status(state: State | undefined, now: Date) {
  const config = state?.config ?? defaults;
  function usage(period: Period) {
    const { start, end } = budgetWindow(period, now);
    const prev = state?.[period];
    const { spent, missing } = prev?.start === start.toISOString() ? prev : empty(start);
    const max = config[period];
    const reached = max !== null && spent >= max;
    return {
      spent,
      missing,
      reached,
      warning: max !== null && !reached && spent >= Number(((max * config.warningPercent) / 100).toFixed(12)),
      remaining: max === null ? null : Math.max(0, max - spent),
      resetAt: end.toISOString(),
    };
  }
  const daily = usage('daily');
  const monthly = usage('monthly');
  return { config, daily, monthly, timeZone: TZ, paused: daily.reached || monthly.reached };
}

async function read(reader: Pick<typeof db, 'query'>) {
  const row = await reader.query.settings.findFirst({ where: eq(settings.key, KEY) });
  return row?.value as State | undefined;
}

export async function getAiBudget() {
  const state = await read(db);
  const now = new Date();
  // 更换服务器时区时，新周期可能已经有消费。按明细校正，避免第一次调用绕过上限。
  if (state && periods.some((p) => state.config[p] !== null && state[p].start !== budgetWindow(p, now).start.toISOString())) {
    return (await update({ refresh: true })).budget;
  }
  return status(state, now);
}

export class AiBudgetExceeded extends Error {
  constructor() {
    super(L('AI 预算已用尽，继续操作可能产生额外费用。', 'AI budget reached. Continuing may incur additional charges.'));
  }
}

export async function checkAiBudget(confirmed = false) {
  if (confirmed) return false;
  const { paused, config } = await getAiBudget();
  if (paused) throw new AiBudgetExceeded();
  return config.daily !== null || config.monthly !== null;
}

// 配置变动和补算时从明细重建。平时只累计本次费用，避免每封新邮件扫描整个月的请求。
async function recount(tx: Tx, period: Period, now: Date) {
  const { start, end } = budgetWindow(period, now);
  const [r] = await tx
    .select({
      spent: sql<string>`coalesce(sum(cost::numeric), 0)`,
      missing: sql<number>`count(*) filter (where cost is null)::int`,
    })
    .from(aiRequests)
    .where(and(gte(aiRequests.createdAt, start), lt(aiRequests.createdAt, end)));
  return { spent: Number(r!.spent), missing: r!.missing };
}

type Alert = { period: Period; reached: boolean; spent: number; limit: number; percent: number };
async function queueAlert(tx: Tx, alert: Alert) {
  const event = 'ai.budget';
  const targets = await tx
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.enabled, true), arrayContains(channels.events, [event])));
  if (!targets.length) return;
  const period = alert.period === 'daily' ? L('日', 'daily') : L('月', 'monthly');
  const title = alert.reached
    ? L(`AI ${period}预算已用尽，自动分析已暂停`, `AI ${period} budget reached. Automatic analysis paused.`)
    : L(`AI ${period}预算已达到 ${alert.percent}%`, `AI ${period} budget reached ${alert.percent}%`);
  const body = L(`已用 $${alert.spent.toFixed(4)}，上限 $${alert.limit}`, `Spent $${alert.spent.toFixed(4)} of $${alert.limit}`);
  const notice = { event, title, body, url: appUrl('/ai/stats'), data: alert };
  await tx.insert(jobs).values(targets.map(({ id }) => ({ type: 'notify', payload: { channelId: id, notice } })));
}

type Update = { refresh: true } | { charge: Charge } | { config: Config } | { recost: (tx: Tx) => Promise<number> };

/** 锁只覆盖本地记账，不跨模型调用。用量、阈值标记和通知任务一起提交，重启后也不会重复排队。 */
async function update(change: Update) {
  const alerts: Alert[] = [];
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('damail:ai-budget'))`);
    const previous = await read(tx);
    const config = 'config' in change ? change.config : (previous?.config ?? defaults);
    const updated = 'recost' in change ? await change.recost(tx) : 0;
    const now = new Date();
    if ('charge' in change) await tx.insert(aiRequests).values({ ...change.charge, createdAt: now });
    if (!('config' in change) && config.daily === null && config.monthly === null) return { updated, budget: status(previous, now) };
    const state: State = { config, daily: empty(budgetWindow('daily', now).start), monthly: empty(budgetWindow('monthly', now).start) };
    for (const period of periods) {
      const current = state[period];
      const prev = previous?.[period];
      const max = config[period];
      if (prev?.start === current.start) current.alerted = prev.alerted;
      if (max === null) continue;
      if ('refresh' in change && prev?.start === current.start) {
        Object.assign(current, prev);
      } else if ('charge' in change && prev?.start === current.start) {
        current.spent = Number((prev.spent + (change.charge.cost ?? 0)).toFixed(12));
        current.missing = prev.missing + Number(change.charge.cost == null);
      } else {
        Object.assign(current, await recount(tx, period, now));
      }
      const { reached, warning } = status(state, now)[period];
      // 一笔费用跨过两个阈值时，只发更具体的暂停提醒。
      const level = reached ? 2 : warning ? 1 : 0;
      if (level <= current.alerted) continue;
      current.alerted = level;
      const alert = { period, reached, spent: current.spent, limit: max, percent: reached ? 100 : config.warningPercent };
      await queueAlert(tx, alert);
      alerts.push(alert);
    }
    await tx
      .insert(settings)
      .values({ key: KEY, value: state })
      .onConflictDoUpdate({ target: settings.key, set: { value: state, updatedAt: now } });
    return { updated, budget: status(state, now) };
  });
  for (const alert of alerts) bus.publish({ type: 'ai.budget', ...alert });
  return result;
}

export async function saveAiBudget(input: unknown) {
  return (await update({ config: schema.parse(input) })).budget;
}

export async function recordBudgetedRequest(charge: Charge) {
  await update({ charge });
}

export async function recostWithBudget(recost: (tx: Tx) => Promise<number>) {
  return (await update({ recost })).updated;
}
