import { existsSync } from 'node:fs';
import path from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { etag } from 'hono/etag';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { ZodError } from 'zod';
import { adminRoutes } from './api/admin.js';
import { authRoutes } from './api/auth.js';
import { automationAdminRoutes, channelListRoutes, rulesRoutes } from './api/automation.js';
import { labelAdminRoutes } from './api/labels.js';
import { analyticsRoutes, reportsAdminRoutes, reportsRoutes } from './api/reports.js';
import { securityAdminRoutes } from './api/security-admin.js';
import { assistantRoutes } from './api/assistant.js';
import { oauthAdminRoutes, oauthRoutes } from './api/oauth.js';
import { v1Routes } from './api/v1.js';
import { config } from './config.js';
import { L, localeMiddleware, t } from './i18n/index.js';
import { errorMessage, loggableError } from './lib/db-errors.js';
import { auditRequests } from './lib/audit.js';
import { mcpRoutes } from './mcp/server.js';
import { mcpOAuthAdminRoutes } from './api/mcp-oauth-admin.js';
import { auditAdminRoutes } from './api/audit-admin.js';
import { updateRoutes } from './api/updates.js';
import { oauthRoutes as mcpOAuthRoutes } from './oauth/routes.js';
import { ActionError } from './services/actions.js';
import { AiBudgetExceeded } from './services/ai-budget.js';
import { AiQueueFullError } from './services/ai-limit.js';
import { describeImapError } from './sync/imap.js';

const MB = 1024 * 1024;

const IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * 前端静态文件的缓存策略：/assets 下的文件名带内容哈希，永久缓存；其他（index.html、manifest、图标）
 * 每次向服务器确认，带 ETag，没变就回 304。
 */
const staticCacheControl: MiddlewareHandler = async (c, next) => {
  await next();
  const { status, headers } = c.res;
  if (status !== 200 && status !== 206 && status !== 304) return;
  headers.set('Cache-Control', c.req.path.startsWith('/assets/') ? IMMUTABLE : 'no-cache');
  if (c.req.path.endsWith('.webmanifest') && status !== 304) headers.set('Content-Type', 'application/manifest+json');
};

/** /assets 不需要 ETag（地址变了内容才变）；HEAD 没有响应体、分段请求只有一部分，算出的 ETag 都不对 */
const staticEtag = (): MiddlewareHandler => {
  const tag = etag();
  return (c, next) => (c.req.method !== 'GET' || c.req.path.startsWith('/assets/') || c.req.header('range') ? next() : tag(c, next));
};

/**
 * 请求体大小上限，在任何读取请求体的中间件（审计、解析）之前生效，未登录的请求也不能用超大请求体耗尽内存。
 * 上传附件按附件上限；草稿正文和邮箱签名可以内嵌图片（bodyHtml 最长约 12 MB、签名 200 万字符），
 * 这两类接口和 MCP（工具参数里可以带 Base64 附件）放宽到 16 MB；其他接口 2 MB。
 */
function requestBodyLimits(): MiddlewareHandler {
  const onError = (c: Context) => c.json({ error: L('请求内容过大', 'Request body too large') }, 413);
  const upload = bodyLimit({ maxSize: config.maxAttachmentBytes + MB, onError });
  const draft = bodyLimit({ maxSize: 16 * MB, onError });
  const mcp = bodyLimit({ maxSize: config.maxMcpRequestBytes, onError });
  const normal = bodyLimit({ maxSize: 2 * MB, onError });
  return (c, next) => {
    const p = c.req.path;
    if (/^\/api\/v1\/drafts\/[^/]+\/attachments\/?$/.test(p)) return upload(c, next);
    if (p.startsWith('/api/v1/drafts') || /^\/api\/admin\/accounts\/[^/]+\/signature\/?$/.test(p)) return draft(c, next);
    if (p === '/mcp') return mcp(c, next);
    return normal(c, next);
  };
}

