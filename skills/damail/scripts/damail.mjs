#!/usr/bin/env node
import { once } from 'node:events';
import { existsSync, openAsBlob, statSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, posix, resolve } from 'node:path';
import { stdin, stdout, stderr } from 'node:process';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

const base = '/api/v1';
const configRoot = process.env.XDG_CONFIG_HOME
  || (process.platform === 'win32' && process.env.APPDATA ? process.env.APPDATA : join(homedir(), '.config'));
const configFile = join(configRoot, 'damail', 'config.json');
const keyHint = 'API keys are not accepted as arguments. Use damail auth login or DAMAIL_URL + DAMAIL_API_KEY.';
const upgradeHint = 'Use a DaMail server version that includes GET /api/v1/me.';
const legacyWarning = 'Older DaMail server: verified the key with /accounts. Credential scopes are unavailable.';
const exitCodes = { 400: 2, 413: 2, 401: 3, 403: 3, 404: 4, 409: 5, 429: 5, 503: 5 };
const str = { type: 'string' };
const flag = { type: 'boolean' };
const many = { type: 'string', multiple: true };
const globals = { profile: str, fields: str, 'max-chars': str, help: { ...flag, short: 'h' } };

const help = `DaMail CLI

  auth login --url <url>              Read the API key from your terminal or stdin
  auth status                         Show saved profiles and the active credential
  auth logout                         Remove the selected local profile
  doctor                              Check permissions, accounts and folder coverage

  msg search [query] [--account id] [--folder id] [--view v] [--cursor c]
             [--limit n] [--all] [--max n] [--dedupe] [--include attachments,text]
  msg get <id> [--html]
  msg batch <action> (<id>... | -) [--folder id]
  thread get <threadId> [--html]
  att pull (<msgId>... | -q query [--account id] [--dedupe]) -o <dir>

  draft create (--body text | --body-file path|-) [--mode new|reply|replyAll|forward]
               [--source msgId] [--account id] [--from address] [--subject text]
               [--to address]... [--cc address]... [--bcc address]...
               [--follow-up-days n] [--no-quote] [--attach file]... [--submit [--note text]]
  draft attach <id> <file>...
  draft submit <id> [--note text]
  draft send <id> --yes [--delay seconds | --send-at iso]
  api <path> [-X method] [-d json|@file|-] [--yes]

  --profile name     Select a saved profile
  --fields a,b,c     Select top-level fields from each result
  --max-chars n      Limit each text field (default 20000, 0 for full text)
                     Shortened results carry textClipped: true
  -h, --help         Show these commands

Single results use JSON. Search --all and att pull write one JSON object per line.
Search --all stops at --max (default 1000, 0 for all results).
`;

function error(message, status, hint) {
  return Object.assign(new Error(message), { status, hint });
}

// 已经完成的部分写进错误里，调用方可以接着做，不用整个重来。
function partial(err, details, hint) {
  return Object.assign(err, { details, hint });
}

function usage(message, hint) {
  return error(message, 400, [hint, keyHint].filter(Boolean).join(' '));
}

function fail(err) {
  const parseError = err.code?.startsWith('ERR_PARSE_ARGS') || err instanceof SyntaxError;
  const status = err.status ?? (parseError ? 400 : null);
  const requestHint = status === 401 || status === 403
    ? 'Check the active credential with damail auth status.'
    : 'Check the request and the connection to DaMail.';
  const hint = err.hint ?? (parseError ? keyHint : requestHint);
  const message = err instanceof SyntaxError ? 'Invalid JSON.' : err.message;
  stderr.write(JSON.stringify({ error: message, status, hint, ...err.details }) + '\n');
  process.exitCode = exitCodes[status] ?? 1;
}

function integer(value, name) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!value.trim() || !Number.isSafeInteger(n)) throw usage(name + ' requires an integer.');
  return n;
}

function positiveId(value, name, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^[1-9]\d*$/.test(value) || n > max) throw usage(name + ' requires a positive integer id.');
  return n;
}

