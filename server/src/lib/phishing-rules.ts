import { createHash } from 'node:crypto';
import { z } from 'zod';
import defaultPack from '../catalog/phishing-rules.json' with { type: 'json' };

/**
 * 钓鱼检测的规则包：代码只负责从邮件里提取特征（拆链接、解析认证头、比对域名），
 * 「哪些品牌、哪些托管域名、每条信号多少分、多少分算可疑」这类知识都放在规则包里。
 *
 * - 内置规则包：catalog/phishing-rules.json，随版本发布
 * - 管理员覆盖：设置里的阈值、单条信号分数（0 表示关闭）、受信任的发件人，存在 settings 表的 security 键下
 *
 * 规则包、覆盖项或检测代码任何一处变化，指纹就会变，已有的检测结果在下次读取时重新计算。
 */

/** 检测代码（特征提取方式）改了就加一；只改规则包不用动 */
export const ENGINE_VERSION = 5;

/** 把易混淆字符归成同一个字母（0→o、1→l、3→e、5→s、rn→m、vv→w），用于仿冒域名比对 */
export function normalizeLabel(label: string) {
  return label.replace(/0/g, 'o').replace(/[1!|]/g, 'l').replace(/3/g, 'e').replace(/5/g, 's').replace(/rn/g, 'm').replace(/vv/g, 'w');
}

export const SIGNAL_CODES = [
  'brand_name',
  'brand_subject',
  'display_address',
  'sender_lookalike',
  'auth_dmarc_fail',
  'auth_fail',
  'reply_to_freemail',
  'link_hosted',
  'link_lookalike',
  'link_ip',
  'link_userinfo',
  'link_punycode',
  'link_mismatch',
  'link_shortener',
  'attachment_executable',
  'attachment_double_ext',
  'attachment_html',
  'attachment_macro',
  'urgency',
  'first_contact',
] as const;
export type SignalCode = (typeof SIGNAL_CODES)[number];

const signalCode = z.enum(SIGNAL_CODES);
const weight = z.number().int().min(0).max(100);
const pattern = z
  .string()
  .min(1)
  .refine(
    (s) => {
      try {
        new RegExp(s, 'i');
        return true;
      } catch {
        return false;
      }
    },
    { message: 'invalid regular expression' },
  );
/** 内置品牌允许单段品牌顶级域名（如 .aws）；管理员设置的域名至少两段，防止误填 com */
const host = z.string().trim().toLowerCase().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)*$/);
const domain = z.string().trim().toLowerCase().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
const extension = z.string().trim().toLowerCase().regex(/^[a-z0-9]+$/);

export const thresholdsSchema = z
  .object({ suspicious: z.number().int().min(1).max(100), dangerous: z.number().int().min(1).max(100) })
  .refine((t) => t.suspicious < t.dangerous, { message: 'suspicious must be lower than dangerous', path: ['dangerous'] });
export type Thresholds = z.infer<typeof thresholdsSchema>;

export const rulePackSchema = z.object({
  version: z.string().min(1),
  thresholds: thresholdsSchema,
  weights: z.record(signalCode, weight),
  /** 邮件同时在要求登录、付款时改用的分数（如托管链接从 25 提到 35） */
  credentialWeights: z.partialRecord(signalCode, weight),
  /** 弱信号：只有它们时不算可疑 */
  weakSignals: z.array(signalCode),
  brands: z.array(
    z.object({
      key: z.string().min(1),
      label: z.string().min(1),
      note: z.string().optional(),
      /** 显示名、主题里出现这些（正则，不区分大小写）就认为邮件自称来自这个品牌 */
      names: z.array(pattern).min(1),
      /** 品牌自己的域名，等于它或是它的子域名才算官方 */
      domains: z.array(host).min(1),
      /** 用来发现仿冒域名（paypa1.com、amazon-billing.com），只写不容易和普通单词混淆的 */
      tokens: z.array(z.string().trim().toLowerCase().min(3)),
    }),
  ),
  /** 任何人都能上传内容的托管域名（正则，匹配主机名） */
  hostedContent: z.array(pattern),
  shorteners: z.array(domain),
  freemail: z.array(domain),
  /** 邮件营销平台的点击跟踪：链接文字是网址、实际地址是跟踪域名，属于正常情况 */
  trackers: z.object({ domains: z.array(domain), hostPatterns: z.array(pattern) }),
  wording: z.object({ urgency: z.array(pattern).min(1), credentials: z.array(pattern).min(1) }),
  attachments: z.object({
    executable: z.array(extension).min(1),
    html: z.array(extension).min(1),
    macro: z.array(extension).min(1),
    /** 双扩展名里放在前面装样子的扩展名：invoice.pdf.exe */
    decoy: z.array(extension).min(1),
  }),
});
export type RulePack = z.infer<typeof rulePackSchema>;

