import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireSession, type AppEnv } from '../auth/index.js';
import { config } from '../config.js';
import { toolCatalog } from '../mcp/server.js';
import { db } from '../db/index.js';
import { accounts, apiKeys, folders, proxies, type SendAlias } from '../db/schema.js';
import { decryptSecret, encryptSecret, generateApiKey, sha256 } from '../lib/crypto.js';
import { errorMessage } from '../lib/db-errors.js';
import { syncEngine } from '../sync/engine.js';
import { describeGraphError, graphJson } from '../sync/graph.js';
import { testImapConnection } from '../sync/imap.js';
import { accountCredentials, type Credentials } from '../services/oauth.js';
import { testSmtpConnection } from '../services/send.js';
import { accountsUsingProxy, listProxies, proxyInput, proxyUrl, proxyUrlById, proxyValues, publicProxy, testProxy } from '../services/proxy.js';
import { providers } from '../sync/providers.js';
import { isGmailAllMail } from '../sync/status.js';
import { iconDomain, senderIcon } from '../services/sender-icons.js';
import { L } from '../i18n/index.js';
import { removeAccountRaw } from '../services/raw-gc.js';
import { accountOrder, saveAccountOrder } from '../services/account-order.js';

const sendAliasInput = z.object({
  email: z
    .string()
    .trim()
    .email({ error: () => L('别名邮箱格式不正确', 'Invalid alias email address') }),
  name: z.string().trim().max(100).nullish(),
});

const accountInput = z.object({
  name: z.string().trim().min(1).max(100),
  email: z
    .string()
    .trim()
    .email({ error: () => L('邮箱格式不正确', 'Invalid email address') }),
  displayName: z.string().trim().max(100).nullish(),
  aliases: z.array(sendAliasInput).max(50).default([]),
  provider: z.string().default('custom'),
  color: z.string().nullish(),
  imapHost: z
    .string()
    .trim()
    .min(1, { error: () => L('请填写 IMAP 服务器', 'Enter the IMAP server') }),
  imapPort: z.coerce.number().int().min(1).max(65535),
  imapSecure: z.boolean(),
  smtpHost: z.string().trim().nullish(),
  smtpPort: z.coerce.number().int().min(1).max(65535).nullish(),
  smtpSecure: z.boolean().nullish(),
  username: z.string().trim().min(1),
  secret: z.string().min(1, { error: () => L('请填写授权码 / 密码', 'Enter the authorization code / password') }),
  // 0 表示全部历史；显式天数仍保留合理上限。
  syncSinceDays: z.coerce.number().int().min(0).max(36500).default(90),
  // 轮询间隔（秒），null 用默认；最短 1 分钟，避免频繁连接被邮件服务商限流
  pollIntervalSec: z
    .number()
    .int()
    .min(60, { error: () => L('同步间隔至少 1 分钟', 'The sync interval must be at least 1 minute') })
    .max(86_400)
    .nullish(),
  proxyId: z.number().int().positive().nullish(),
  enabled: z.boolean().default(true),
});

// 汇总文件夹里的邮件都是其他文件夹里的副本，批量开启时跳过。
// Gmail 的「重要」没有识别出用途，但 [Gmail] 下面除了系统文件夹只有它。与 sync/status.ts 的 isAggregateFolder 一致
const isAggregate = sql`(coalesce(${folders.specialUse}, '') IN ('\\All', '\\Flagged')
  OR (${folders.specialUse} IS NULL AND ${folders.path} ~ '^\\[(Gmail|Google Mail)\\]/'))`;

// 与 isGmailAllMail 一致
const isGmailAll = sql`(${folders.specialUse} = '\\All' AND ${folders.path} ~ '^\\[(Gmail|Google Mail)\\]/')`;

/** 开启该邮箱已有的全部文件夹，返回这次开启的数量 */
async function enableAllFolders(tx: Pick<typeof db, 'update'>, accountId: number) {
  const rows = await tx
    .update(folders)
    .set({ syncEnabled: true })
    .where(and(eq(folders.accountId, accountId), eq(folders.syncEnabled, false), sql`NOT ${isAggregate}`))
    .returning({ id: folders.id });
  // Gmail 没有归档文件夹，已归档的邮件不在上面开启的文件夹里，单独开启
  const archived = await tx
    .update(folders)
    .set({ syncArchived: true })
    .where(and(eq(folders.accountId, accountId), eq(folders.syncEnabled, false), eq(folders.syncArchived, false), isGmailAll))
    .returning({ id: folders.id });
  return rows.length + archived.length;
}