function argsFor(args, options, min = 0, max = min) {
  const { values, positionals } = parseArgs({ args, options: { ...globals, ...options }, strict: true, allowPositionals: true });
  if (values.help) {
    stdout.write(help);
    process.exit(0);
  }
  if (positionals.length < min || positionals.length > max) throw usage('Unexpected or missing arguments. See damail --help.');
  values.account = positiveId(values.account, '--account', 2_147_483_647);
  values.folder = positiveId(values.folder, '--folder', 2_147_483_647);
  const maxChars = integer(values['max-chars'], '--max-chars') ?? 20000;
  if (maxChars < 0) throw usage('--max-chars must be non-negative.');
  return { v: values, pos: positionals, fields: values.fields?.split(','), maxChars };
}

function project(value, fields) {
  if (!fields || value === null || typeof value !== 'object') return value;
  return Object.fromEntries(fields.filter((f) => Object.hasOwn(value, f)).map((f) => [f, value[f]]));
}

async function output(value, opts, line = false) {
  const result = Array.isArray(value) ? value.map((v) => project(v, opts.fields)) : project(value, opts.fields);
  const truncate = (k, v) => {
    if (v === null || typeof v !== 'object' || typeof v.text !== 'string') return v;
    if (!opts.maxChars || v.text.length <= opts.maxChars) return v;
    // 按字符截断，只展开可能用到的前缀，避免拆开表情的代理对。
    const text = Array.from(v.text.slice(0, opts.maxChars * 2)).slice(0, opts.maxChars).join('');
    // truncated 是服务端的预览标记，这里另用一个字段说明正文是被 --max-chars 截短的。
    return text.length < v.text.length ? { ...v, text, textClipped: true } : v;
  };
  const json = JSON.stringify(result, truncate, !line && stdout.isTTY ? 2 : undefined);
  if (!stdout.write(json.toWellFormed() + '\n')) await once(stdout, 'drain');
}

async function readConfig() {
  return existsSync(configFile) ? JSON.parse(await readFile(configFile, 'utf8')) : { profiles: {} };
}

async function saveConfig(config) {
  await mkdir(dirname(configFile), { mode: 0o700, recursive: true });
  // 整份替换，其他命令读配置时不会看到只写了一半的内容。
  const tmp = configFile + '.' + process.pid;
  await writeFile(tmp, (JSON.stringify(config, null, 2) + '\n').toWellFormed(), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, configFile);
}

function profileName(v) {
  return v.profile ?? process.env.DAMAIL_PROFILE ?? 'default';
}

async function credential(v, { config, optional = false } = {}) {
  const { DAMAIL_URL: url, DAMAIL_API_KEY: key } = process.env;
  if (!v.profile && (url || key)) {
    if (!url || !key) throw usage('Set DAMAIL_URL and DAMAIL_API_KEY together.');
    return { url, key, profile: 'environment' };
  }
  const profile = profileName(v);
  const { profiles } = config ?? (await readConfig());
  if (!Object.hasOwn(profiles, profile)) {
    if (optional) return null;
    throw error('No saved credential for this profile.', 401, keyHint);
  }
  return { ...profiles[profile], profile };
}

const mask = (key) => key.slice(0, 10) + '…';

async function readKey() {
  if (!stdin.isTTY) return (await text(stdin)).trim();
  // readline 接管终端的行编辑，省略 output 就不会回显按键。
  const lines = createInterface({ input: stdin, terminal: true });
  lines.once('SIGINT', () => lines.close());
  stderr.write('API key (hidden): ');
  for await (const line of lines) {
    lines.close();
    stderr.write('\n');
    return line.trim();
  }
  stderr.write('\n');
  throw usage('No API key entered.');
}

// 代理的错误页可能很长，只留开头一段。
function errorMessage(body, isJson) {
  let message = body;
  if (isJson) {
    try {
      message = JSON.parse(body)?.error;
    } catch {}
  }
  const chars = Array.from(String(message ?? '').slice(0, 2000).replace(/\s+/g, ' ').trim());
  return chars.length > 500 ? chars.slice(0, 500).join('') + '…' : chars.join('');
}

async function request(cfg, method, path, { json, form, raw } = {}) {
  const url = cfg.url.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
  const headers = { authorization: 'Bearer ' + cfg.key };
  if (json !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: form ?? JSON.stringify(json) });
  const isJson = /\b(?:application\/json|[\w.-]+\+json)\b/i.test(res.headers.get('content-type') ?? '');
  // 旧部署可能把未知接口交给前端，返回状态为 200 的 HTML。
  if (!raw && path === base + '/me' && (res.status === 404 || (res.ok && !isJson))) return null;
  if (!res.ok) {
    throw error(errorMessage(await res.text(), isJson) || res.statusText || 'Request failed', res.status);
  }
  if (raw === 'bytes' || (raw && !isJson)) return Buffer.from(await res.arrayBuffer());
  if (!isJson) throw error('Expected a JSON response from DaMail.', 404, upgradeHint);
  try {
    return await res.json();
  } catch {
    throw error('DaMail returned an incomplete or invalid JSON response.');
  }
}