/** 组装 HTTP 应用（不启动同步、发件等后台任务，测试可以直接使用） */
export function createApp() {
  const app = new Hono();

  app.use('*', localeMiddleware);
  app.use('*', requestBodyLimits());
  app.use('/api/*', logger());
  // 只压缩接口的 JSON：事件流（text/event-stream）、附件等原样流式返回，/mcp 不经过这里
  app.use('/api/*', compress({ contentTypeFilter: /^application\/json\b/i }));
  app.use('*', secureHeaders({ crossOriginEmbedderPolicy: false, contentSecurityPolicy: undefined }));

  // 审计：开放接口每次调用都记录，网页后台记录写操作（规则见 lib/audit.ts）
  app.use('/api/*', auditRequests('api'));
  app.use('/mcp', auditRequests('mcp'));
  app.use('/oauth/*', auditRequests('oauth'));

  app.get('/healthz', (c) => c.json({ ok: true }));
  app.route('/api/auth', authRoutes);
  app.route('/api/admin', adminRoutes);
  app.route('/api/admin', automationAdminRoutes);
  app.route('/api/admin', labelAdminRoutes);
  app.route('/api/admin', reportsAdminRoutes);
  app.route('/api/admin', securityAdminRoutes);
  app.route('/api/admin', assistantRoutes);
  app.route('/api/admin', oauthAdminRoutes);
  app.route('/api/oauth', oauthRoutes);
  app.route('/api/v1/reports', reportsRoutes);
  app.route('/api/v1/analytics', analyticsRoutes);
  app.route('/api/v1/rules', rulesRoutes);
  app.route('/api/v1/channels', channelListRoutes);
  app.route('/api/v1', v1Routes);
  app.route('/mcp', mcpRoutes);
  // MCP OAuth：受保护资源 / 授权服务器元数据、协议端点和登录同意页（未启用时全部 404）
  app.route('/', mcpOAuthRoutes);
  app.route('/api/admin', mcpOAuthAdminRoutes);
  app.route('/api/admin', auditAdminRoutes);
  app.route('/api/admin', updateRoutes);
  app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

  app.onError((err, c) => {
    if (err instanceof AiBudgetExceeded) {
      c.header('X-DaMail-AI-Budget', 'exhausted');
      return c.json({ code: 'ai_budget_exceeded', error: err.message }, 409);
    }
    if (err instanceof ActionError) return c.json({ error: err.message }, err.status);
    if (err instanceof ZodError) return c.json({ error: err.issues[0]?.message ?? t().common.invalidParams }, 400);
    // AI 排队已满是暂时的，提示客户端稍后重试
    if (err instanceof AiQueueFullError) {
      c.header('Retry-After', '30');
      return c.json({ error: err.message }, 503);
    }
    // IMAP 写操作失败（服务器拒绝、断线等）
    if ((err as { responseText?: string }).responseText || (err as { code?: string }).code?.startsWith?.('E'))
      return c.json({ error: t().common.mailServerFailed(describeImapError(err)) }, 502);
    console.error('[http]', loggableError(err));
    return c.json({ error: errorMessage(err) }, 500);
  });

  // 生产环境由后端直接托管前端静态文件（SPA 回退到 index.html）
  if (config.webDist && existsSync(config.webDist)) {
    const root = path.relative(process.cwd(), config.webDist);
    // precompressed：构建时生成的 .br / .gz（web/scripts/precompress.mjs）按 Accept-Encoding 直接返回
    app.use('/*', staticCacheControl, staticEtag());
    app.use('/*', serveStatic({ root, precompressed: true }));
    // 部署新版本后旧分包没了：回 404，不能回 index.html（页面收到后会刷新一次）
    app.get('/assets/*', (c) => c.text('not found', 404, { 'Cache-Control': 'no-store' }));
    app.get('*', serveStatic({ root, path: 'index.html', precompressed: true }));
  }
  // 开发时前端由 Vite 提供：OAuth 回调等直接打到后端的页面跳转转给前端
  else if (!config.webDist) {
    app.get('*', (c) => {
      const url = new URL(c.req.url);
      if (/^\/(api|mcp|oauth|\.well-known)(\/|$)/.test(url.pathname)) return c.notFound();
      return c.redirect(`${config.devWebUrl}${url.pathname}${url.search}`);
    });
  }
  return app;
}