const API_SCOPES = ['read', 'organize', 'draft', 'send', 'automation'] as const;

const accountUpdate = accountInput.partial().extend({
  // Zod 4 的 optional 字段仍会应用内层 default；PATCH 缺失字段必须保持原值。
  aliases: accountInput.shape.aliases.unwrap().optional(),
  provider: accountInput.shape.provider.unwrap().optional(),
  syncSinceDays: accountInput.shape.syncSinceDays.unwrap().optional(),
  enabled: accountInput.shape.enabled.unwrap().optional(),
  secret: z.string().optional(),
});

function normalizeAliases(
  list: z.infer<typeof sendAliasInput>[],
  primaryEmail: string,
): { ok: true; aliases: SendAlias[] } | { ok: false; error: string } {
  const primary = primaryEmail.toLowerCase();
  const seen = new Set<string>();
  const out: SendAlias[] = [];
  for (const item of list) {
    const email = item.email.trim().toLowerCase();
    if (email === primary) {
      return { ok: false, error: L(`发件别名不能与主邮箱相同：${email}`, `Sending alias cannot match the primary email: ${email}`) };
    }
    if (seen.has(email)) {
      return { ok: false, error: L(`发件别名重复：${email}`, `Duplicate sending alias: ${email}`) };
    }
    seen.add(email);
    const name = item.name?.trim();
    out.push(name ? { email, name } : { email });
  }
  return { ok: true, aliases: out };
}

function publicAccount(a: typeof accounts.$inferSelect) {
  const { secretEnc: _secret, ...rest } = a;
  return rest;
}

function badRequest(err: z.ZodError) {
  return { error: err.issues[0]?.message ?? L('参数错误', 'Invalid parameters') };
}

