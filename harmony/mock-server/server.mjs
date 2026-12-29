#!/usr/bin/env node
/**
 * Local mock DaMail upstream server for HarmonyOS acceptance testing.
 * Zero dependencies; implements the subset of the DaMail HTTP API used by web/src,
 * mobile/src and desktop/src: auth/probe, accounts/folders/stats, threads & messages
 * (inline cid PNG + PDF attachment), SSE `/api/v1/events`, and streaming assistant chat
 * `POST /api/admin/assistant/chat`.
 *
 * Usage: node harmony/mock-server/server.mjs [--port 8787]
 * Control: POST /api/mock/new-mail (adds an unread thread & broadcasts messages.new);
 *   optional JSON body `{ "otp": "739251" }` makes it a verification-code mail
 */
import http from 'node:http';
import zlib from 'node:zlib';
import { URL } from 'node:url';

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const PORT = Number(portIdx >= 0 ? args[portIdx + 1] : process.env.MOCK_PORT || 8787);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}
function makePng(width, height, pixelFn) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let off = 0;
  for (let y = 0; y < height; y++) {
    raw[off++] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      raw[off++] = r; raw[off++] = g; raw[off++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const CID_PNG = makePng(64, 40, (x, y) => {
  if (x === 0 || y === 0 || x === 63 || y === 39) return [22, 119, 255];
  if (Math.abs(x - 32) + Math.abs(y - 20) < 12) return [255, 122, 0];
  return [240, 245, 255];
});
const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'ascii',
);

const SESSION_COOKIE = 'dm_session=mock-session-demo';
let sessionCounter = 0;
const sessions = new Set();
let locale = 'zh-CN';
let mailLayout = 'thread';

function nowIso() { return new Date().toISOString(); }

const state = {
  requests: [],
  threads: [
    {
      id: 'thread-welcome-1',
      unread: true,
      subject: '欢迎使用 DaMail（包含 cid 内联图片）',
      snippet: '这是一封来自本地 mock 上游的欢迎邮件，包含 cid: 内联图与 PDF 附件。',
      latestMessageId: 1,
      from: { name: 'DaMail Team', address: 'team@damail.local' },
      to: [{ name: 'Demo User', address: 'demo@example.com' }],
      lastDate: nowIso(),
      messageIds: [1],
      accountIds: [1],
    },
    {
      id: 'thread-report-2',
      unread: true,
      subject: '每周邮件摘要 · 第 49 周',
      snippet: '未读邮件统计与重要联系人摘要（mock 数据）。',
      latestMessageId: 2,
      from: { name: 'DaMail Reports', address: 'reports@damail.local' },
      to: [{ name: 'Demo User', address: 'demo@example.com' }],
      lastDate: new Date(Date.now() - 3600_000).toISOString(),
      messageIds: [2],
      accountIds: [1],
    },
  ],
  messages: {
    1: {
      id: 1,
      threadId: 'thread-welcome-1',
      accountId: 1,
      accountEmail: 'demo@example.com',
      folder: 'INBOX',
      folderSpecialUse: 'inbox',
      messageId: '<welcome-1@damail.local>',
      subject: '欢迎使用 DaMail（包含 cid 内联图片）',
      from: { name: 'DaMail Team', address: 'team@damail.local' },
      to: [{ name: 'Demo User', address: 'demo@example.com' }],
      cc: [],
      replyTo: [],
      date: new Date(Date.now() - 7200_000).toISOString(),
      seen: false,
      flagged: false,
      answered: false,
      text: '这是一封来自本地 mock 上游的欢迎邮件。',
      html:
        '<p>你好，<b>Demo</b>！</p><p>这是一封来自本地 mock DaMail 上游的欢迎邮件。</p>' +
        '<p><img src="cid:damail-logo@mock" alt="DaMail logo" width="128" height="80"></p>' +
        '<p>详情正文用于验证 sandbox iframe 渲染与 <code>cid:</code> 图片改写。</p>',
      attachments: [
        { index: 0, filename: 'damail-logo.png', contentType: 'image/png', size: CID_PNG.length, cid: 'damail-logo@mock', inline: true },
        { index: 1, filename: 'weekly-report.pdf', contentType: 'application/pdf', size: PDF_BYTES.length, cid: null, inline: false },
      ],
      truncated: false,
      size: 2048,
      insight: null,
      labels: [],
      security: { verdict: 'safe', score: 0, signals: [], links: [], auth: null, source: 'rules' },
    },
    2: {
      id: 2,
      threadId: 'thread-report-2',
      accountId: 1,
      accountEmail: 'demo@example.com',
      folder: 'INBOX',
      folderSpecialUse: 'inbox',
      messageId: '<report-2@damail.local>',
      subject: '每周邮件摘要 · 第 49 周',
      from: { name: 'DaMail Reports', address: 'reports@damail.local' },
      to: [{ name: 'Demo User', address: 'demo@example.com' }],
      cc: [],
      replyTo: [],
      date: new Date(Date.now() - 3600_000).toISOString(),
      seen: false,
      flagged: false,
      answered: false,
      text: '未读邮件统计与重要联系人摘要（mock 数据）。',
      html: '<p>未读邮件统计与重要联系人摘要（mock 数据）。</p>',
      attachments: [],
      truncated: false,
      size: 512,
      insight: null,
      labels: [],
      security: { verdict: 'safe', score: 0, signals: [], links: [], auth: null, source: 'rules' },
    },
  },
};

function threadSummary(t) {
  const msgs = t.messageIds.map((id) => state.messages[id]).filter(Boolean);
  const unread = msgs.some((m) => !m.seen);
  return {
    threadId: t.id,
    latestMessageId: t.latestMessageId,
    subject: t.subject,
    snippet: t.snippet,
    from: t.from,
    participants: [t.from.address, ...t.to.map((x) => x.address)],
    lastDate: t.lastDate,
    messageCount: msgs.length,
    unread,
    flagged: false,
    hasAttachments: msgs.some((m) => m.attachments.length > 0),
    accountIds: t.accountIds,
    insight: null,
    risk: null,
    labels: [],
    waiting: null,
  };
}

const sseClients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { /* ignore */ }
  }
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const map = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return map;
}
function isAuthed(req) {
  const c = parseCookies(req);
  return typeof c.dm_session === 'string' && (sessions.has(c.dm_session) || c.dm_session.startsWith('mock-session-demo'));
}
function currentUser() {
  return { id: 1, username: 'demo', locale, mailLayout };
}
function sendBuffer(res, status, buf, headers = {}) {
  res.writeHead(status, { 'cache-control': 'no-store', 'content-length': String(buf.length), ...headers });
  res.end(buf);
}
function send(res, status, body, headers = {}) {
  const isJson = body === undefined || body === null || typeof body === 'object' || typeof body === 'boolean' || typeof body === 'number';
  const payload = isJson ? JSON.stringify(body ?? {}) : String(body);
  res.writeHead(status, {
    'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { resolve({ raw: text }); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const path = url.pathname;
  const method = req.method || 'GET';
  state.requests.push({ method, path: path + url.search, at: Date.now() });
  if (state.requests.length > 500) state.requests.shift();

  // Probe + health
  if (path === '/healthz') return send(res, 200, { ok: true });
  if (path === '/api/auth/status') {
    return send(res, 200, {
      needsSetup: false,
      user: isAuthed(req) ? currentUser() : null,
    });
  }
  if (path === '/api/auth/login' && method === 'POST') {
    const body = await readBody(req);
    if (body.username !== 'demo' || body.password !== 'demo123') {
      return send(res, 401, { error: '用户名或密码错误（mock: demo / demo123）' });
    }
    sessionCounter += 1;
    const sid = `mock-session-demo-${sessionCounter}`;
    sessions.add(sid);
    return send(res, 200, { id: 1, username: 'demo' }, {
      'set-cookie': `dm_session=${sid}; Path=/; HttpOnly; SameSite=Lax`,
    });
  }
  if (path === '/api/auth/setup' && method === 'POST') {
    return send(res, 409, { error: 'Mock server already initialized' });
  }
  if (path === '/api/auth/logout' && method === 'POST') {
    const c = parseCookies(req);
    if (c.dm_session) sessions.delete(c.dm_session);
    return send(res, 200, { ok: true }, { 'set-cookie': 'dm_session=; Path=/; Max-Age=0; HttpOnly' });
  }
  if (path === '/api/auth/locale' && method === 'PUT') {
    const body = await readBody(req);
    if (body.locale === 'en' || body.locale === 'zh-CN') locale = body.locale;
    return send(res, 200, currentUser());
  }
  if (path === '/api/auth/mail-layout' && method === 'PUT') {
    const body = await readBody(req);
    if (body.mailLayout === 'thread' || body.mailLayout === 'list') mailLayout = body.mailLayout;
    return send(res, 200, currentUser());
  }
  if (path === '/api/auth/locale' && method === 'GET') return send(res, 200, currentUser());

  // Mock control endpoints (no auth; local only)
  if (path === '/api/mock/state') {
    return send(res, 200, {
      unread: state.threads.filter((t) => threadSummary(t).unread).length,
      threads: state.threads.map((t) => ({ id: t.id, subject: t.subject, unread: threadSummary(t).unread })),
      sseClients: sseClients.size,
      requests: state.requests.slice(-30),
    });
  }
  if (path === '/api/mock/new-mail' && method === 'POST') {
    const body = await readBody(req);
    const otp = typeof body.otp === 'string' && /^\d{4,8}$/.test(body.otp) ? body.otp : null;
    const id = 100 + state.threads.length + 1;
    const threadId = `thread-mock-${id}`;
    const subject = otp ? `您的登录验证码是 ${otp}` : `新邮件 · 服务器告警 #${id}`;
    state.messages[id] = {
      id, threadId, accountId: 1, accountEmail: 'demo@example.com', folder: 'INBOX', folderSpecialUse: 'inbox',
      messageId: `<mock-${id}@damail.local>`, subject,
      from: { name: 'Alert Bot', address: 'alert@damail.local' },
      to: [{ name: 'Demo User', address: 'demo@example.com' }], cc: [], replyTo: [],
      date: nowIso(), seen: false, flagged: false, answered: false,
      text: otp ? `您的登录验证码是 ${otp}，10 分钟内有效。` : `这是一封由 mock 控制接口触发的新邮件 #${id}。`,
      html: otp ? `<p>您的登录验证码是 <b>${otp}</b>，10 分钟内有效。</p>` : `<p>这是一封由 <b>mock 控制接口</b> 触发的新邮件 #${id}。</p>`,
      attachments: [], truncated: false, size: 400, insight: null, labels: [],
      security: { verdict: 'safe', score: 0, signals: [], links: [], auth: null, source: 'rules' },
    };
    state.threads.unshift({
      id: threadId, unread: true, subject, snippet: otp ? `您的登录验证码是 ${otp}，10 分钟内有效。` : `这是一封由 mock 控制接口触发的新邮件 #${id}。`,
      latestMessageId: id, from: { name: 'Alert Bot', address: 'alert@damail.local' },
      to: [{ name: 'Demo User', address: 'demo@example.com' }], lastDate: nowIso(),
      messageIds: [id], accountIds: [1],
    });
    broadcast('messages.new', { inbox: { count: 1, messages: [{ id, threadId, sender: 'Alert Bot', subject }] } });
    return send(res, 200, { ok: true, id, threadId, subject });
  }

  // Everything below requires auth
  if (!isAuthed(req)) {
    return send(res, 401, { error: 'Unauthorized' });
  }

  if (path === '/api/v1/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\nevent: ready\ndata: {}\n\n');
    sseClients.add(res);
    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* ignore */ }
    }, 15000);
    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
    return undefined;
  }

  if (path === '/api/v1/accounts') {
    return send(res, 200, [{
      id: 1, name: 'Demo Mailbox', email: 'demo@example.com', displayName: 'Demo User', aliases: [],
      provider: 'imap', color: 'blue', enabled: true, status: 'idle', lastError: null,
      lastSyncAt: nowIso(), syncSinceDays: 36500, inboxUnread: state.threads.filter((t) => threadSummary(t).unread).length,
      messageCount: Object.keys(state.messages).length,
    }]);
  }
  if (path === '/api/v1/folders') {
    const folders = [
      { id: 1, path: 'INBOX', name: 'Inbox', delimiter: '/', specialUse: 'inbox', syncEnabled: true, syncArchived: false },
      { id: 2, path: 'Sent', name: 'Sent', delimiter: '/', specialUse: 'sent', syncEnabled: true, syncArchived: false },
      { id: 3, path: 'Drafts', name: 'Drafts', delimiter: '/', specialUse: 'drafts', syncEnabled: true, syncArchived: false },
      { id: 4, path: 'Archive', name: 'Archive', delimiter: '/', specialUse: 'archive', syncEnabled: true, syncArchived: false },
      { id: 5, path: 'Junk', name: 'Junk', delimiter: '/', specialUse: 'junk', syncEnabled: true, syncArchived: false },
      { id: 6, path: 'Trash', name: 'Trash', delimiter: '/', specialUse: 'trash', syncEnabled: true, syncArchived: false },
    ].map((f) => ({ ...f, accountId: 1, totalCount: 2, unreadCount: f.id === 1 ? 2 : 0, localCount: 2, archivedCount: 0, lastSyncAt: nowIso() }));
    return send(res, 200, folders);
  }
  if (path === '/api/v1/stats') {
    const unreadTotal = state.threads.filter((t) => threadSummary(t).unread).length;
    return send(res, 200, {
      receivedToday: 2, importantUnread: 0, inboxUnreadTotal: unreadTotal, followUpsDue: 0,
      unreadTotal, starredTotal: 0, sentTotal: 0, junkTotal: 0, archiveTotal: 0, riskyTotal: 0,
      riskyUnread: 0, allTotal: state.threads.length, waitingTotal: 0, draftsTotal: 0, categories: {}, labels: {},
    });
  }
  if (path === '/api/v1/labels' || path === '/api/v1/categories' || path === '/api/admin/prompts' || path === '/api/admin/proxies') {
    return send(res, 200, []);
  }
  if (path === '/api/v1/reports') return send(res, 200, []);
  if (path === '/api/v1/analytics') {
    return send(res, 200, {
      days: Number(url.searchParams.get('days')) || 7, start: nowIso(), until: nowIso(), bucket: 'day',
      totals: { received: 2, receivedPrev: 0, sent: 0, sentPrev: 0, senders: 2, analyzed: 0, needsReply: 0, replied: 0 },
      series: [], heatmap: [], categories: [], senders: [], domains: [], accounts: [],
      backlog: { d1: 0, d7: 0, d30: 0, older: 0 },
    });
  }
  if (path === '/api/v1/drafts') {
    if (method === 'POST') {
      const body = await readBody(req);
      return send(res, 200, { id: 900 + Math.floor(Math.random() * 50), ...body });
    }
    return send(res, 200, []);
  }
  if (path.startsWith('/api/v1/drafts/')) return send(res, 200, { ok: true });

  if (path === '/api/v1/threads' && method === 'GET') {
    const view = url.searchParams.get('view') || 'inbox';
    let items = state.threads.map(threadSummary);
    if (view === 'unread') items = items.filter((t) => t.unread);
    else if (view === 'waiting') items = [];
    else if (view === 'starred') items = [];
    return send(res, 200, { items, nextCursor: null });
  }
  const threadMatch = /^\/api\/v1\/threads\/([^/]+)$/.exec(path);
  if (threadMatch && method === 'GET') {
    const threadId = decodeURIComponent(threadMatch[1]);
    const t = state.threads.find((x) => x.id === threadId);
    if (!t) return send(res, 404, { error: 'Thread not found' });
    return send(res, 200, {
      threadId: t.id,
      subject: t.subject,
      messages: t.messageIds.map((id) => state.messages[id]).filter(Boolean),
      copyThreadIds: [],
      copiesFlagged: false,
    });
  }
  const msgMatch = /^\/api\/v1\/messages\/(\d+)$/.exec(path);
  if (msgMatch && method === 'GET') {
    const msg = state.messages[Number(msgMatch[1])];
    if (!msg) return send(res, 404, { error: 'Message not found' });
    return send(res, 200, { ...msg, seen: true });
  }
  const attMatch = /^\/api\/v1\/messages\/(\d+)\/attachments\/(\d+)$/.exec(path);
  if (attMatch && method === 'GET') {
    const msg = state.messages[Number(attMatch[1])];
    const att = msg?.attachments.find((a) => a.index === Number(attMatch[2]));
    if (!msg || !att) return send(res, 404, { error: 'Attachment not found' });
    if (att.contentType === 'image/png') {
      return sendBuffer(res, 200, CID_PNG, {
        'content-type': 'image/png',
        'content-disposition': `inline; filename="${att.filename}"`,
      });
    }
    return sendBuffer(res, 200, PDF_BYTES, {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="${att.filename}"`,
    });
  }
  const rawMatch = /^\/api\/v1\/messages\/(\d+)\/raw$/.exec(path);
  if (rawMatch) {
    return send(res, 200, 'From: mock@damail.local\r\nSubject: mock raw\r\n\r\nraw message body', {
      'content-type': 'message/rfc822',
    });
  }
  if (path === '/api/v1/messages/batch' && method === 'POST') {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : [];
    if (body.action === 'read') {
      for (const id of ids) { if (state.messages[id]) state.messages[id].seen = true; }
      for (const t of state.threads) {
        if (t.messageIds.some((id) => ids.includes(id))) t.unread = t.messageIds.some((id) => !state.messages[id]?.seen);
      }
    }
    return send(res, 200, { updated: ids.length });
  }
  if (path === '/api/v1/threads/batch' && method === 'POST') {
    const body = await readBody(req);
    const threadIds = Array.isArray(body.threadIds) ? body.threadIds : [];
    if (body.action === 'read') {
      const wanted = new Set(threadIds);
      for (const t of state.threads) {
        if (!wanted.has(t.id)) continue;
        for (const id of t.messageIds) { if (state.messages[id]) state.messages[id].seen = true; }
        t.unread = false;
      }
      console.log(`[mock] threads/batch read threadIds=[${threadIds.join(',')}]`);
      return send(res, 200, { updated: threadIds.length });
    }
    return send(res, 200, { updated: 0, ok: true });
  }
  if (path === '/api/v1/messages/labels' || path === '/api/v1/threads/labels') {
    const body = await readBody(req);
    if (Array.isArray(body.ids) && body.action === 'read') {
      for (const id of body.ids) { if (state.messages[id]) state.messages[id].seen = true; }
    }
    return send(res, 200, { updated: 1, ok: true });
  }
  if (path.startsWith('/api/v1/messages/') && ['PUT', 'DELETE', 'PATCH', 'POST'].includes(method)) {
    return send(res, 200, { ok: true });
  }
  if (path.startsWith('/api/admin/accounts') || path.startsWith('/api/admin/folders')) {
    return send(res, 200, { ok: true });
  }
  if (path.startsWith('/api/v1/messages/') && method === 'GET') {
    return send(res, 200, { ok: true });
  }

  // Assistant
  if (path === '/api/admin/assistant/models') {
    return send(res, 200, {
      channels: [{ id: 'mock-channel', name: 'Mock Channel', provider: 'anthropic', models: ['mock-model'] }],
      default: { channelId: 'mock-channel', model: 'mock-model', provider: 'anthropic', effort: 'low' },
    });
  }
  if (path === '/api/admin/assistant/conversations' && method === 'GET') {
    return send(res, 200, { items: [] });
  }
  if (path.startsWith('/api/admin/assistant/conversations')) {
    if (method === 'GET') return send(res, 200, { id: 1, title: 'Mock 会话', messages: [] });
    return send(res, 200, { ok: true });
  }
  if (path === '/api/admin/assistant/chat' && method === 'POST') {
    const body = await readBody(req);
    const content = String(body.content || body.messages?.[0]?.content || '你好');
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const sendEvent = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    sendEvent({ type: 'conversation', id: 1, title: 'Mock 会话' });
    sendEvent({ type: 'model', model: 'mock-model', channelName: 'Mock Channel' });
    const chunks = ['收到你的消息：', `「${content.slice(0, 40)}」。`, '这是来自本地 mock 上游的', '流式回答，', '分 6 个分块返回，', '用于验证 SSE 渲染。'];
    let i = 0;
    const timer = setInterval(() => {
      if (i < chunks.length) {
        sendEvent({ type: 'text', delta: chunks[i] });
        i += 1;
      } else {
        clearInterval(timer);
        sendEvent({ type: 'usage', inputTokens: 12, outputTokens: 24, cacheReadTokens: 0, cost: 0, durationMs: 1200, rounds: 1, genMs: 1100, ttftMs: 200 });
        sendEvent({ type: 'done' });
        res.end();
      }
    }, 180);
    req.on('close', () => clearInterval(timer));
    return undefined;
  }
  if (path.startsWith('/api/')) {
    // Generic benign fallback so auxiliary settings pages don't show errors during acceptance.
    if (method === 'GET') return send(res, 200, []);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`mock DaMail upstream listening on http://0.0.0.0:${PORT}`);
  console.log(`demo credentials: demo / demo123`);
});
