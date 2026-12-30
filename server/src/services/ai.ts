import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { eq, sql } from 'drizzle-orm';
import OpenAI from 'openai';
import { z } from 'zod';
import { db } from '../db/index.js';
import { accounts, settings, type Extracted, type Message } from '../db/schema.js';
import type { AiPhishing } from '../lib/phishing.js';
import { decryptSecret, encryptSecret, stableUuid } from '../lib/crypto.js';
import { truncateCodePoints } from '../lib/strip-nul.js';
import { setAnthropicUsage, setOpenAIResponsesUsage, setOpenAIUsage, trackAi, type AiPurpose } from './ai-usage.js';
import { ActionError } from './actions.js';
import { RetryableError } from './jobs.js';
import { parseRetryAfter, RateLimitError } from './ai-limit.js';
import { getSystemLocale, L, t } from '../i18n/index.js';
import { CATEGORIES, categoryLines, categoryName, prompt } from './catalog.js';
import { TZ } from './reports.js';

export { CATEGORIES } from './catalog.js';

/** 分类的名字（按当前语言，来自 categories 表）；没有分析过的显示「未分析」 */
export const categoryLabel = (c: string | null | undefined) => (c ? categoryName(c) : t().ai.unanalyzed);

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export const AI_PROVIDERS = ['anthropic', 'openai', 'openai-responses'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

/** 模型单价，美元 / 百万 tokens；缓存单价为空时按输入单价算 */
export type ModelPrice = { input: number; output: number; cacheRead?: number | null; cacheWrite?: number | null };

/** 一个模型服务渠道：服务商 + 接口地址 + Key + 自定义请求头 + 这个渠道上可用的模型 */
export type AiChannel = {
  id: string;
  name: string;
  provider: AiProvider;
  baseUrl: string | null;
  apiKey: string | null;
  // 发往上游模型接口时附带的自定义 HTTP 请求头；数据库里整体加密保存
  headers: Record<string, string>;
  // 可选的模型列表，来自上游同步或手动添加
  models: string[];
  modelsSyncedAt: string | null;
  // 按模型名的单价；倍率用于中转站按官方价打折 / 加价的情况
  prices: Record<string, ModelPrice>;
  priceRate: number;
  // 同时进行的请求上限，null 表示不限制（中转站账号少时容易被限流）
  concurrency: number | null;
};

export type AiSettings = {
  enabled: boolean;
  channels: AiChannel[];
  // 默认渠道和模型：邮件分析、日报摘要、语义搜索都用它
  channelId: string;
  model: string;
  // 默认渠道是 Anthropic 时用
  effort: Effort;
  // 默认渠道是 OpenAI 时用，null 表示不发送这个参数，由模型自己决定。
  // 和上面分开存：以前 OpenAI 渠道不发送也不显示强度，那时留下的 effort 不能突然生效
  openaiEffort: Effort | null;
  // AI 助手单独的渠道、模型和思考强度，null 表示跟随默认 / 服务商默认
  assistantChannelId: string | null;
  assistantModel: string | null;
  assistantEffort: Effort | null;
  // 一键翻译的渠道和模型，null 表示跟随默认；目标语言是给模型看的语言名
  translateChannelId: string | null;
  translateModel: string | null;
  translateLanguage: string;
  // 新邮件自动分析：开关和范围（null 表示所有账户），在「邮件分析」页单独保存
  analysisEnabled: boolean;
  accountIds: number[] | null;
};

/** 解析好渠道后实际调用用的配置 */
export type AiConfig = {
  // 仅对用户明确确认的本次操作有效，不写入模型设置。
  budgetConfirmed?: boolean;
  enabled: boolean;
  channelId: string | null;
  channelName: string | null;
  provider: AiProvider;
  model: string;
  baseUrl: string | null;
  apiKey: string | null;
  headers: Record<string, string>;
  // null 表示不发送思考强度
  effort: Effort | null;
  analysisEnabled: boolean;
  accountIds: number[] | null;
  // 当前模型的单价（已乘倍率），用于记录费用
  price: ModelPrice | null;
  // 渠道的并发上限
  concurrency: number | null;
};

const DEFAULT_SETTINGS: AiSettings = {
  enabled: false,
  channels: [],
  channelId: '',
  model: 'claude-opus-5-5',
  effort: 'low',
  openaiEffort: null,
  assistantChannelId: null,
  assistantModel: null,
  assistantEffort: null,
  translateChannelId: null,
  translateModel: null,
  // 新装时按系统语言给默认值（见 getAiSettings）
  translateLanguage: '',
  // 早期版本启用 AI 就会分析新邮件，没存过这个字段时保持开启
  analysisEnabled: true,
  accountIds: null,
};

/** HTTP 请求头校验与脱敏：拒绝逐跳 / 破坏传输的头，敏感头在界面脱敏显示 */
export const AI_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const FORBIDDEN_AI_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection',
]);
const SENSITIVE_HEADER_RE = /(?:auth|token|key|secret|cookie|password|credential|signature)/i;

export const isSensitiveHeader = (name: string) => SENSITIVE_HEADER_RE.test(name);

export const maskHeaderValue = (value: string) => (value.length > 12 ? `${value.slice(0, 4)}${'*'.repeat(8)}${value.slice(-4)}` : '*'.repeat(8));

export function maskChannelHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, isSensitiveHeader(k) ? maskHeaderValue(v) : v]));
}

