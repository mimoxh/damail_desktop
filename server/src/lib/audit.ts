import { AsyncLocalStorage } from 'node:async_hooks';
import { lt } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';
import type { AppEnv, AuthContext } from '../auth/index.js';
import { db } from '../db/index.js';
import { auditLogs } from '../db/schema.js';
import { loggableError } from './db-errors.js';

export type AuditSource = 'web' | 'api' | 'mcp' | 'oauth' | 'system';
type Info = { accountId?: number; target?: string; detail?: Record<string, unknown> };
type Entry = { actor: string; action: string } & Info;
type RpcId = string | number;

/** 一次 MCP 工具调用（批量请求里有多个，同时执行） */
type ToolCall = {
  id?: RpcId;
  name: string;
  args: unknown;
  // 工具层是否执行过：工具没注册、参数校验失败时不会执行，由中间件补记
  started: boolean;
  finished: boolean;
  error?: string;
  status?: number;
  // 这次调用产生的业务记录
  entries: Entry[];
};

/**
 * 一个请求的审计上下文：请求内调用的 audit() 先暂存，请求结束时补上状态码、耗时、IP 后统一写入；
 * 请求内没有任何业务记录时，由中间件按规则补一条通用记录（见 auditRequests）。
 */
type RequestAudit = {
  source: AuditSource;
  ip: string;
  userAgent?: string;
  entries: Entry[];
  // 请求已结束：之后才调用 audit() 的（请求里启动的定时器、后台任务会继承上下文）直接写入
  done?: boolean;
  // 网页上的高频小操作（标记已读、星标）不记录通用请求
  skip?: boolean;
  // MCP 工具调用，按请求里的顺序
  calls: ToolCall[];
  // 请求的记录已经写入：之后才跑完的工具调用（批量里 id 重复时 SDK 会提前返回响应）用它单独写入
  writeLate?: (call: ToolCall) => void;
};

const store = new AsyncLocalStorage<RequestAudit>();
// 当前所在的工具调用：批量请求里的调用同时执行，靠它区分业务记录和结果属于哪一次
const callStore = new AsyncLocalStorage<ToolCall>();

/** 记录写操作（发信、审批、移动等），失败不影响主流程 */
export function audit(actor: string, action: string, info: Info = {}) {
  const ctx = store.getStore();
  const call = callStore.getStore();
  if (ctx && (!ctx.done || (call && !call.finished))) {
    (call ?? ctx).entries.push({ actor, action, ...info });
    return;
  }
  write([{ actor, action, ...info, source: ctx ? ctx.source : 'system', ip: ctx?.ip, userAgent: ctx?.userAgent }]);
}

/** 当前请求不记录通用请求日志（已有业务记录的不受影响） */
export function skipRequestAudit() {
  const ctx = store.getStore();
  if (ctx) ctx.skip = true;
}

type ToolOutcome = { error?: string; status: number };

/** MCP 工具包装层调用：执行一次工具调用，期间的业务记录和用 record 报告的结果都算在这次调用上 */
export async function auditToolCall<T>(name: string, args: unknown, id: RpcId | undefined, run: (record: (outcome: ToolOutcome) => void) => Promise<T>): Promise<T> {
  const ctx = store.getStore();
  if (!ctx) return run(() => {});
  let call = ctx.calls.find((x) => !x.started && x.id === id && x.name === name);
  if (!call) {
    call = { id, name, args, started: true, finished: false, entries: [] };
    ctx.calls.push(call);
  }
  const current = call;
  current.started = true;
  current.args = args;
  try {
    return await callStore.run(current, () => run((outcome) => Object.assign(current, outcome)));
  } finally {
    current.finished = true;
    ctx.writeLate?.(current);
  }
}

type Row = typeof auditLogs.$inferInsert;

function write(rows: Row[]) {
  if (!rows.length) return;
  void db
    .insert(auditLogs)
    .values(rows)
    .catch((err) => console.warn('[audit] 写入失败', loggableError(err)));
}

// ---- 脱敏 ----

// 密码、密钥、令牌一律不记；邮件正文、对话内容只记长度
const SECRET = /webhook|pass|secret|token|apikey|api_key|authorization|credential|cookie|private|^key$|^code$|^auth$|^endpoint$|verifier/i;
const CONTENT = /^(html|text|body|content|htmlbody|textbody|messages|prompt|system|content_base64)$/i;