async function identity(cfg) {
  const me = await request(cfg, 'GET', base + '/me');
  if (me) return { me };
  await request(cfg, 'GET', base + '/accounts');
  return { me: null, warning: legacyWarning };
}

async function authLogin(args) {
  const opts = argsFor(args, { url: str });
  const { url } = opts.v;
  if (!url) throw usage('auth login requires --url.');
  const key = await readKey();
  if (!key.startsWith('dm_')) throw usage('Invalid DaMail API key prefix.');
  const info = await identity({ url, key });
  const profile = profileName(opts.v);
  const { profiles } = await readConfig();
  await saveConfig({ profiles: { ...profiles, [profile]: { url, key } } });
  await output({ profile, url, keyPrefix: mask(key), ...info }, opts);
}

async function authStatus(args) {
  const opts = argsFor(args, {});
  const config = await readConfig();
  const cfg = await credential(opts.v, { config, optional: !opts.v.profile });
  const profiles = Object.entries(config.profiles).map(([profile, c]) => ({ profile, url: c.url, keyPrefix: mask(c.key) }));
  if (!cfg) return output({ profile: profileName(opts.v), profiles, me: null }, opts);
  await output({ profile: cfg.profile, url: cfg.url, keyPrefix: mask(cfg.key), profiles, ...(await identity(cfg)) }, opts);
}

async function authLogout(args) {
  const opts = argsFor(args, {});
  const config = await readConfig();
  const profile = profileName(opts.v);
  const removed = Object.hasOwn(config.profiles, profile);
  delete config.profiles[profile];
  await saveConfig(config);
  await output({ profile, removed }, opts);
}

function isArchive(f) {
  return ['\\All', '\\Archive'].includes(f.specialUse) || /(?:all[ _-]?mail|archive|归档|所有邮件|全部邮件)/i.test(f.path);
}

async function doctor(args) {
  const opts = argsFor(args, {});
  const cfg = await credential(opts.v);
  const [me, accounts, folders] = await Promise.all(['me', 'accounts', 'folders'].map((p) => request(cfg, 'GET', base + '/' + p)));
  const warnings = [];
  for (const account of accounts) {
    const accountId = account.id;
    if (account.enabled && (account.lastError || !['idle', 'syncing', 'connecting'].includes(account.status))) {
      warnings.push({ type: 'account_status', accountId, status: account.status, error: account.lastError });
    }
    if (account.syncSinceDays > 0) {
      warnings.push({ type: 'history_window', accountId, syncSinceDays: account.syncSinceDays, message: 'Older mail may be outside the sync window.' });
    }
    const accountFolders = folders.filter((f) => f.accountId === accountId);
    for (const f of accountFolders.filter((f) => !f.syncEnabled && f.totalCount > 0 && isArchive(f))) {
      warnings.push({ type: 'unsynced_archive', accountId, folder: f.path, totalCount: f.totalCount, message: 'Archive mail may be missing from search.' });
    }
    const populated = accountFolders.filter((f) => f.localCount > 0);
    const hasLabels = populated.some((f) =>
      isArchive(f) || ['\\Flagged', '\\Important'].includes(f.specialUse) || (!f.specialUse && f.path.toUpperCase() !== 'INBOX')
    );
    if (populated.length > 1 && hasLabels) {
      warnings.push({
        type: 'folder_copies', accountId, messageCount: account.messageCount,
        localCount: populated.reduce((n, f) => n + f.localCount, 0),
        message: 'Folder counts can include copies. Search with --dedupe to count messages.',
      });
    }
  }
  await output({ profile: cfg.profile, me, ...(!me ? { warning: legacyWarning } : {}), accounts, folders, warnings }, opts);
}