export const adminRoutes = new Hono<AppEnv>()
  .use(requireSession())
  .get('/providers', (c) => c.json(providers))
  // 邮箱表单里「同步间隔：默认（N 分钟）」用
  .get('/sync-defaults', (c) => c.json({ pollIntervalSec: Math.round(config.pollIntervalMs / 1000) }))

  // 发件人品牌图标，查不到时前端显示名字首字母
  .get('/icons/:domain', async (c) => {
    const domain = iconDomain(c.req.param('domain'));
    const headers = { 'content-security-policy': "default-src 'none'" };
    if (!domain) return c.body(null, 404, { ...headers, 'cache-control': 'private, max-age=604800' });
    try {
      const icon = await senderIcon(domain);
      if (!icon) return c.body(null, 404, { ...headers, 'cache-control': 'private, max-age=86400' });
      return c.body(new Uint8Array(icon.body), 200, { ...headers, 'content-type': icon.type, 'cache-control': 'private, max-age=604800' });
    } catch {
      return c.body(null, 502, { ...headers, 'cache-control': 'private, max-age=300' });
    }
  })

  .get('/accounts', async (c) => {
    const rows = await db.select().from(accounts).orderBy(...accountOrder(c.var.auth.userId));
    return c.json(rows.map(publicAccount));
  })
  .put('/accounts/order', async (c) => {
    const parsed = z.object({ ids: z.array(z.number().int().positive()) }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json(badRequest(parsed.error), 400);
    const { ids } = parsed.data;
    if (new Set(ids).size !== ids.length) return c.json({ error: L('邮箱不能重复', 'Duplicate mail accounts') }, 400);
    if (!(await saveAccountOrder(c.var.auth.userId, ids))) {
      return c.json({ error: L('邮箱列表已变更，请重新排序', 'The account list has changed. Please reorder it again.') }, 409);
    }
    return c.json({ ok: true });
  })
  .post('/accounts/test', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    // 编辑已有账户时可以不重新输入密码
    let creds: Credentials | undefined = body.secret ? { password: String(body.secret) } : undefined;
    if (!creds && body.id) {
      const existing = await db.query.accounts.findFirst({ where: eq(accounts.id, Number(body.id)) });
      // Graph 账户没有 IMAP/SMTP，直接列文件夹试一下（代理按表单里当前选的）
      if (existing?.protocol === 'graph') {
        try {
          const page = await graphJson<{ value: Array<{ displayName: string }> }>(
            { ...existing, proxyId: Number(body.proxyId) || null },
            '/me/mailFolders?$select=displayName&$top=100',
          );
          return c.json({ ok: true, graph: true, folders: page.value.map((f) => ({ path: f.displayName })), idle: false, condstore: false });
        } catch (err) {
          return c.json({ ok: false, error: describeGraphError(err) });
        }
      }
      if (existing) {
        try {
          creds = await accountCredentials(existing);
        } catch (err) {
          return c.json({ ok: false, error: errorMessage(err) });
        }
      }
    }
    if (!body.imapHost || !body.username || !creds)
      return c.json({ ok: false, error: L('请填写服务器、用户名和授权码', 'Enter the server, username and authorization code') }, 400);
    const proxy = await proxyUrlById(Number(body.proxyId) || null);
    const result = await testImapConnection({
      host: String(body.imapHost),
      port: Number(body.imapPort ?? 993),
      secure: body.imapSecure !== false,
      username: String(body.username),
      ...creds,
      proxy,
    });
    if (!result.ok || !body.smtpHost) return c.json(result);
    const smtp = await testSmtpConnection({
      host: String(body.smtpHost),
      port: Number(body.smtpPort ?? 465),
      secure: body.smtpSecure !== false,
      username: String(body.username),
      ...creds,
      proxy,
    });
    return c.json({ ...result, smtp });
  })
  .post('/accounts', async (c) => {
    const parsed = accountInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json(badRequest(parsed.error), 400);
    const { secret, aliases, ...data } = parsed.data;
    const primaryEmail = data.email.toLowerCase();
    const normalized = normalizeAliases(aliases, primaryEmail);
    if (!normalized.ok) return c.json({ error: normalized.error }, 400);
    const [row] = await db
      .insert(accounts)
      .values({ ...data, email: primaryEmail, aliases: normalized.aliases, secretEnc: encryptSecret(secret) })
      .returning();
    if (row!.enabled) syncEngine.startAccount(row!.id);
    return c.json(publicAccount(row!), 201);
  })
  .patch('/accounts/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const parsed = accountUpdate.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json(badRequest(parsed.error), 400);
    const existing = await db.query.accounts.findFirst({ where: eq(accounts.id, id) });
    if (!existing) return c.json({ error: 'not found' }, 404);
    const { secret, aliases, ...data } = parsed.data;
    const patch: Partial<typeof accounts.$inferInsert> = { ...data };
    const effectiveEmail = (data.email ?? existing.email).toLowerCase();
    if (data.email) patch.email = effectiveEmail;
    if (aliases !== undefined) {
      const normalized = normalizeAliases(aliases, effectiveEmail);
      if (!normalized.ok) return c.json({ error: normalized.error }, 400);
      patch.aliases = normalized.aliases;
    } else if (data.email && existing.aliases.some((a) => a.email.toLowerCase() === effectiveEmail)) {
      patch.aliases = existing.aliases.filter((a) => a.email.toLowerCase() !== effectiveEmail);
    }
    // 填了新密码就改回密码认证和 IMAP 收信（OAuth 账户重新授权走 /api/oauth）
    if (secret) Object.assign(patch, { secretEnc: encryptSecret(secret), authType: 'password', protocol: 'imap' });
    const backfill =
      data.syncSinceDays !== undefined && existing.syncSinceDays !== 0 &&
      (data.syncSinceDays === 0 || data.syncSinceDays > existing.syncSinceDays);
    // 等正在运行的同步退出，避免它覆盖重置后的进度。
    if (backfill) await syncEngine.stopAccount(id);
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx.update(accounts).set(patch).where(eq(accounts.id, id)).returning();
      // Graph 的 lastUid 是本地 UID 分配计数器（nextUid），归零会让新导入的历史邮件撞上已有 UID，只能清 delta 游标。
      if (backfill) {
        const reset = updated!.protocol === 'graph' ? { deltaLink: null } : { lastUid: 0, highestModseq: null, deltaLink: null };
        await tx.update(folders).set(reset).where(eq(folders.accountId, id));
      }
      return updated!;
    }).catch((err) => {
      if (backfill && existing.enabled) syncEngine.startAccount(id);
      throw err;
    });
    if (row.enabled) await syncEngine.restartAccount(id);
    else await syncEngine.stopAccount(id);
    return c.json(publicAccount(row));
  })
  // 签名单独保存：不需要重启同步
  .put('/accounts/:id/signature', async (c) => {
    const id = Number(c.req.param('id'));
    const parsed = z.object({ signatureHtml: z.string().max(2_000_000).nullable() }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json(badRequest(parsed.error), 400);
    const html = parsed.data.signatureHtml?.trim() || null;
    const [row] = await db.update(accounts).set({ signatureHtml: html }).where(eq(accounts.id, id)).returning();
    if (!row) return c.json({ error: 'not found' }, 404);
    return c.json(publicAccount(row));
  })
  .delete('/accounts/:id', async (c) => {
    const id = Number(c.req.param('id'));
    await syncEngine.stopAccount(id);
    await db.delete(accounts).where(eq(accounts.id, id));
    // 邮件记录随邮箱级联删除，原始邮件文件也一起删掉
    await removeAccountRaw(id).catch((err) => console.warn(`[raw] 删除邮箱 ${id} 的原始邮件失败`, err));
    return c.json({ ok: true });
  })
  .post('/accounts/sync', async (c) => {
    if (!config.syncEnabled) {
      return c.json({ error: L('同步已关闭（SYNC_ENABLED=false）', 'Sync is disabled (SYNC_ENABLED=false)') }, 409);
    }
    const { count } = await syncEngine.syncAll();
    return c.json({ ok: true, count });
  })
  .post('/accounts/:id/sync', (c) => {
    if (!config.syncEnabled) {
      return c.json({ error: L('同步已关闭（SYNC_ENABLED=false）', 'Sync is disabled (SYNC_ENABLED=false)') }, 409);
    }
    syncEngine.syncNow(Number(c.req.param('id')));
    return c.json({ ok: true });
  })
  // 一次开启该邮箱的全部文件夹
  .post('/accounts/:id/folders/enable-all', async (c) => {
    const id = Number(c.req.param('id'));
    const account = await db.query.accounts.findFirst({ where: eq(accounts.id, id), columns: { id: true } });
    if (!account) return c.json({ error: 'not found' }, 404);
    const enabled = await enableAllFolders(db, id);
    if (enabled) syncEngine.syncNow(id);
    return c.json({ enabled });
  })
  // 自动同步所有文件夹：打开时开启已有的文件夹，以后新发现的也自动开启；关闭时不改动已有的文件夹
  .put('/accounts/:id/auto-sync-folders', async (c) => {
    const id = Number(c.req.param('id'));
    const body = z.object({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json(badRequest(body.error), 400);
    const auto = body.data.enabled;
    const enabled = await db.transaction(async (tx) => {
      const [row] = await tx.update(accounts).set({ autoSyncFolders: auto }).where(eq(accounts.id, id)).returning({ id: accounts.id });
      if (!row) return null;
      return auto ? enableAllFolders(tx, id) : 0;
    });
    if (enabled === null) return c.json({ error: 'not found' }, 404);
    // 顺便刷新文件夹列表，刚在服务器上新建的不用等下一轮
    if (auto) syncEngine.syncNow(id);
    return c.json({ autoSyncFolders: auto, enabled });
  })
  .patch('/folders/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const body = z
      .object({ syncEnabled: z.boolean().optional(), syncArchived: z.boolean().optional() })
      .refine((b) => b.syncEnabled !== undefined || b.syncArchived !== undefined, { error: () => L('参数错误', 'Invalid parameters') })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json(badRequest(body.error), 400);
    const { syncEnabled, syncArchived } = body.data;
    if (syncArchived) {
      const folder = await db.query.folders.findFirst({ where: eq(folders.id, id), columns: { path: true, specialUse: true } });
      if (folder && !isGmailAllMail(folder)) return c.json({ error: L('只有 Gmail 的「所有邮件」可以只同步已归档的邮件', "Only Gmail's All Mail can sync archived mail alone") }, 400);
    }
    // 不返回整行：uidValidity / highestModseq 是 BigInt，JSON 序列化不了
    const [row] = await db
      .update(folders)
      .set({ syncEnabled, syncArchived })
      .where(eq(folders.id, id))
      .returning({ id: folders.id, accountId: folders.accountId, syncEnabled: folders.syncEnabled, syncArchived: folders.syncArchived });
    if (!row) return c.json({ error: 'not found' }, 404);
    if (syncEnabled || syncArchived) syncEngine.syncNow(row.accountId);
    return c.json(row);
  })

  .get('/proxies', async (c) => c.json(await listProxies()))
  .post('/proxies', async (c) => {
    const parsed = proxyInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json(badRequest(parsed.error), 400);
    const [row] = await db.insert(proxies).values(proxyValues(parsed.data)).returning();
    return c.json(publicProxy(row!), 201);
  })
  .patch('/proxies/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const parsed = proxyInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json(badRequest(parsed.error), 400);
    const prev = await db.query.proxies.findFirst({ where: eq(proxies.id, id) });
    if (!prev) return c.json({ error: 'not found' }, 404);
    const [row] = await db.update(proxies).set(proxyValues(parsed.data, prev)).where(eq(proxies.id, id)).returning();
    // 用这个代理的邮箱换新地址重连
    for (const a of await accountsUsingProxy(id)) if (a.enabled) await syncEngine.restartAccount(a.id);
    return c.json(publicProxy(row!));
  })
  .delete('/proxies/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const using = await accountsUsingProxy(id);
    // 外键 ON DELETE SET NULL：删掉后这些邮箱改为直连
    await db.delete(proxies).where(eq(proxies.id, id));
    for (const a of using) if (a.enabled) await syncEngine.restartAccount(a.id);
    return c.json({ ok: true });
  })
  // 测试已保存的代理（id）或表单里还没保存的配置；编辑时密码留空就用已保存的
  .post('/proxies/test', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const target = typeof body.target === 'string' && body.target ? body.target : 'imap.gmail.com:993';
    const id = Number(body.id) || null;
    const prev = id ? await db.query.proxies.findFirst({ where: eq(proxies.id, id) }) : undefined;
    let url: string;
    if (body.host) {
      const parsed = proxyInput.safeParse(body);
      if (!parsed.success) return c.json({ ok: false, error: badRequest(parsed.error).error });
      url = proxyUrl(proxyValues(parsed.data, prev));
    } else if (prev) url = proxyUrl(prev);
    else return c.json({ ok: false, error: L('代理不存在', 'Proxy not found') });
    return c.json(await testProxy(url, target));
  })

  .get('/mcp-tools', async (c) => c.json(await toolCatalog()))
  .get('/api-keys', async (c) => {
    const rows = await db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        prefix: apiKeys.prefix,
        scopes: apiKeys.scopes,
        accountIds: apiKeys.accountIds,
        lastUsedAt: apiKeys.lastUsedAt,
        createdAt: apiKeys.createdAt,
        copyable: sql<boolean>`${apiKeys.keyEnc} is not null`,
      })
      .from(apiKeys)
      .where(and(eq(apiKeys.userId, c.var.auth.userId), isNull(apiKeys.revokedAt)))
      .orderBy(desc(apiKeys.id));
    return c.json(rows);
  })
  // 列表不带密钥，复制时单独取
  .get('/api-keys/:id/secret', async (c) => {
    const [row] = await db
      .select({ keyEnc: apiKeys.keyEnc })
      .from(apiKeys)
      .where(and(eq(apiKeys.id, Number(c.req.param('id'))), eq(apiKeys.userId, c.var.auth.userId), isNull(apiKeys.revokedAt)));
    if (!row) return c.json({ error: L('密钥不存在', 'Key not found') }, 404);
    if (!row.keyEnc)
      return c.json({ error: L('创建时没有保存完整密钥，需要重新创建', 'The full key was not saved when it was created; create a new one') }, 404);
    return c.json({ key: decryptSecret(row.keyEnc) });
  })
  .post('/api-keys', async (c) => {
    const body = z
      .object({
        name: z.string().trim().min(1).max(100),
        // read 总是包含；organize 整理邮件，draft 写草稿并提交审批，send 免审批直接发送，automation 管理自动化规则
        scopes: z.array(z.enum(API_SCOPES)).default(['read']),
        accountIds: z.array(z.number().int()).nullish(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json(badRequest(body.error), 400);
    const key = generateApiKey();
    const [row] = await db
      .insert(apiKeys)
      .values({
        userId: c.var.auth.userId,
        name: body.data.name,
        prefix: key.slice(0, 10),
        keyHash: sha256(key),
        keyEnc: encryptSecret(key),
        scopes: [...new Set(['read', ...body.data.scopes])],
        accountIds: body.data.accountIds?.length ? body.data.accountIds : null,
      })
      .returning();
    return c.json({ id: row!.id, name: row!.name, key }, 201);
  })
  // 轮转：名称、权限和账户范围不变，换一个新密钥，旧的立即失效
  .post('/api-keys/:id/rotate', async (c) => {
    const key = generateApiKey();
    const [row] = await db
      .update(apiKeys)
      .set({ prefix: key.slice(0, 10), keyHash: sha256(key), keyEnc: encryptSecret(key), lastUsedAt: null })
      .where(and(eq(apiKeys.id, Number(c.req.param('id'))), eq(apiKeys.userId, c.var.auth.userId), isNull(apiKeys.revokedAt)))
      .returning();
    if (!row) return c.json({ error: L('密钥不存在', 'Key not found') }, 404);
    return c.json({ id: row.id, name: row.name, key });
  })
  .delete('/api-keys/:id', async (c) => {
    await db
      .update(apiKeys)
      .set({ revokedAt: new Date(), keyEnc: null })
      .where(and(eq(apiKeys.id, Number(c.req.param('id'))), eq(apiKeys.userId, c.var.auth.userId)));
    return c.json({ ok: true });
  });