/** 受信任的发件人：完整地址，或域名（含子域名）；@example.com、*.example.com 也按域名处理 */
const trustedSender = z
  .string()
  .trim()
  .toLowerCase()
  .transform((s) => s.replace(/^\*\./, '').replace(/^@/, ''))
  .pipe(z.union([z.string().regex(/^[^@\s]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/), z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/)]));

/** 品牌官方域名：去掉开头的 http(s)://、*.、@ 和路径，统一按至少两段的小写域名校验 */
const brandDomain = z
  .string()
  .trim()
  .toLowerCase()
  .transform((s) =>
    s
      .replace(/^https?:\/\//, '')
      .replace(/[/?#].*$/, '')
      .replace(/^\*\./, '')
      .replace(/^@/, '')
      .replace(/\.$/, ''),
  )
  .pipe(domain);

const brandToken = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9-]{3,40}$/);

export const customBrandSchema = z.object({
  key: z.string().regex(/^custom-[a-z0-9-]{1,40}$/),
  label: z.string().trim().min(1).max(60),
  /** 普通关键词（非正则），匹配显示名或主题 */
  names: z
    .array(z.string().trim().min(1).max(60))
    .min(1)
    .max(20)
    .transform((list) => [...new Set(list)]),
  domains: z
    .array(brandDomain)
    .min(1)
    .max(50)
    .transform((list) => [...new Set(list)]),
  tokens: z
    .array(brandToken)
    .max(20)
    .default([])
    .transform((list) => [...new Set(list)]),
});
export type CustomBrand = z.infer<typeof customBrandSchema>;

const customBrandsSchema = z
  .array(customBrandSchema)
  .max(200)
  .default([])
  .superRefine((brands, ctx) => {
    const keys = new Set<string>();
    const labels = new Set<string>();
    for (let i = 0; i < brands.length; i++) {
      const b = brands[i]!;
      if (keys.has(b.key)) {
        ctx.addIssue({ code: 'custom', path: [i, 'key'], message: `duplicate brand key: ${b.key}` });
      } else {
        keys.add(b.key);
      }
      const lower = b.label.toLowerCase();
      if (labels.has(lower)) {
        ctx.addIssue({ code: 'custom', path: [i, 'label'], message: `duplicate brand label: ${b.label}` });
      } else {
        labels.add(lower);
      }
    }
  });

/**
 * 检测方式：
 * - rules：只用规则（默认，不花 AI 调用）
 * - ai：只用 AI 的判断；AI 没分析过的邮件（没开分析、不在范围、调用失败）退回规则结果
 * - hybrid：规则危险始终生效，单独的 AI 告警最多标为可疑
 */
export const SECURITY_MODES = ['rules', 'ai', 'hybrid'] as const;
export type SecurityMode = (typeof SECURITY_MODES)[number];

export const securitySettingsSchema = z.object({
  mode: z.enum(SECURITY_MODES).default('rules'),
  /** null 表示用规则包的阈值 */
  thresholds: thresholdsSchema.nullable().default(null),
  /** 单条信号的分数覆盖；0 表示关闭这条信号 */
  weights: z.partialRecord(signalCode, weight).default({}),
  trustedSenders: z
    .array(trustedSender)
    .max(1000)
    .default([])
    .transform((list) => [...new Set(list)].sort()),
  /** 管理员自定义的品牌规则 */
  customBrands: customBrandsSchema,
  /** 停用的内置品牌 key（规则包删掉的未知 key 忽略） */
  disabledBrands: z
    .array(z.string().trim().min(1))
    .max(500)
    .default([])
    .transform((list) => [...new Set(list)].sort()),
  /** 为内置品牌补充的官方域名（例如规则包未收录的区域域名） */
  brandDomains: z
    .record(
      z.string(),
      z
        .array(brandDomain)
        .max(50)
        .transform((list) => [...new Set(list)]),
    )
    .default({})
    .transform((rec) =>
      Object.fromEntries(
        Object.entries(rec)
          .filter(([, list]) => list.length > 0)
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    ),
});
export type SecuritySettings = z.infer<typeof securitySettingsSchema>;
export const EMPTY_SETTINGS: SecuritySettings = {
  mode: 'rules',
  thresholds: null,
  weights: {},
  trustedSenders: [],
  customBrands: [],
  disabledBrands: [],
  brandDomains: {},
};

export type CompiledBrand = { key: string; label: string; name: RegExp; domains: string[]; tokens: string[] };
export type CompiledRules = {
  /** 写进检测结果，用来判断结果是否过期 */
  fingerprint: string;
  packVersion: string;
  mode: SecurityMode;
  thresholds: Thresholds;
  weights: Record<SignalCode, number>;
  credentialWeights: Partial<Record<SignalCode, number>>;
  weak: Set<SignalCode>;
  brands: CompiledBrand[];
  hosted: RegExp[];
  shorteners: Set<string>;
  freemail: Set<string>;
  trackerDomains: string[];
  trackerHosts: RegExp[];
  urgency: RegExp;
  credentials: RegExp;
  executable: RegExp;
  html: RegExp;
  macro: RegExp;
  doubleExt: RegExp;
  trustedSenders: string[];
};

const anyOf = (list: string[]) => new RegExp(list.map((s) => `(?:${s})`).join('|'), 'i');
const extRe = (list: string[]) => new RegExp(`\\.(${list.join('|')})$`, 'i');
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// 仅在关键词首尾是 ASCII 单词字符时加 \b，避免中文关键词受限、又防止 Acme 误命中 Acmesoft
const keywordPattern = (word: string) =>
  `${/^[A-Za-z0-9_]/.test(word) ? '\\b' : ''}${escapeRegex(word)}${/[A-Za-z0-9_]$/.test(word) ? '\\b' : ''}`;

export function compileRules(pack: RulePack, settings: SecuritySettings = EMPTY_SETTINGS): CompiledRules {
  const weights = { ...pack.weights } as Record<SignalCode, number>;
  for (const code of SIGNAL_CODES) weights[code] = settings.weights[code] ?? pack.weights[code] ?? 0;
  // 管理员改了某条信号的分数，就不再套用规则包里「涉及登录付款时」的加分
  const credentialWeights = Object.fromEntries(
    Object.entries(pack.credentialWeights).filter(([code]) => settings.weights[code as SignalCode] === undefined),
  ) as Partial<Record<SignalCode, number>>;
  const { executable, html, decoy } = pack.attachments;
  const disabled = new Set(settings.disabledBrands);
  const builtinBrands: CompiledBrand[] = pack.brands
    .filter((b) => !disabled.has(b.key))
    .map((b) => ({
      key: b.key,
      label: b.label,
      name: anyOf(b.names),
      domains: settings.brandDomains[b.key]?.length ? [...new Set([...b.domains, ...settings.brandDomains[b.key]!])] : b.domains,
      tokens: [...new Set(b.tokens.map(normalizeLabel))],
    }));
  const customBrands: CompiledBrand[] = settings.customBrands.map((b) => ({
    key: b.key,
    label: b.label,
    name: anyOf(b.names.map(keywordPattern)),
    domains: b.domains,
    tokens: [...new Set(b.tokens.map(normalizeLabel))],
  }));
  // 检测方式不影响规则检测的结果（AI 判断另存在邮件分析里），不计入指纹，切换时不用重算
  const { mode, ...ruleSettings } = settings;
  return {
    fingerprint: createHash('sha256').update(JSON.stringify([ENGINE_VERSION, pack, ruleSettings])).digest('hex').slice(0, 16),
    packVersion: pack.version,
    mode,
    thresholds: settings.thresholds ?? pack.thresholds,
    weights,
    credentialWeights,
    weak: new Set(pack.weakSignals),
    brands: [...builtinBrands, ...customBrands],
    hosted: pack.hostedContent.map((s) => new RegExp(s, 'i')),
    shorteners: new Set(pack.shorteners),
    freemail: new Set(pack.freemail),
    trackerDomains: pack.trackers.domains,
    trackerHosts: pack.trackers.hostPatterns.map((s) => new RegExp(s, 'i')),
    urgency: anyOf(pack.wording.urgency),
    credentials: anyOf(pack.wording.credentials),
    executable: extRe(executable),
    html: extRe(html),
    macro: extRe(pack.attachments.macro),
    doubleExt: new RegExp(`\\.(${decoy.join('|')})\\s*\\.(${[...executable, ...html].join('|')})$`, 'i'),
    trustedSenders: settings.trustedSenders,
  };
}

/** 内置规则包；格式不对时启动即报错，不会带着坏规则运行 */
export const DEFAULT_PACK: RulePack = rulePackSchema.parse(defaultPack);
export const DEFAULT_RULES: CompiledRules = compileRules(DEFAULT_PACK);