async function* searchPages(cfg, v, query) {
  let cursor = v.cursor;
  let remaining = v.all ? integer(v.max, '--max') ?? 1000 : Infinity;
  if (remaining < 0) throw usage('--max must be non-negative.');
  if (!remaining) remaining = Infinity;
  const limit = integer(v.limit, '--limit') ?? (v.all || v.dedupe ? 200 : 30);
  if (limit < 1) throw usage('--limit must be positive.');
  const needed = (v.include ?? '').split(',').filter(Boolean);
  if (v.dedupe) needed.push('copies');

  do {
    // 最后一页只取剩余额度，停下时的游标刚好接在最后一条输出之后。
    const params = new URLSearchParams({ limit: String(Math.min(limit, remaining)) });
    const filters = {
      q: query, account: v.account, folder: v.folder, view: v.view,
      cursor, include: v.include, dedupe: v.dedupe ? '1' : undefined,
    };
    for (const [key, val] of Object.entries(filters)) {
      if (val !== undefined) params.set(key, val);
    }
    const page = await request(cfg, 'GET', base + '/messages?' + params);
    const first = page.items[0];
    const missing = first && needed.find((f) => !Object.hasOwn(first, f));
    if (missing) throw error('Search did not return the requested field: ' + missing, 404, upgradeHint);
    yield page;
    remaining -= page.items.length;
    cursor = page.nextCursor;
    if (cursor && remaining === 0) stderr.write(JSON.stringify({ notice: 'stopped at --max', nextCursor: cursor }) + '\n');
  } while (v.all && cursor && remaining > 0);
}

async function msgSearch(args) {
  const opts = argsFor(args, { account: str, folder: str, view: str, limit: str, cursor: str, all: flag, max: str, dedupe: flag, include: str }, 0, 1);
  const cfg = await credential(opts.v);
  for await (const { items, nextCursor } of searchPages(cfg, opts.v, opts.pos[0])) {
    if (opts.v.all) {
      for (const item of items) await output(item, opts, true);
    } else {
      await output({ items: items.map((m) => project(m, opts.fields)), nextCursor }, { ...opts, fields: undefined });
    }
  }
}

async function msgGet(args) {
  const opts = argsFor(args, { html: flag }, 1);
  const id = positiveId(opts.pos[0], 'message id');
  const data = await request(await credential(opts.v), 'GET', base + '/messages/' + id + (opts.v.html ? '' : '?format=text'));
  await output(data, opts);
}

async function msgBatch(args) {
  const opts = argsFor(args, { folder: str }, 2, Infinity);
  const [action, ...rest] = opts.pos;
  const input = rest[0] === '-' ? (await text(stdin)).trim().split(/[\s,]+/) : rest;
  const ids = input.map((id) => positiveId(id, 'message id'));
  const cfg = await credential(opts.v);
  const folderId = opts.v.folder;
  const batches = [];
  for (let i = 0; i < ids.length; i += 1000) {
    try {
      batches.push(await request(cfg, 'POST', base + '/messages/batch', { json: { action, folderId, ids: ids.slice(i, i + 1000) } }));
    } catch (err) {
      if (!i) throw err;
      throw partial(err, { processed: i, batches }, 'The first ' + i + ' ids were processed. Check the error, then retry with the remaining ids.');
    }
  }
  await output(batches.length === 1 ? batches[0] : { batches }, opts);
}

async function threadGet(args) {
  const opts = argsFor(args, { html: flag }, 1);
  const thread = await request(await credential(opts.v), 'GET', base + '/threads/' + encodeURIComponent(opts.pos[0]));
  if (!opts.v.html) for (const message of thread.messages) delete message.html;
  await output(thread, opts);
}

async function* attachments(cfg, v, ids) {
  const pages = v.query === undefined
    ? [{ items: [...new Set(ids)].map((id) => ({ id })) }]
    : searchPages(cfg, { ...v, include: 'attachments', all: true, max: '0' }, v.query);
  for await (const { items } of pages) {
    for (let message of items) {
      // 截断的预览可能连附件的开头都没存下，先取详情再看附件列表。
      if (!message.attachments || message.truncated) {
        try {
          message = await request(cfg, 'GET', base + '/messages/' + message.id + '?format=text');
        } catch (err) {
          // 某一封取不到时继续下载其余邮件；凭证失效或连不上服务器时没有必要再试。
          if (!err.status || err.status === 401 || err.status === 403) throw err;
          stderr.write(JSON.stringify({ messageId: message.id, error: err.message }) + '\n');
          process.exitCode = 1;
          continue;
        }
      }
      for (const att of message.attachments) {
        if (!att.inline) yield { messageId: message.id, att };
      }
    }
  }
}