/** hide：在通知渠道配置里，字符串一律隐藏（见 sanitizeChannel） */
export function sanitize(value: unknown, depth = 0, hide = false): unknown {
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
  if (hide && typeof value === 'string') return value && '[已隐藏]';
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…（共 ${value.length} 字）` : value;
  if (depth >= 4) return '…';
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((v) => sanitize(v, depth + 1, hide));
    return value.length > 20 ? [...items, `…（共 ${value.length} 项）`] : items;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      if (SECRET.test(k)) out[k] = v === undefined || v === null || v === '' ? v : '[已隐藏]';
      else if (k.toLowerCase() === 'headers' && v && typeof v === 'object' && !Array.isArray(v))
        out[k] = Object.keys(v as Record<string, unknown>).slice(0, 40);
      else if (CONTENT.test(k) && v !== null && v !== undefined)
        out[k] = typeof v === 'string' ? `[${v.length} 字]` : Array.isArray(v) ? `[${v.length} 项]` : '[已省略]';
      else out[k] = sanitize(v, depth + 1, hide || k.toLowerCase() === 'config');
    }
    return out;
  }
  return String(value);
}

const CHANNEL_PATH = /^\/api\/admin\/channels(\/|$)/;
const CHANNEL_FIELDS = new Set(['id', 'name', 'type', 'events', 'enabled']);

/**
 * 通知渠道的请求体：Webhook、推送地址本身就是密钥，拿到就能往群里发消息，配置（config）只留字段名。
 * 校验失败的请求也会记录，地址可能填错了字段或层级，所以认识的字段之外、以及带网址的值也都隐藏。
 */
export function sanitizeChannel(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return sanitize(body, 0, true);
  const plain = ([k, v]: [string, unknown]) => CHANNEL_FIELDS.has(k) && !JSON.stringify(v)?.includes('://');
  const entries = Object.entries(body);
  return {
    ...(sanitize(Object.fromEntries(entries.filter(plain))) as object),
    ...(sanitize(Object.fromEntries(entries.filter((e) => !plain(e))), 0, true) as object),
  };
}

// ---- 请求中间件 ----

const asArray = <T>(v: T | T[]) => (Array.isArray(v) ? v : [v]);

/** 预读 MCP 请求里的 tools/call，单条和批量都支持（读的是副本，不影响 SDK 读取请求体） */
async function toolCallsOf(req: Request): Promise<ToolCall[]> {
  if (!(req.headers.get('content-type') ?? '').includes('json')) return [];
  try {
    type Message = { id?: RpcId; method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null;
    const calls: ToolCall[] = [];
    for (const msg of asArray((await req.clone().json()) as Message | Message[])) {
      if (msg?.method !== 'tools/call' || typeof msg.params?.name !== 'string') continue;
      calls.push({ id: msg.id, name: msg.params.name.slice(0, 100), args: msg.params.arguments, started: false, finished: false, entries: [] });
    }
    return calls;
  } catch {
    return [];
  }
}

/** MCP 响应里每个请求 id 的错误文字：JSON-RPC error 或工具返回的 isError 内容 */
async function rpcErrorsOf(res: Response) {
  const errors = new Map<RpcId | undefined, string>();
  try {
    type Reply = { id?: RpcId; error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[] } };
    for (const r of asArray((await res.clone().json()) as Reply | Reply[])) {
      const text = r.error?.message ?? (r.result?.isError ? r.result.content?.[0]?.text : undefined);
      if (text) errors.set(r.id, text);
    }
  } catch {
    // 没有响应体（只有通知）或不是 JSON
  }
  return errors;
}

/**
 * 客户端 IP：优先反向代理写入的 X-Real-IP，其次 X-Forwarded-For 的最后一跳
 * （前面的条目由客户端自己填写，可以伪造），最后是直连地址
 */
export function requestIp(c: Context) {
  const real = c.req.header('x-real-ip')?.trim();
  if (real) return real;
  const last = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
  return last || (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress || 'local';
}

function actorFor(auth: AuthContext | undefined) {
  if (!auth) return 'anonymous';
  if (auth.actor) return auth.actor;
  if (auth.kind === 'apiKey') return `key:${auth.apiKeyId}`;
  if (auth.kind === 'oauth') return `oauth:${auth.oauth?.authorizationId}`;
  return `user:${auth.userId}`;
}

async function readJson(c: Context) {
  if (!(c.req.header('content-type') ?? '').includes('application/json')) return undefined;
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

async function errorOf(res: Response) {
  if (res.status < 400 || !(res.headers.get('content-type') ?? '').includes('json')) return undefined;
  try {
    const body = (await res.clone().json()) as { error?: unknown };
    return typeof body.error === 'string' ? body.error.slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 审计中间件，挂在 /api/*、/mcp、/oauth/* 上：
 * - 开放接口（API Key、OAuth 令牌）：每个请求都记录，包括只读请求；MCP 按工具调用记录，批量请求里的每个调用各记各的
 * - 网页后台（登录会话）：只记录写操作
 * - 带了 Authorization 头但认证失败（401）的请求也记录，便于发现泄露或失效的密钥
 * 请求里已有业务记录（rule.create、messages.archive 等）时不再补通用记录，只给业务记录补上下文
 */
export function auditRequests(source: AuditSource): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const started = Date.now();
    const ctx: RequestAudit = { source, ip: requestIp(c), userAgent: c.req.header('user-agent')?.slice(0, 300), entries: [], calls: [] };
    if (source === 'mcp' && c.req.method === 'POST') ctx.calls = await toolCallsOf(c.req.raw);
    try {
      await store.run(ctx, next);
    } finally {
      ctx.done = true;
    }

    const status = c.res.status;
    const auth = c.get('auth') as AuthContext | undefined;
    const open = auth?.kind === 'apiKey' || auth?.kind === 'oauth';
    // /api/* 下没有带 Authorization 头的请求来自网页（登录会话、登录页）
    const finalSource: AuditSource = source === 'api' && !open && c.req.header('authorization') === undefined ? 'web' : source;
    ctx.source = finalSource;
    const base = { source: finalSource, ip: ctx.ip, userAgent: ctx.userAgent, durationMs: Date.now() - started };
    const actor = actorFor(auth);
    // 业务记录：补上状态码和上下文
    const entryRows: Row[] = ctx.entries.map((e) => ({ ...e, ...base, status }));

    // MCP 工具调用：有业务记录的写业务记录并带上工具名，没有的写一条 mcp.call
    const callRows = (call: ToolCall): Row[] => {
      const callStatus = call.status ?? status;
      if (call.entries.length) return call.entries.map((e) => ({ ...e, ...base, status: callStatus, detail: { ...e.detail, tool: call.name } }));
      const detail = { args: sanitize(call.args), ...(call.error ? { error: call.error.slice(0, 300) } : {}) };
      return [{ actor, action: 'mcp.call', target: call.name, ...base, status: callStatus, detail }];
    };
    if (ctx.calls.some((x) => x.started) || (ctx.calls.length && status < 400)) {
      const errors = ctx.calls.every((x) => x.started) ? undefined : await rpcErrorsOf(c.res);
      // 从这里到 write 之间没有 await：还没跑完的调用要么在这里写入，要么跑完后由 writeLate 写入
      ctx.writeLate = (call) => write(callRows(call));
      write([
        ...entryRows,
        ...ctx.calls.flatMap((x) => {
          if (x.started) return x.finished ? callRows(x) : [];
          return callRows({ ...x, status: 400, error: errors?.get(x.id) ?? '工具没有执行' });
        }),
      ]);
      return;
    }

    if (entryRows.length) {
      write(entryRows);
      return;
    }

    const method = c.req.method;
    const authFailed = status === 401 && c.req.header('authorization') !== undefined;
    if (authFailed) {
      write([{ actor: 'anonymous', action: 'auth.token_invalid', target: c.req.path, ...base, status, detail: { method } }]);
      return;
    }
    if (source === 'mcp') {
      // MCP 的 initialize、tools/list 等协议消息不记录；HTTP 层因权限不足拒绝的工具调用要记
      if (status === 403 && open) write([{ actor, action: 'mcp.denied', ...base, status, detail: { error: await errorOf(c.res) } }]);
      return;
    }
    if (source === 'oauth' || ctx.skip || !auth) return;
    if (!open && (method === 'GET' || method === 'HEAD' || method === 'OPTIONS')) return;

    const body = method === 'GET' || method === 'HEAD' ? undefined : await readJson(c);
    const query = c.req.queries();
    const error = await errorOf(c.res);
    const detail: Record<string, unknown> = {};
    if (Object.keys(query).length) detail.query = sanitize(Object.fromEntries(Object.entries(query).map(([k, v]) => [k, v.length > 1 ? v : v[0]])));
    if (body !== undefined) detail.body = CHANNEL_PATH.test(c.req.path) ? sanitizeChannel(body) : sanitize(body);
    else if ((c.req.header('content-type') ?? '').includes('multipart/form-data')) detail.body = '[文件上传]';
    if (error) detail.error = error;
    write([
      {
        actor,
        action: `${method} ${routePath(c) || c.req.path}`,
        target: c.req.path,
        ...base,
        status,
        detail: Object.keys(detail).length ? detail : undefined,
      },
    ]);
  };
}

// ---- 保留期限 ----

export const AUDIT_SETTINGS_KEY = 'audit';
export const DEFAULT_RETENTION_DAYS = 180;

export async function auditRetentionDays() {
  const row = await db.query.settings.findFirst({ where: (s, { eq }) => eq(s.key, AUDIT_SETTINGS_KEY) });
  const days = (row?.value as { retentionDays?: unknown } | undefined)?.retentionDays;
  return typeof days === 'number' && days >= 0 ? days : DEFAULT_RETENTION_DAYS;
}

/** 删除超过保留天数的审计日志；0 表示永久保留 */
export async function purgeAuditLogs() {
  const days = await auditRetentionDays();
  if (!days) return 0;
  const cutoff = new Date(Date.now() - days * 86_400_000);
  const removed = await db.delete(auditLogs).where(lt(auditLogs.createdAt, cutoff)).returning({ id: auditLogs.id });
  return removed.length;
}