/** 合并前端提交的自定义请求头：敏感头的值如果还是遮盖后的占位值，保留数据库里原来的明文 */
export function mergeChannelHeaders(next: Record<string, string> | undefined, prev: Record<string, string>): Record<string, string> {
  if (next === undefined) return { ...prev };
  const prevByLower = new Map(Object.entries(prev).map(([k, v]) => [k.toLowerCase(), v]));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(next)) {
    const saved = prevByLower.get(k.toLowerCase());
    out[k] = saved !== undefined && isSensitiveHeader(k) && v === maskHeaderValue(saved) ? saved : v;
  }
  return out;
}

function decryptHeaders(enc?: string): Record<string, string> {
  if (!enc) return {};
  try {
    const parsed = JSON.parse(decryptSecret(enc)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

// 早期的渠道没有价格和请求头字段
type StoredChannel = Omit<AiChannel, 'apiKey' | 'headers' | 'prices' | 'priceRate' | 'concurrency'> &
  Partial<Pick<AiChannel, 'prices' | 'priceRate' | 'concurrency'>> & { apiKeyEnc?: string; headersEnc?: string };
// 旧版本只有一组连接信息，平铺在顶层
type LegacyFields = { provider?: AiProvider; baseUrl?: string | null; apiKeyEnc?: string; models?: string[]; modelsSyncedAt?: string | null };

let cached: AiSettings | null = null;

export async function getAiSettings(): Promise<AiSettings> {
  if (cached) return cached;
  const row = await db.query.settings.findFirst({ where: eq(settings.key, 'ai') });
  const { channels, provider, baseUrl, apiKeyEnc, models, modelsSyncedAt, ...v } = (row?.value ?? {}) as Partial<Omit<AiSettings, 'channels'>> &
    LegacyFields & { channels?: StoredChannel[] };
  let stored = channels;
  if (!stored && row) {
    stored = [
      {
        id: 'default',
        name: provider === 'openai' ? t().ai.openaiCompat : provider === 'openai-responses' ? t().ai.openaiResponses : 'Anthropic',
        provider: provider ?? 'anthropic',
        baseUrl: baseUrl ?? null,
        models: models ?? [],
        modelsSyncedAt: modelsSyncedAt ?? null,
        apiKeyEnc,
      },
    ];
    v.channelId = 'default';
  }
  cached = {
    ...DEFAULT_SETTINGS,
    ...v,
    // 没选过目标语言时按系统语言（管理员的界面语言）
    translateLanguage: v.translateLanguage || t(getSystemLocale()).ai.defaultTranslateLanguage,
    channels: (stored ?? []).map(({ apiKeyEnc: enc, headersEnc, ...ch }) => ({
      ...ch,
      prices: ch.prices ?? {},
      priceRate: ch.priceRate ?? 1,
      concurrency: ch.concurrency ?? null,
      apiKey: enc ? decryptSecret(enc) : null,
      headers: decryptHeaders(headersEnc),
    })),
  };
  return cached;
}

/** 渠道的 apiKey 传 undefined 表示保持不变（按 id 对应已保存的渠道），传空字符串表示清除；headers 传 undefined 表示保持不变 */
export async function saveAiSettings(
  next: Omit<AiSettings, 'channels' | 'openaiEffort'> & {
    openaiEffort?: Effort | null;
    channels: Array<Omit<AiChannel, 'apiKey' | 'headers' | 'concurrency'> & { apiKey?: string; headers?: Record<string, string>; concurrency?: number | null }>;
  },
) {
  // 模型列表只提供候选，不能根据旧配置推断最终提交的名称是否为手填。
  const ids = new Set(next.channels.map((ch) => ch.id));
  const channelId = ids.size ? next.channelId : '';
  const model = ids.size ? next.model.trim() : '';
  if (ids.size && !ids.has(channelId)) throw new ActionError(L('请选择默认渠道', 'Choose a default channel'));
  if (ids.size && !model) throw new ActionError(L('请选择默认模型', 'Choose a default model'));

  function secondary(id: string | null, name: string | null) {
    // 失效引用的模型不能直接交给默认渠道调用。
    if (!ids.size || (id && !ids.has(id))) return { id: null, model: null };
    const selected = name?.trim() || null;
    if (id && id !== channelId && !selected) {
      throw new ActionError(L('请为单独指定的渠道选择模型', 'Choose a model for each separate channel'));
    }
    return { id: id || null, model: selected };
  }

  const assistant = secondary(next.assistantChannelId, next.assistantModel);
  const translate = secondary(next.translateChannelId, next.translateModel);
  const current = await getAiSettings();
  const channels: StoredChannel[] = next.channels.map(({ apiKey, headers, ...ch }) => {
    const existing = current.channels.find((c) => c.id === ch.id);
    const key = apiKey === undefined ? (existing?.apiKey ?? null) : apiKey || null;
    const mergedHeaders = mergeChannelHeaders(headers, existing?.headers ?? {});
    return {
      ...ch,
      ...(key ? { apiKeyEnc: encryptSecret(key) } : {}),
      ...(Object.keys(mergedHeaders).length ? { headersEnc: encryptSecret(JSON.stringify(mergedHeaders)) } : {}),
    };
  });
  const value = {
    ...next,
    openaiEffort: next.openaiEffort ?? null,
    channels,
    channelId,
    model,
    assistantChannelId: assistant.id,
    assistantModel: assistant.model,
    translateChannelId: translate.id,
    translateModel: translate.model,
  };
  await db
    .insert(settings)
    .values({ key: 'ai', value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  cached = null;
  return getAiSettings();
}

/** 只改自动分析的开关和范围，渠道、模型和 Key 保持不变 */
export async function saveAnalysisSettings(next: Pick<AiSettings, 'analysisEnabled' | 'accountIds'>) {
  const patch = { analysisEnabled: next.analysisEnabled, accountIds: next.accountIds };
  await db
    .insert(settings)
    .values({ key: 'ai', value: { channels: [], ...patch } })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: sql`${settings.value} || ${JSON.stringify(patch)}::jsonb`, updatedAt: new Date() },
    });
  cached = null;
  return getAiSettings();
}

function resolve(s: AiSettings, channelId: string | null, model: string): AiConfig {
  const ch = s.channels.find((c) => c.id === channelId) ?? s.channels.find((c) => c.id === s.channelId) ?? s.channels[0];
  // OpenAI 的强度只在它是默认渠道时能设置，其他 OpenAI 渠道不发送
  const effort = !ch || ch.provider === 'anthropic' ? s.effort : ch.id === s.channelId ? s.openaiEffort : null;
  return {
    enabled: s.enabled,
    channelId: ch?.id ?? null,
    channelName: ch?.name ?? null,
    provider: ch?.provider ?? 'anthropic',
    baseUrl: ch?.baseUrl ?? null,
    apiKey: ch?.apiKey ?? null,
    headers: ch?.headers ?? {},
    model,
    effort,
    analysisEnabled: s.analysisEnabled,
    accountIds: s.accountIds,
    price: ch ? channelPrice(ch, model) : null,
    concurrency: ch?.concurrency ?? null,
  };
}

/** 渠道里某个模型乘过倍率的单价 */
export function channelPrice(ch: Pick<AiChannel, 'prices' | 'priceRate'>, model: string): ModelPrice | null {
  const p = ch.prices[model];
  if (!p) return null;
  const r = ch.priceRate ?? 1;
  const scale = (v: number | null | undefined) => (v === null || v === undefined ? null : v * r);
  return { input: p.input * r, output: p.output * r, cacheRead: scale(p.cacheRead), cacheWrite: scale(p.cacheWrite) };
}

/** 默认渠道和模型的配置 */
export async function getAiConfig(): Promise<AiConfig> {
  const s = await getAiSettings();
  return resolve(s, s.channelId, s.model);
}

// 旧配置可能引用已经删除的渠道，或给独立渠道留了空模型。回退时渠道和模型必须一起切换。
function resolveSecondary(s: AiSettings, id: string | null, model: string | null) {
  if (!id || id === s.channelId) return resolve(s, s.channelId, model || s.model);
  const channel = s.channels.find((ch) => ch.id === id);
  const selected = model || channel?.models[0];
  return channel && selected ? resolve(s, id, selected) : resolve(s, s.channelId, s.model);
}

export type AssistantOverride = { channelId?: string; model?: string; effort?: Effort };

/**
 * 助手用的配置：渠道、模型和思考强度可以单独设置；换了渠道又没选模型时用那个渠道的第一个模型。
 * override 是对话框里临时选的模型和思考强度，优先于设置。
 */
export async function getAssistantAiConfig(override: AssistantOverride = {}) {
  const s = await getAiSettings();
  if (override.model) {
    const picked = s.channels.find((c) => c.id === override.channelId);
    if (!picked) throw new AiError(t().ai.errors.channelMissing);
    // 对话框只能临时选择列表项，旧缓存里的选项移除后使用当前助手配置。
    if (picked.models.includes(override.model)) {
      return { ...resolve(s, picked.id, override.model), effort: override.effort ?? s.assistantEffort };
    }
  }
  return { ...resolveSecondary(s, s.assistantChannelId, s.assistantModel), effort: override.effort ?? s.assistantEffort };
}

/** 翻译和助手使用相同的渠道、模型回退规则。 */
export async function getTranslateAiConfig() {
  const s = await getAiSettings();
  return { ...resolveSecondary(s, s.translateChannelId, s.translateModel), language: s.translateLanguage };
}

export function publicAiSettings(s: AiSettings) {
  const def = s.channels.find((c) => c.id === s.channelId);
  return {
    ...s,
    channels: s.channels.map(({ apiKey, headers, ...ch }) => ({
      ...ch,
      headers: maskChannelHeaders(headers),
      hasApiKey: Boolean(apiKey),
      // 只给前端看首尾几位，中间用星号
      apiKeyHint: apiKey ? (apiKey.length > 12 ? `${apiKey.slice(0, 4)}${'*'.repeat(8)}${apiKey.slice(-4)}` : '*'.repeat(8)) : null,
    })),
    // 默认渠道是否有 Key，收信规则等页面用来提示
    hasApiKey: Boolean(def?.apiKey),
  };
}

/** 从上游拉取可用模型：Anthropic 用 Models API，OpenAI 兼容接口用 GET {baseUrl}/models */
export async function fetchUpstreamModels(c: Pick<AiChannel, 'provider' | 'baseUrl' | 'apiKey'> & { headers?: Record<string, string> }): Promise<string[]> {
  let ids: string[] = [];
  if (c.provider === 'anthropic') {
    const client = anthropicClient(c, { session: 'models' });
    try {
      for await (const m of client.models.list({ limit: 100 })) ids.push(m.id);
    } catch (err) {
      mapAnthropicError(err);
    }
  } else {
    const client = openaiClient(c, { timeout: 30_000, maxRetries: 0, session: 'models' });
    try {
      const page = await client.models.list();
      const body = (page as unknown as { body?: { models?: Array<{ id?: unknown; name?: unknown }> } | string | null }).body;
      if (!body || typeof body !== 'object') throw new AiError(t().ai.errors.modelsNotJson);
      for await (const m of page) {
        if (m.id) ids.push(m.id);
      }
      // 标准格式是 {data: [{id}]}，少数网关返回 {models: [{name}]}
      if (!ids.length && Array.isArray(body.models)) {
        ids = body.models.map((m) => String(m.id ?? m.name ?? '')).filter(Boolean);
      }
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (err instanceof SyntaxError) throw new AiError(t().ai.errors.modelsNotJson);
      if (err instanceof OpenAI.APIConnectionError) throw new AiError(t().ai.errors.connectFailed(err.message));
      if (err instanceof OpenAI.APIError) throw new AiError(t().ai.errors.modelsFailed(err.status ?? 0, openaiErrorMessage(err).slice(0, 200)));
      throw err;
    }
  }
  if (!ids.length) throw new AiError(t().ai.errors.noModels);
  return [...new Set(ids.map((id) => id.replace(/^models\//, '')))].sort((a, b) => a.localeCompare(b));
}

const InsightSchema = z.object({
  category: z.enum(CATEGORIES),
  priority: z.enum(['high', 'normal', 'low']),
  summary: z.string(),
  needs_reply: z.boolean(),
  verification_codes: z.array(z.string()),
  amounts: z.array(z.object({ value: z.number(), currency: z.string(), label: z.string() })),
  due_date: z.string().nullable(),
  tracking_numbers: z.array(z.string()),
  action_items: z.array(z.string()),
});

// 安全检测选了 AI 时多输出的钓鱼判断；分数范围不写进 schema（部分结构化输出不支持），在 toInsight 里收紧
const PhishingSchema = z.object({
  verdict: z.enum(['safe', 'suspicious', 'dangerous']),
  score: z.number(),
  reasons: z.array(z.string()),
});

type InsightOutput = z.infer<typeof InsightSchema> & { labels?: string[]; phishing?: z.infer<typeof PhishingSchema> | null };

/** 分析邮件时一起判断的标签（用户的标签列表）；提示词里用 L<id> 指代，避免名字里的特殊字符 */
export type PromptLabel = { id: number; name: string; description: string };
const labelKey = (id: number) => `L${id}`;

/** 标签列表单独作为第二段系统提示：标签不变时和第一段一样能命中提示缓存 */
function labelsSystem(labels: PromptLabel[]) {
  return prompt('labels.classify', {
    labels: labels.map((l) => `- ${labelKey(l.id)} ${l.name}${L('：', ': ')}${l.description}`).join('\n'),
    example: labelKey(labels[0]!.id),
  });
}

function labelIdsOf(out: InsightOutput, labels: PromptLabel[]) {
  const byKey = new Map(labels.map((l) => [labelKey(l.id), l.id]));
  return [...new Set((out.labels ?? []).map((k) => byKey.get(String(k).trim().toUpperCase())).filter((id): id is number => id !== undefined))];
}

export type Insight = {
  category: (typeof CATEGORIES)[number];
  priority: 'high' | 'normal' | 'low';
  summary: string;
  needsReply: boolean;
  extracted: Extracted;
  phishing: AiPhishing | null;
  model: string;
};

// 固定不变的系统提示放在最前面，便于命中提示缓存；内容在 prompts 表（src/catalog/prompts.ts），按语言取
const classifySystem = () => prompt('classify', { categories: categoryLines() });

const MAX_BODY_CHARS = 20_000;

/** 中和邮件内容里伪造的分界标签，防止正文或主题闭合 </email_body> 或冒充 <security_facts>、<analysis_time> */
export function neutralizePromptTags(text: string): string {
  return text.replace(/<(?=\/?(?:security_facts|email_body|analysis_time))/gi, '‹');
}

/** 服务器时区的时间，带 UTC 偏移（如 2026-01-02 09:30 GMT+08:00），模型不用自己换算 */
function promptTime(d: Date) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'longOffset',
  }).format(d);
}

/** 邮件发出多久了。直接算好给模型：小模型自己算时间差容易出错，会把刚到的验证邮件当成过期 */
function elapsed(from: Date, to: Date) {
  const minutes = Math.max(0, Math.floor((to.getTime() - from.getTime()) / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
  return `${Math.floor(minutes / 1440)} 天`;
}

/**
 * 发给模型的邮件内容。analyzedAt：分析邮件时传入当前时间，用来判断事项是否已经过期；
 * 放在这里而不是系统提示里，系统提示保持不变才能命中提示缓存
 */
export function describeEmail(m: Message, accountEmail: string, securityFacts?: string | null, analyzedAt?: Date) {
  const fmt = (a: { name?: string; address?: string }) => (a.name ? `${a.name} <${a.address}>` : (a.address ?? ''));
  const rawBody = m.textBody ?? '';
  const body = neutralizePromptTags(
    rawBody.length > MAX_BODY_CHARS ? `${truncateCodePoints(rawBody, MAX_BODY_CHARS)}\n…（正文过长，后续内容省略）` : rawBody,
  );
  const files = m.attachments.filter((a) => !a.inline).map((a) => neutralizePromptTags(a.filename ?? '未命名'));
  return [
    // 系统提供的可信内容放在攻击者可控的邮件头和正文之前
    ...(analyzedAt ? ['<analysis_time>', `当前时间：${promptTime(analyzedAt)}`, `时区：${TZ}`, `距邮件发送：${elapsed(m.date, analyzedAt)}`, '</analysis_time>', ''] : []),
    ...(securityFacts ? ['<security_facts>', neutralizePromptTags(securityFacts), '</security_facts>', ''] : []),
    `收件邮箱：${accountEmail}`,
    `发件人：${neutralizePromptTags(fmt({ name: m.fromName ?? undefined, address: m.fromAddress ?? undefined }))}`,
    `收件人：${neutralizePromptTags(m.to.map(fmt).join(', '))}`,
    ...(m.cc.length ? [`抄送：${neutralizePromptTags(m.cc.map(fmt).join(', '))}`] : []),
    `日期：${promptTime(m.date)}`,
    `主题：${neutralizePromptTags(m.subject)}`,
    ...(files.length ? [`附件：${files.join('、')}`] : []),
    '',
    '<email_body>',
    body,
    '</email_body>',
  ].join('\n');
}

function toInsight(o: InsightOutput, model: string): Insight {
  return {
    category: o.category,
    priority: o.priority,
    summary: truncateCodePoints(o.summary, 200),
    needsReply: o.needs_reply,
    extracted: {
      // 验证码一般是 4~10 位字母数字；更长的多半是链接里的 token，模型偶尔会误提取
      codes: [...new Set(o.verification_codes.map((c) => c.trim()).filter((c) => /^[A-Za-z0-9-]{4,10}$/.test(c)))],
      amounts: o.amounts,
      dueDate: o.due_date && /^\d{4}-\d{2}-\d{2}$/.test(o.due_date) ? o.due_date : null,
      trackingNumbers: o.tracking_numbers,
      actionItems: o.action_items.slice(0, 5),
    },
    phishing: o.phishing
      ? {
          verdict: o.phishing.verdict,
          score: Math.max(0, Math.min(100, Math.round(Number(o.phishing.score) || 0))),
          reasons: o.phishing.reasons
            .map((r) => truncateCodePoints(String(r).trim(), 200))
            .filter(Boolean)
            .slice(0, 5),
        }
      : null,
    model,
  };
}

export class AiError extends Error {}

// 服务端 refusal fallback 只在 Claude API 上、且这些模型支持 "default" 形式
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-sonnet-5-5']);

type ClientTarget = Pick<AiConfig, 'apiKey' | 'baseUrl'> & { headers?: Record<string, string> };
// session：同一会话的请求用同一个值（助手按对话，后台任务按用途），供需要按会话路由的网关使用
type ClientOpts = { timeout?: number; maxRetries?: number; session?: string };

/** OpenCode Go（opencode.ai）按会话路由和缓存 prompt，要求请求带 x-opencode-session，并希望客户端用自己的 User-Agent */
export function isOpencodeGateway(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return /(^|\.)opencode\.ai$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** 按 Base URL 自动补的请求头，再叠加渠道的自定义请求头（同名时自定义的优先） */
export function channelHeaders(c: ClientTarget, session = 'default'): Record<string, string> {
  const custom = c.headers ?? {};
  if (!isOpencodeGateway(c.baseUrl)) return { ...custom };
  const set = new Set(Object.keys(custom).map((k) => k.toLowerCase()));
  return {
    ...(set.has('x-opencode-session') ? {} : { 'x-opencode-session': stableUuid(`opencode:${session}`) }),
    ...(set.has('user-agent') ? {} : { 'User-Agent': 'DaMail' }),
    ...custom,
  };
}

export function anthropicClient(c: ClientTarget, opts: Pick<ClientOpts, 'session' | 'maxRetries'> = {}) {
  if (!c.apiKey) throw new AiError(t().ai.errors.noApiKey);
  const headers = channelHeaders(c, opts.session);
  return new Anthropic({
    apiKey: c.apiKey,
    baseURL: c.baseUrl || undefined,
    timeout: 120_000,
    maxRetries: opts.maxRetries ?? 2,
    ...(Object.keys(headers).length ? { defaultHeaders: headers } : {}),
  });
}

export function openaiClient(c: ClientTarget, opts: ClientOpts = {}) {
  if (!c.baseUrl) throw new AiError(t().ai.errors.baseUrlRequired);
  const custom = channelHeaders(c, opts.session);
  const hasCustomAuth = Object.keys(custom).some((k) => k.toLowerCase() === 'authorization');
  // 无 apiKey（如本地 Ollama）且未在自定义头里显式传 Authorization 时，不发伪造的 Authorization 头
  const defaultHeaders: Record<string, string | null> = { ...(!c.apiKey && !hasCustomAuth ? { Authorization: null } : {}), ...custom };
  return new OpenAI({
    apiKey: c.apiKey || 'none',
    baseURL: c.baseUrl.replace(/\/+$/, ''),
    timeout: opts.timeout ?? 120_000,
    maxRetries: opts.maxRetries ?? 2,
    ...(Object.keys(defaultHeaders).length ? { defaultHeaders } : {}),
  });
}

/** OpenAI SDK 的错误信息自带「502 」状态码前缀，界面上已经单独显示状态码，这里去掉避免重复 */
export const openaiErrorMessage = (err: InstanceType<typeof OpenAI.APIError>) => err.message.replace(/^\d{3}\s+/, '');

function mapOpenAIError(err: unknown): never {
  if (err instanceof OpenAI.RateLimitError) {
    throw new RateLimitError(t().ai.errors.apiError(err.status, openaiErrorMessage(err)), parseRetryAfter(err.headers?.get('retry-after')));
  }
  if (err instanceof OpenAI.APIConnectionError) throw new RetryableError(t().ai.errors.connectFailed(err.message));
  if (err instanceof OpenAI.APIError) {
    const msg = t().ai.errors.apiError(err.status, openaiErrorMessage(err));
    if (err.status && err.status >= 500) throw new RetryableError(msg);
    throw new AiError(msg);
  }
  throw err;
}

function fallbackParams(c: AiConfig) {
  return !c.baseUrl && FALLBACK_MODELS.has(c.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {};
}

/** 把 SDK 错误转成任务队列能理解的错误：限流 / 网络 / 5xx 可重试，其余直接失败 */
function mapAnthropicError(err: unknown): never {
  if (err instanceof Anthropic.AuthenticationError) throw new AiError(t().ai.errors.invalidKey);
  if (err instanceof Anthropic.PermissionDeniedError) throw new AiError(t().ai.errors.forbidden(err.message));
  if (err instanceof Anthropic.NotFoundError) throw new AiError(t().ai.errors.modelNotFound(err.message));
  if (err instanceof Anthropic.BadRequestError) throw new AiError(t().ai.errors.badRequest(err.message));
  if (err instanceof Anthropic.RateLimitError) throw new RateLimitError(t().ai.errors.rateLimited, parseRetryAfter(err.headers?.get('retry-after')));
  if (err instanceof Anthropic.APIConnectionError) throw new RetryableError(t().ai.errors.connectFailed(err.message));
  if (err instanceof Anthropic.APIError) throw new RetryableError(t().ai.errors.apiError(err.status, err.message));
  throw err;
}

async function classifyWithAnthropic(c: AiConfig, content: string, purpose: AiPurpose, labels: PromptLabel[], phishing: boolean): Promise<InsightOutput> {
  // 有标签时输出多一个 labels 字段，取值限定为现有标签的编号；要判断钓鱼时再多一个 phishing 字段
  const keys = labels.map((l) => labelKey(l.id));
  const withLabels = keys.length ? InsightSchema.extend({ labels: z.array(z.enum(keys as [string, ...string[]])) }) : InsightSchema;
  const schema = phishing ? withLabels.extend({ phishing: PhishingSchema }) : withLabels;
  return trackAi(c, purpose, async (usage, maxRetries) => {
    const client = anthropicClient(c, { session: purpose, maxRetries });
    let res;
    try {
      res = await client.beta.messages.parse({
        model: c.model,
        max_tokens: 4096,
        ...fallbackParams(c),
        system: [
          { type: 'text', text: classifySystem(), cache_control: { type: 'ephemeral' } },
          ...(labels.length ? [{ type: 'text' as const, text: labelsSystem(labels), cache_control: { type: 'ephemeral' as const } }] : []),
          ...(phishing ? [{ type: 'text' as const, text: prompt('security.classify'), cache_control: { type: 'ephemeral' as const } }] : []),
        ],
        messages: [{ role: 'user', content }],
        output_config: { effort: c.effort, format: betaZodOutputFormat(schema) },
      });
    } catch (err) {
      mapAnthropicError(err);
    }
    setAnthropicUsage(usage, res.usage);
    if (res.stop_reason === 'refusal') throw new AiError(t().ai.errors.refusedEmail);
    if (res.stop_reason === 'max_tokens') throw new AiError(t().ai.errors.truncated);
    if (!res.parsed_output) throw new AiError(t().ai.errors.unparsable);
    return res.parsed_output;
  });
}

/** 不接受某一档思考强度的「接口地址 + 模型 + 强度」，进程内记住，之后不再带；换一档会重新试 */
const noEffort = new Set<string>();

/**
 * 带上思考强度请求。兼容接口和不思考的模型可能因为不认识这个参数返回 400 / 422：去掉再发一次，
 * 成功了才说明问题出在这个参数上；仍然失败就按第二次的错误处理
 */
async function withEffort<T>(c: AiConfig, create: (effort: Effort | null) => Promise<T>): Promise<T> {
  if (!c.effort) return create(null);
  const key = `${c.provider}|${c.baseUrl}|${c.model}|${c.effort}`;
  if (noEffort.has(key)) return create(null);
  try {
    return await create(c.effort);
  } catch (err) {
    if (!(err instanceof OpenAI.APIError) || (err.status !== 400 && err.status !== 422)) throw err;
    const res = await create(null);
    noEffort.add(key);
    return res;
  }
}

/** OpenAI 兼容接口（DeepSeek、通义千问、Kimi、本地 Ollama 等）：用 JSON 模式输出，再用同一个 schema 校验 */
async function chatCompletions(c: AiConfig, system: string, user: string, json: boolean, purpose: AiPurpose): Promise<string> {
  return trackAi(c, purpose, async (usage, maxRetries) => {
    const client = openaiClient(c, { session: purpose, maxRetries });
    let res: OpenAI.Chat.Completions.ChatCompletion;
    try {
      res = await withEffort(c, (effort) =>
        client.chat.completions.create({
          model: c.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          ...(json ? { response_format: { type: 'json_object' as const } } : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
        }),
      );
    } catch (err) {
      mapOpenAIError(err);
    }
    setOpenAIUsage(usage, res.usage);
    const content = res.choices?.[0]?.message?.content;
    if (!content) throw new AiError(t().ai.errors.noContent);
    return content;
  });
}

/** OpenAI Responses API（POST {baseUrl}/responses）：非流式单轮文本或 JSON 输出 */
async function openaiResponses(c: AiConfig, system: string, user: string, json: boolean, purpose: AiPurpose): Promise<string> {
  return trackAi(c, purpose, async (usage, maxRetries) => {
    const client = openaiClient(c, { session: purpose, maxRetries });
    let res: OpenAI.Responses.Response;
    try {
      res = await withEffort(c, (effort) =>
        client.responses.create({
          model: c.model,
          // JSON 模式要求「输入消息」里出现 json 字样，instructions 不算；
          // 所以 JSON 模式把系统提示词（里面写了输出 JSON）作为 developer 消息放进 input
          ...(json
            ? {
                input: [
                  { type: 'message' as const, role: 'developer' as const, content: system },
                  { type: 'message' as const, role: 'user' as const, content: user },
                ],
                text: { format: { type: 'json_object' as const } },
              }
            : { instructions: system, input: user }),
          ...(effort ? { reasoning: { effort } } : {}),
          store: false,
        }),
      );
    } catch (err) {
      mapOpenAIError(err);
    }
    setOpenAIResponsesUsage(usage, res.usage);
    if (res.status === 'failed') throw new AiError(t().ai.errors.apiError('', res.error?.message || 'response failed'));
    if (res.status === 'incomplete') throw new AiError(t().ai.errors.truncated);
    // 官方响应含 object: 'response' 时 SDK 会自动计算 output_text；兼容网关漏掉 object 字段时回退拼接 output
    const content =
      res.output_text ||
      (res.output ?? [])
        .flatMap((item) => (item.type === 'message' && Array.isArray(item.content) ? item.content : []))
        .filter((part): part is OpenAI.Responses.ResponseOutputText => part.type === 'output_text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('');
    if (!content) throw new AiError(t().ai.errors.noContent);
    return content;
  });
}

function openaiText(c: AiConfig, system: string, user: string, json: boolean, purpose: AiPurpose): Promise<string> {
  return c.provider === 'openai-responses' ? openaiResponses(c, system, user, json, purpose) : chatCompletions(c, system, user, json, purpose);
}

const JSON_SHAPE = `只输出一个 JSON 对象，不要其他文字，字段如下：
{"category": "${CATEGORIES.join('|')}", "priority": "high|normal|low", "summary": "...", "needs_reply": false,
 "verification_codes": [], "amounts": [{"value": 0, "currency": "CNY", "label": "..."}], "due_date": null,
 "tracking_numbers": [], "action_items": []}`;
const JSON_LABELS = `\n另外加一个字段 "labels": []（标签编号数组，没有符合的就是空数组）。`;
const JSON_PHISHING = `\n另外加一个字段 "phishing": {"verdict": "safe|suspicious|dangerous", "score": 0, "reasons": []}。`;

const LenientInsight = InsightSchema.extend({
  summary: z.string().catch(''),
  needs_reply: z.boolean().catch(false),
  verification_codes: z.array(z.coerce.string()).catch([]),
  amounts: z.array(z.object({ value: z.coerce.number(), currency: z.string().catch('CNY'), label: z.string().catch('') })).catch([]),
  due_date: z.string().nullable().catch(null),
  tracking_numbers: z.array(z.coerce.string()).catch([]),
  action_items: z.array(z.string()).catch([]),
  labels: z.array(z.coerce.string()).catch([]),
  phishing: PhishingSchema.extend({ score: z.coerce.number().catch(0), reasons: z.array(z.coerce.string()).catch([]) }).nullable().catch(null),
});

async function classifyWithOpenAI(c: AiConfig, content: string, purpose: AiPurpose, labels: PromptLabel[], phishing: boolean): Promise<InsightOutput> {
  const system = [
    classifySystem(),
    ...(labels.length ? [labelsSystem(labels)] : []),
    ...(phishing ? [prompt('security.classify')] : []),
    `${JSON_SHAPE}${labels.length ? JSON_LABELS : ''}${phishing ? JSON_PHISHING : ''}`,
  ].join('\n\n');
  const raw = await openaiText(c, system, content, true, purpose);
  const json = raw.replace(/^```(?:json)?\s*|\s*```$/g, '');
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new AiError(t().ai.errors.notJson(raw.slice(0, 120)));
  }
  const parsed = LenientInsight.safeParse(data);
  if (!parsed.success) throw new AiError(t().ai.errors.badShape(parsed.error.issues[0]?.message));
  return parsed.data;
}

/**
 * 分析一封邮件：分类、摘要、抽取信息，并从用户的标签里挑出符合的（labelIds）。
 * securityFacts：安全检测选了 AI 时传入（认证结果、真实链接域名等），模型同时给出钓鱼判断
 */
export async function classifyMessage(
  m: Message,
  config?: AiConfig,
  labels: PromptLabel[] = [],
  opts: { securityFacts?: string | null } = {},
): Promise<{ insight: Insight; labelIds: number[] }> {
  const c = config ?? (await getAiConfig());
  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, m.accountId) });
  const facts = opts.securityFacts ?? null;
  const content = describeEmail(m, account?.email ?? '', facts, new Date());
  const out =
    c.provider === 'anthropic'
      ? await classifyWithAnthropic(c, content, 'classify', labels, !!facts)
      : await classifyWithOpenAI(c, content, 'classify', labels, !!facts);
  return { insight: toInsight(out, c.model), labelIds: labelIdsOf(out, labels) };
}

/** 通用的文本生成（回复起草、日报摘要等），按配置走 Anthropic 或 OpenAI 兼容 / Responses 接口 */
export async function generateText(system: string, user: string, opts: { purpose: AiPurpose; maxTokens?: number; config?: AiConfig }): Promise<string> {
  const c = opts.config ?? (await getAiConfig());
  if (!c.enabled) throw new AiError(t().ai.errors.disabled);
  if (c.provider !== 'anthropic') return (await openaiText(c, system, user, false, opts.purpose)).trim();

  return trackAi(c, opts.purpose, async (usage, maxRetries) => {
    const client = anthropicClient(c, { session: opts.purpose, maxRetries });
    let res;
    try {
      res = await client.beta.messages.create({
        model: c.model,
        max_tokens: opts.maxTokens ?? 8192,
        ...fallbackParams(c),
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: user }],
        output_config: { effort: c.effort },
      });
    } catch (err) {
      mapAnthropicError(err);
    }
    setAnthropicUsage(usage, res.usage);
    if (res.stop_reason === 'refusal') throw new AiError(t().ai.errors.refused);
    const text = res.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
    if (!text) throw new AiError(t().ai.errors.emptyResponse);
    return text;
  });
}

/** 按用户的要求为某封邮件起草回复正文 */
export async function draftReplyBody(m: Message, instruction: string): Promise<string> {
  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, m.accountId) });
  const user = `${describeEmail(m, account?.email ?? '')}\n\n回复要求：${instruction || '礼貌地确认收到，并说明会尽快处理'}${
    account?.displayName ? `\n署名：${account.displayName}` : ''
  }`;
  return generateText(prompt('reply'), user, { purpose: 'reply' });
}