function safeFilename(name) {
  const safe = (name || '').toWellFormed().replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f]|\.\./g, '_')
    .trim().replace(/[.\s]+$/, '') || 'attachment';
  return fitFilename(/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i.test(safe) ? '_' + safe : safe);
}

// 多数文件系统的文件名上限是 255 字节，给邮件 id 前缀和临时后缀留出余量，截短时保留扩展名。
function fitFilename(name, max = 180) {
  if (Buffer.byteLength(name) <= max) return name;
  const ext = Buffer.byteLength(extname(name)) <= 20 ? extname(name) : '';
  let room = max - Buffer.byteLength(ext);
  let stem = '';
  for (const ch of name.slice(0, name.length - ext.length)) {
    room -= Buffer.byteLength(ch);
    if (room < 0) break;
    stem += ch;
  }
  return stem.replace(/[.\s]+$/, '') + ext;
}

async function download(cfg, dir, { messageId, att }, opts) {
  const { index, size } = att;
  try {
    const filename = safeFilename(att.filename);
    const path = join(dir, [messageId, index, filename].join('_'));
    const skipped = statSync(path, { throwIfNoEntry: false })?.size === size;
    if (!skipped) {
      const bytes = await request(cfg, 'GET', base + '/messages/' + messageId + '/attachments/' + index, { raw: 'bytes' });
      const tmp = path + '.' + process.pid + '.part';
      await writeFile(tmp, bytes);
      await rename(tmp, path);
    }
    await output({ messageId, index, filename, path, size, skipped }, opts, true);
  } catch (err) {
    stderr.write(JSON.stringify({ messageId, index, error: err.message }) + '\n');
    process.exitCode = 1;
  }
}

async function attPull(args) {
  const opts = argsFor(args, { query: { ...str, short: 'q' }, out: { ...str, short: 'o' }, account: str, dedupe: flag }, 0, Infinity);
  if (!opts.v.out || (opts.v.query === undefined && !opts.pos.length)) throw usage('att pull requires message ids or -q query, and -o dir.');
  if (opts.pos.length && (opts.v.query !== undefined || opts.v.account || opts.v.dedupe)) {
    throw usage('Message ids cannot be combined with -q, --account or --dedupe.');
  }
  const ids = opts.pos.map((id) => positiveId(id, 'message id'));
  const cfg = await credential(opts.v);
  const dir = resolve(opts.v.out);
  await mkdir(dir, { recursive: true });
  let pending = [];
  for await (const item of attachments(cfg, opts.v, ids)) {
    pending.push(download(cfg, dir, item, opts));
    if (pending.length === 4) {
      await Promise.all(pending);
      pending = [];
    }
  }
  await Promise.all(pending);
}

async function readTextFile(path) {
  return path === '-' ? text(stdin) : readFile(path, 'utf8');
}

async function attach(cfg, id, file) {
  const form = new FormData();
  form.set('file', await openAsBlob(file), basename(file).toWellFormed());
  return request(cfg, 'POST', base + '/drafts/' + id + '/attachments', { form });
}

function submit(cfg, id, note) {
  return request(cfg, 'POST', base + '/drafts/' + id + '/submit', { json: { note } });
}

async function draftCreate(args) {
  const opts = argsFor(args, {
    mode: str, source: str, account: str, from: str, to: many, cc: many, bcc: many, subject: str,
    body: str, 'body-file': str, 'follow-up-days': str, 'no-quote': flag, attach: many, submit: flag, note: str,
  });
  const { v } = opts;
  const body = v['body-file'] !== undefined ? await readTextFile(v['body-file']) : v.body;
  if (body === undefined) throw usage('draft create requires --body or --body-file.');
  const cfg = await credential(v);
  const json = {
    mode: v.mode, sourceMessageId: positiveId(v.source, '--source'), accountId: v.account, fromAddress: v.from,
    to: v.to, cc: v.cc, bcc: v.bcc,
    subject: v.subject, body, includeQuote: v['no-quote'] ? false : undefined, followUpDays: integer(v['follow-up-days'], '--follow-up-days'),
  };
  let draft = await request(cfg, 'POST', base + '/drafts', { json });
  const { id } = draft;
  try {
    for (const file of v.attach ?? []) draft = await attach(cfg, id, file);
    if (v.submit) draft = await submit(cfg, id, v.note);
  } catch (err) {
    throw partial(err, { draftId: id }, 'Draft ' + id + ' was created. Continue with draft attach or draft submit instead of creating it again.');
  }
  await output(draft, opts);
}