/** 用一封虚构邮件测试配置是否可用 */
export async function testAiConfig(c: AiConfig) {
  const now = new Date();
  const due = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(now.getTime() + 10 * 86400_000));
  const sample = {
    accountId: 0,
    fromName: '招商银行',
    fromAddress: 'service@cmbchina.example',
    to: [{ address: 'me@example.com' }],
    cc: [],
    subject: '您的信用卡账单已出',
    date: now,
    attachments: [],
    textBody: `尊敬的客户：您本期信用卡账单金额为 ¥3,280.50，最后还款日为 ${due}，请按时还款。如需验证请输入动态码 482913。`,
  } as unknown as Message;
  const started = Date.now();
  const content = describeEmail(sample, 'me@example.com', null, now);
  const out = c.provider === 'anthropic' ? await classifyWithAnthropic(c, content, 'test', [], false) : await classifyWithOpenAI(c, content, 'test', [], false);
  return { ms: Date.now() - started, insight: toInsight(out, c.model) };
}

/**
 * 让模型按 zod schema 输出 JSON。Anthropic 用结构化输出；OpenAI 兼容接口用 JSON 模式，
 * shape 是给模型看的字段说明（JSON 模式不支持传 schema）。
 */
export async function generateJson<T>(
  system: string,
  user: string,
  schema: z.ZodType<T>,
  opts: { purpose: AiPurpose; shape: string; maxTokens?: number; effort?: AiConfig['effort']; config?: AiConfig },
): Promise<T> {
  const c = opts.config ?? (await getAiConfig());
  if (!c.enabled) throw new AiError(t().ai.errors.disabled);
  if (c.provider !== 'anthropic') {
    const raw = await openaiText(
      // 设置里选了不发送时，任务自己指定的强度也不发送
      { ...c, effort: c.effort && (opts.effort ?? c.effort) },
      `${system}\n\n${L('只输出一个 JSON 对象，不要其他文字，格式：', 'Output only one JSON object and nothing else, in this format:')}\n${opts.shape}`,
      user,
      true,
      opts.purpose,
    );
    let data: unknown;
    try {
      data = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      throw new AiError(t().ai.errors.notJson(raw.slice(0, 120)));
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new AiError(t().ai.errors.badShape(parsed.error.issues[0]?.message));
    return parsed.data;
  }

  return trackAi(c, opts.purpose, async (usage, maxRetries) => {
    const client = anthropicClient(c, { session: opts.purpose, maxRetries });
    let res;
    try {
      res = await client.beta.messages.parse({
        model: c.model,
        max_tokens: opts.maxTokens ?? 4096,
        ...fallbackParams(c),
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: user }],
        output_config: { effort: opts.effort ?? c.effort, format: betaZodOutputFormat(schema as z.ZodType<T> & z.ZodObject) },
      });
    } catch (err) {
      mapAnthropicError(err);
    }
    setAnthropicUsage(usage, res.usage);
    if (res.stop_reason === 'refusal') throw new AiError(t().ai.errors.refused);
    if (res.stop_reason === 'max_tokens') throw new AiError(t().ai.errors.truncated);
    if (!res.parsed_output) throw new AiError(t().ai.errors.unparsable);
    return res.parsed_output as T;
  });
}