async function draftAttach(args) {
  const opts = argsFor(args, {}, 2, Infinity);
  const [id, ...files] = opts.pos;
  const draftId = positiveId(id, 'draft id');
  const cfg = await credential(opts.v);
  let draft;
  for (const file of files) draft = await attach(cfg, draftId, file);
  await output(draft, opts);
}

async function draftSubmit(args) {
  const opts = argsFor(args, { note: str }, 1);
  const draft = await submit(await credential(opts.v), positiveId(opts.pos[0], 'draft id'), opts.v.note);
  await output(draft, opts);
}

function requireYes(v) {
  if (!v.yes) throw usage('Explicit confirmation required.', 'Pass --yes to confirm this action.');
}

async function draftSend(args) {
  const opts = argsFor(args, { yes: flag, delay: str, 'send-at': str }, 1);
  requireYes(opts.v);
  const id = positiveId(opts.pos[0], 'draft id');
  const json = { delaySec: integer(opts.v.delay, '--delay'), sendAt: opts.v['send-at'] };
  await output(await request(await credential(opts.v), 'POST', base + '/drafts/' + id + '/send', { json }), opts);
}

async function api(args) {
  const opts = argsFor(args, { method: { ...str, short: 'X' }, data: { ...str, short: 'd' }, yes: flag }, 1);
  const { v } = opts;
  const rawPath = opts.pos[0].startsWith('/') ? opts.pos[0] : '/' + opts.pos[0];
  const route = new URL('http://localhost' + rawPath);
  const method = (v.method ?? (v.data === undefined ? 'GET' : 'POST')).toUpperCase();
  // 按规范化后的请求路径判断，支持省略 /api/v1 前缀，且编码斜杠或多余斜杠不影响发送确认。
  const clean = route.pathname.replace(/\/+/g, '/');
  const pathname = /^\/(?:api\/|healthz$|oauth\/|\.well-known\/)/.test(clean) ? clean : base + clean;
  let decoded;
  try {
    decoded = posix.normalize(decodeURIComponent(pathname));
  } catch {
    throw usage('Invalid percent encoding in API path.');
  }
  if (method !== 'GET' && /\/(?:drafts\/[^/]+\/send|messages\/[^/]+\/unsubscribe)\/?$/.test(decoded)) requireYes(v);
  const cfg = await credential(v);
  let json;
  if (v.data !== undefined) {
    let data = v.data;
    if (data === '-') data = await text(stdin);
    else if (data.startsWith('@')) data = await readFile(data.slice(1), 'utf8');
    json = JSON.parse(data);
  }
  const result = await request(cfg, method, pathname + route.search, { json, raw: 'auto' });
  if (Buffer.isBuffer(result)) stdout.write(result);
  else await output(result, opts);
}

const commands = {
  'auth login': authLogin,
  'auth status': authStatus,
  'auth logout': authLogout,
  doctor,
  'msg search': msgSearch,
  'msg get': msgGet,
  'msg batch': msgBatch,
  'thread get': threadGet,
  'att pull': attPull,
  'draft create': draftCreate,
  'draft attach': draftAttach,
  'draft submit': draftSubmit,
  'draft send': draftSend,
  api,
};

async function main() {
  const args = process.argv.slice(2);
  // 先定位命令，让各命令按自己的选项严格解析，也支持放在命令之前的全局参数。
  const { tokens, values } = parseArgs({ args, options: globals, strict: false, allowPositionals: true, tokens: true });
  const [first, second] = tokens.filter((t) => t.kind === 'positional');
  const single = Object.hasOwn(commands, first?.value);
  const name = single ? first.value : [first?.value, second?.value].join(' ');
  if (!Object.hasOwn(commands, name)) {
    if (args.length && !values.help) throw usage('Unknown command. See damail --help.');
    parseArgs({ args, options: globals, allowPositionals: true });
    stdout.write(help);
    return;
  }
  await commands[name](args.filter((_, i) => i !== first.index && (single || i !== second.index)));
}

stdout.on('error', (err) => { if (err.code === 'EPIPE') process.exit(0); });
main().catch(fail);
