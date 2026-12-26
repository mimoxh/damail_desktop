import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { setup, type Env } from './helpers.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(root, 'skills/damail/scripts/damail.mjs');
let env: Env;
let dir: string;
let attachmentId: number;
const content = Buffer.from([0, 13, 10, 128, 255]);
const mime = Buffer.from([
  'From: member@corp.example', 'To: work@local.test', 'Subject: Attached notes',
  'Message-ID: <notes@local.test>', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="parts"', '',
  '--parts', 'Content-Type: text/plain', '', 'See the attached notes.',
  '--parts', 'Content-Type: image/png', 'Content-Disposition: inline; filename="icon.png"', 'Content-ID: <icon>',
  'Content-Transfer-Encoding: base64', '', 'YQ==',
  '--parts', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="notes.bin"',
  'Content-Transfer-Encoding: base64', '', content.toString('base64'), '--parts--', '',
].join('\r\n'));

before(async () => {
  env = await setup();
  dir = await mkdtemp(path.join(tmpdir(), 'damail-cli-'));
  const { accounts, apiKeys, messages, folders, messageInsights } = env.schema;
  const work = env.accounts.work.id;
  await env.db.update(apiKeys).set({ scopes: [...env.apiKey.row.scopes, 'organize'] }).where(eq(apiKeys.id, env.apiKey.row.id));
  await env.db.update(accounts).set({ enabled: true, status: 'error', aliases: [{ email: 'alias@local.test' }] }).where(eq(accounts.id, work));
  await env.db.update(accounts).set({ enabled: true, status: 'idle', lastError: null }).where(eq(accounts.id, env.accounts.home.id));
  await env.db.update(messages).set({ htmlBody: '<p>work</p>' }).where(eq(messages.id, env.messages.work.id));
  await env.db.update(messages).set({ textBody: '📝 notes' }).where(eq(messages.id, env.messages.home.id));
  await env.db.insert(folders).values({ accountId: work, path: 'All Mail', name: 'All Mail', specialUse: '\\All', syncEnabled: false, totalCount: 8 });
  const [label] = await env.db.insert(folders).values({ accountId: work, path: 'Notes', name: 'Notes', syncEnabled: true }).returning();
  const original = env.messages.work;
  const copy = { accountId: work, folderId: label.id, uid: 1, messageId: original.messageId, threadId: original.threadId,
    subject: original.subject, fromAddress: original.fromAddress, date: new Date(original.date.getTime() - 1000),
    textBody: original.textBody, htmlBody: '<p>work</p>' };
  await env.db.insert(messages).values([copy, { ...copy, uid: 2, messageId: null, subject: 'work-mail extra', threadId: 'extra' }]);
  await env.db.insert(messageInsights).values({ messageId: original.id, priority: 'normal', category: 'work', summary: '', needsReply: true,
    extracted: { codes: [], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] }, model: 'test' });
  const { ingestMessage } = await import('../src/services/ingest.js');
  attachmentId = (await ingestMessage({ accountId: work, folderId: original.folderId, uid: 2, source: mime, flags: [] })).id;
  const message = await env.db.query.messages.findFirst({ where: eq(messages.id, attachmentId) });
  await env.db.update(messages).set({
    attachments: message!.attachments.map((a) => a.inline ? a : { ...a, filename: '  ../a\\b\u0001<>:"|?*.bin.  ' }),
  }).where(eq(messages.id, attachmentId));
});

after(async () => {
  await env.close();
  await rm(dir, { recursive: true, force: true });
});

type Options = { input?: string; vars?: NodeJS.ProcessEnv };
type Result = { code: number; stdout: Buffer; stderr: string };

function run(args: string[], { input, vars }: Options = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, ...args], {
      encoding: 'buffer', env: { ...process.env, XDG_CONFIG_HOME: dir, DAMAIL_PROFILE: undefined,
        DAMAIL_URL: env.base, DAMAIL_API_KEY: env.apiKey.value, ...vars },
    }, (err, stdout, stderr) => {
      const code = err ? err.code : 0;
      if (typeof code !== 'number') return reject(err);
      resolve({ code, stdout, stderr: stderr.toString() });
    });
    child.stdin!.end(input);
  });
}

async function json(args: string[], options?: Options) {
  const res = await run(args, options);
  assert.equal(res.code, 0, res.stderr);
  return JSON.parse(res.stdout.toString());
}

function failure(res: Result, code: number, status: number) {
  assert.equal(res.code, code, res.stderr);
  assert.equal(res.stdout.length, 0);
  const lines = res.stderr.trim().split('\n');
  assert.equal(lines.length, 1);
  const data = JSON.parse(lines[0]);
  assert.equal(data.status, status);
  assert.ok(data.error && data.hint);
  return data;
}

test('login saves private profiles, status masks every key and logout removes only the selected one', async () => {
  const vars = { DAMAIL_URL: undefined, DAMAIL_API_KEY: undefined };
  const key = env.apiKey.value;
  const login = await json(['auth', 'login', '--url', env.base], { input: '  ' + key + '\n', vars });
  assert.equal(login.me.keyId, env.apiKey.row.id);
  assert.equal(login.keyPrefix, key.slice(0, 10) + '…');
  const file = path.join(dir, 'damail/config.json');
  assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { profiles: { default: { url: env.base, key } } });
  await chmod(file, 0o644);
  await json(['--profile', 'work', 'auth', 'login', '--url', env.base], { input: key, vars });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const status = await json(['auth', 'status', '--profile', 'work'], { vars: { DAMAIL_URL: undefined } });
  assert.equal(status.profile, 'work');
  assert.deepEqual(status.profiles.map((p: { keyPrefix: string }) => p.keyPrefix), [login.keyPrefix, login.keyPrefix]);
  assert.ok(!JSON.stringify(status).includes(key));
  assert.equal((await json(['auth', 'status'], { vars: { ...vars, DAMAIL_PROFILE: 'work' } })).profile, 'work');
  assert.equal((await json(['auth', 'status'], { vars: { DAMAIL_PROFILE: 'work' } })).profile, 'environment');
  failure(await run(['api', '/api/v1/stats'], { vars: { DAMAIL_URL: undefined } }), 2, 400);
  await json(['auth', 'logout'], { vars });
  const inactive = await json(['auth', 'status'], { vars });
  assert.deepEqual(inactive.profiles.map((p: { profile: string }) => p.profile), ['work']);
  assert.equal(inactive.me, null);
  assert.equal((await json(['auth', 'logout', '--profile', 'work'], { vars })).removed, true);
});

test('old SPA login checks accounts, warns about unknown scopes and rejects unsupported search projections', async (t) => {
  const old = createServer(async (req, res) => {
    if (req.url === '/api/v1/me') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<title>DaMail</title>');
    const upstream = await fetch(env.base + req.url!.split('?')[0], { headers: { authorization: req.headers.authorization! } });
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type')! }).end(await upstream.text());
  });
  await new Promise<void>((r) => old.listen(0, 'localhost', r));
  t.after(() => new Promise<void>((r) => old.close(() => r())));
  const url = 'http://localhost:' + (old.address() as AddressInfo).port;
  const args = ['--profile', 'legacy', 'auth', 'login', '--url', url];
  const saved = await json(args, { input: env.apiKey.value });
  assert.ok(saved.warning);
  assert.equal(saved.me, null);
  assert.ok((await json(['auth', 'status', '--profile', 'legacy'])).warning);
  assert.ok((await json(['doctor', '--profile', 'legacy'])).warning);
  for (const flags of [['--dedupe'], ['--include', 'text']]) {
    assert.match(failure(await run(['msg', 'search', '--profile', 'legacy', ...flags]), 4, 404).hint, /GET \/api\/v1\/me/);
  }
  const { generateApiKey } = await import('../src/lib/crypto.js');
  failure(await run(args, { input: generateApiKey() }), 3, 401);
  assert.ok((await json(['auth', 'status', '--profile', 'legacy'])).warning);
});

test('doctor reports the active permissions, history window, unsynced archive and folder counts', async () => {
  const report = await json(['doctor']);
  assert.ok(report.me.scopes.includes('organize'));
  assert.equal(report.me.accountIds, null);
  const warnings = report.warnings.filter((w: { accountId: number }) => w.accountId === env.accounts.work.id);
  const find = (type: string) => warnings.find((w: { type: string }) => w.type === type);
  assert.equal(find('account_status').status, 'error');
  assert.equal(find('history_window').syncSinceDays, 90);
  assert.equal(find('unsynced_archive').folder, 'All Mail');
  assert.ok(find('folder_copies').localCount > 1);
  assert.ok(!report.warnings.some((w: { type: string; accountId: number }) => w.type === 'account_status' && w.accountId === env.accounts.home.id));
});

test('search projects each deduplicated row and resumes at the first unwritten result', async () => {
  const args = ['msg', 'search', 'subject:work-mail', '--dedupe', '--include', 'attachments,text', '--fields', 'id,text,copies'];
  const all = await run([...args, '--all', '--max', '0', '--limit', '1']);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(all.stderr, '');
  const rows = all.stdout.toString().trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(rows[0]), ['id', 'text', 'copies']);
  assert.equal(rows[0].copies.length, 1);
  const partial = await run([...args, '--all', '--max', '1']);
  assert.deepEqual(JSON.parse(partial.stdout.toString()), rows[0]);
  const notice = JSON.parse(partial.stderr);
  assert.equal(notice.notice, 'stopped at --max');
  const rest = await json([...args, '--cursor', notice.nextCursor]);
  assert.deepEqual(rest, { items: rows.slice(1), nextCursor: null });
});

test('invalid ids and search filters mixed with explicit attachment ids fail before making a request', async () => {
  const pull = ['att', 'pull', String(attachmentId), '-o', dir];
  for (const args of [
    ['msg', 'search', '--account', 'user@local.test'], ['msg', 'search', '--account', '0'],
    ['msg', 'search', '--folder', 'abc'], ['msg', 'search', '--folder', '2147483648'],
    ['msg', 'batch', 'move', '1', '--folder=0'], ['draft', 'create', '--body', 'test', '--account=-1'],
    ['att', 'pull', '-q', 'notes', '-o', dir, '--account', '1.5'],
    [...pull, '--account', 'user@local.test'], [...pull, '--account', '1'], [...pull, '--dedupe'], [...pull, '-q', 'notes'],
  ]) failure(await run(args, { vars: { DAMAIL_URL: undefined, DAMAIL_API_KEY: undefined } }), 2, 400);
});

test('message and thread detail honor HTML selection and text limits', async () => {
  const { id, threadId, textBody, subject } = env.messages.work;
  const args = ['msg', 'get', String(id)];
  assert.deepEqual(await json([...args, '--max-chars', '4', '--fields', 'subject,text,html']), { subject, text: 'work', textClipped: true });
  const full = await json([...args, '--html', '--max-chars', '0']);
  assert.equal(full.text, textBody);
  assert.ok(!('textClipped' in full));
  assert.equal(full.html, '<p>work</p>');
  assert.deepEqual(await json(['msg', 'get', String(env.messages.home.id), '--max-chars', '1', '--fields', 'text']), { text: '📝', textClipped: true });
  const thread = await json(['thread', 'get', threadId, '--max-chars', '4']);
  assert.ok(thread.messages.every((m: { text: string; textClipped?: boolean }) => m.text.length <= 4 && m.textClipped && !('html' in m)));
  assert.equal((await json(['thread', 'get', threadId, '--html'])).messages[0].html, '<p>work</p>');
});

test('batch accepts positional ids and splits a stdin list at the API limit', async () => {
  const id = env.messages.work.id;
  assert.deepEqual(await json(['msg', 'batch', 'dismiss_needs_reply', String(id)]), { updated: 1, ids: [id] });
  const res = await json(['msg', 'batch', 'restore_needs_reply', '-'], { input: Array(1001).fill(id).join('\n') });
  assert.deepEqual(res.batches, [{ updated: 1, ids: [id] }, { updated: 0, ids: [] }]);
});

test('attachment downloads preserve bytes, skip inline parts and leave existing files of equal size alone', async () => {
  const dest = path.join(dir, 'downloads');
  const result = await json(['att', 'pull', String(attachmentId), '-o', dest]);
  assert.equal(result.messageId, attachmentId);
  assert.equal(result.skipped, false);
  assert.equal(result.size, content.length);
  assert.doesNotMatch(result.filename, /^\s|\.\.|[<>:"/\\|?*\x00-\x1f]|[.\s]$/);
  assert.match(result.filename, /\.bin$/);
  assert.equal(result.path, path.join(dest, result.messageId + '_' + result.index + '_' + result.filename));
  assert.deepEqual(await readdir(dest), [path.basename(result.path)]);
  assert.deepEqual(await readFile(result.path), content);
  const sameSize = Buffer.alloc(content.length, 42);
  await writeFile(result.path, sameSize);
  const args = ['att', 'pull', '-q', 'subject:"Attached notes"', '--account', String(env.accounts.work.id), '--dedupe', '-o', dest];
  assert.deepEqual(await json(args), { ...result, skipped: true });
  assert.deepEqual(await readFile(result.path), sameSize);
  await writeFile(result.path, 'shorter file');
  assert.deepEqual(await json(args), result);
  assert.deepEqual(await readFile(result.path), content);
});

test('attachment downloads prefix Windows device names, including names with extensions', async (t) => {
  const { messages } = env.schema;
  const where = eq(messages.id, attachmentId);
  const { attachments } = (await env.db.query.messages.findFirst({ where }))!;
  t.after(async () => { await env.db.update(messages).set({ attachments }).where(where); });
  for (const filename of ['CON.txt', 'nul', 'Com1.log', 'LPT9']) {
    await env.db.update(messages).set({ attachments: attachments.map((a) => a.inline ? a : { ...a, filename }) }).where(where);
    const result = await json(['att', 'pull', String(attachmentId), '-o', dir]);
    assert.equal(result.filename, '_' + filename);
    assert.deepEqual(await readFile(result.path), content);
  }
});

test('attachment search requests detail even when a truncated preview has no attachments', async () => {
  const { accounts, messages } = env.schema;
  await env.db.update(accounts).set({ protocol: 'graph' }).where(eq(accounts.id, env.accounts.home.id));
  const [preview] = await env.db.insert(messages).values({
    subject: 'partial message', threadId: 'partial', accountId: env.accounts.home.id, folderId: env.messages.home.folderId,
    uid: 2, date: new Date(), truncated: true, attachments: [],
  }).returning();
  const res = await run(['att', 'pull', String(preview.id), String(attachmentId), '-o', path.join(dir, 'partial-detail')]);
  const search = await run(['att', 'pull', '-q', 'subject:partial', '-o', dir]);
  const detail = await fetch(env.base + '/api/v1/messages/' + preview.id, { headers: { authorization: 'Bearer ' + env.apiKey.value } });
  assert.equal(detail.status, 409);
  const expected = { messageId: preview.id, error: (await detail.json()).error };
  for (const r of [res, search]) {
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.stderr), expected);
  }
  // 取不到详情的那封不影响后面的邮件
  assert.deepEqual(await readFile(JSON.parse(res.stdout.toString()).path), content);
});

test('a failed attachment produces one error and the remaining files still download', async () => {
  const { messages } = env.schema;
  const [missing] = await env.db.insert(messages).values({
    subject: 'missing source', threadId: 'missing', accountId: env.accounts.work.id, folderId: env.messages.work.folderId,
    uid: 3, date: new Date(), attachments: [{ index: 0, filename: 'missing.bin', contentType: 'application/octet-stream', size: 1, cid: null, inline: false }],
  }).returning();
  const res = await run(['att', 'pull', String(missing.id), String(attachmentId), '-o', path.join(dir, 'partial-download')]);
  assert.equal(res.code, 1);
  assert.deepEqual(JSON.parse(res.stderr), { messageId: missing.id, index: 0, error: 'not found' });
  assert.deepEqual(await readFile(JSON.parse(res.stdout.toString()).path), content);
});

test('draft create uploads files before submitting the draft for review', async () => {
  const file = path.join(dir, 'notes.bin');
  await writeFile(file, content);
  const draft = await json(['draft', 'create', '--mode', 'replyAll', '--source', String(env.messages.work.id), '--account', String(env.accounts.work.id),
    '--from', 'alias@local.test', '--to', 'one@example.com,two@example.com', '--to', 'three@example.com', '--cc', 'copy@local.test',
    '--bcc', 'hidden@local.test', '--subject', 'Review', '--body-file', '-', '--no-quote', '--follow-up-days', '3',
    '--attach', file, '--submit', '--note', 'Please review'], { input: 'Prepared text' });
  assert.equal(draft.status, 'pending');
  assert.equal(draft.fromAddress, 'alias@local.test');
  assert.equal(draft.followUpDays, 3);
  assert.equal(draft.includeQuote, false);
  assert.equal(draft.note, 'Please review');
  assert.equal(draft.body, 'Prepared text');
  assert.equal(draft.to.length, 3);
  assert.equal(draft.cc[0].address, 'copy@local.test');
  assert.equal(draft.bcc[0].address, 'hidden@local.test');
  assert.equal(draft.attachments[0].size, content.length);
  const stored = await json(['api', '/api/v1/drafts/' + draft.id]);
  assert.equal(stored.attachments[0].filename, 'notes.bin');
});

test('draft attach, submit and confirmed send update the stored draft', async () => {
  const file = path.join(dir, 'body.txt');
  await writeFile(file, 'Body from file');
  const draft = await json(['draft', 'create', '--body-file', file, '--account', String(env.accounts.work.id), '--to', 'friend@example.com']);
  const id = String(draft.id);
  assert.equal(draft.body, 'Body from file');
  assert.equal((await json(['draft', 'attach', id, file, file])).attachments.length, 2);
  assert.equal((await json(['draft', 'submit', id, '--note', 'Check text'])).status, 'pending');
  const send = ['draft', 'send', id];
  assert.match(failure(await run(send), 2, 400).hint, /--yes/);
  assert.equal((await json(['api', '/api/v1/drafts/' + id])).status, 'pending');
  assert.equal((await json([...send, '--yes', '--delay', '60'])).status, 'queued');
  failure(await run([...send, '--yes']), 5, 409);
});

test('an interrupted upload leaves an editable draft with the attachments already uploaded', async () => {
  const file = path.join(dir, 'first.txt');
  await writeFile(file, 'first');
  const res = await run(['draft', 'create', '--account', String(env.accounts.work.id), '--to', 'reader@local.test',
    '--subject', 'Partial upload', '--body', 'Review both files', '--attach', file, '--attach', path.join(dir, 'absent.txt'), '--submit']);
  assert.equal(res.code, 1);
  assert.equal(res.stdout.length, 0);
  const err = JSON.parse(res.stderr);
  assert.ok(err.error);
  const drafts = await json(['api', '/api/v1/drafts?status=draft']);
  const draft = drafts.find((d: { subject: string }) => d.subject === 'Partial upload');
  assert.equal(draft.attachmentCount, 1);
  assert.equal(err.draftId, draft.id);
});

test('api passes through JSON and raw mail and confirms send and unsubscribe paths', async () => {
  const categories = await json(['api', '/categories', '--fields', 'key']);
  assert.ok(categories.length);
  assert.deepEqual(Object.keys(categories[0]), ['key']);
  assert.deepEqual(await json(['api', '/api/v1/categories', '--fields', 'key']), categories);
  assert.deepEqual((await run(['api', '/api/v1/messages/' + attachmentId + '/raw'])).stdout, mime);
  const message = '/api/v1/messages/' + env.messages.work.id;
  const file = path.join(dir, 'reminder.json');
  await writeFile(file, JSON.stringify({ dueAt: new Date(Date.now() + 86400000).toISOString() }));
  assert.ok(await json(['api', message + '/follow-up', '-X', 'PUT', '-d', '@' + file]));
  const draft = await json(['draft', 'create', '--to', 'recipient@example.com', '--body', 'Queued with confirmation', '--account', String(env.accounts.work.id)]);
  const send = ['api', '/api/v1/drafts/' + draft.id + '//send?source=cli', '-X', 'post', '-d', '-'];
  assert.match(failure(await run(send), 2, 400).hint, /--yes/);
  assert.match(failure(await run(['api', 'drafts/' + draft.id + '/send', '-X', 'POST']), 2, 400).hint, /--yes/);
  const draftPath = '/api/v1/drafts/' + draft.id;
  for (const route of [
    draftPath + '/send/%2e%2e/send', draftPath + '/x/%2e%2e/send', message + '/x/%2e%2e/unsubscribe',
    draftPath + '/x%2F%2e%2e%2Fsend', message + '/x%2f..%2f%2e%2funsubscribe',
  ]) assert.match(failure(await run(['api', route, '-X', 'POST']), 2, 400).hint, /--yes/);
  assert.match(failure(await run(['api', draftPath + '/%zz', '-X', 'POST']), 2, 400).error, /percent encoding/);
  failure(await run(['api', '/ignored-senders/c%3A%40example.com', '-X', 'DELETE']), 3, 403);
  assert.equal((await json([...send, '--yes'], { input: '{"delaySec":60}' })).status, 'queued');
  await env.db.update(env.schema.messages).set({ listInfo: { http: 'https://example.com/preferences' } }).where(eq(env.schema.messages.id, env.messages.work.id));
  assert.match(failure(await run(['api', message + '/unsubscribe/?confirm=1', '-X', 'POST']), 2, 400).hint, /--yes/);
  const result = await json(['api', message + '/unsubscribe', '-X', 'POST', '--yes']);
  assert.equal(result.method, 'link');
});

test('usage and HTTP errors are single-line JSON with the corresponding exit status', async () => {
  assert.match(failure(await run(['msg', 'get', '--unknown']), 2, 400).hint, /API keys/);
  failure(await run(['auth', 'login', '--key', 'unused', '--help']), 2, 400);
  failure(await run(['auth', 'login', '--url', env.base], { input: 'invalid' }), 2, 400);
  failure(await run(['api', '/api/v1/rules']), 3, 403);
  failure(await run(['api', '/api/v1/nope']), 4, 404);
  failure(await run(['msg', 'batch', 'move', String(env.messages.work.id)]), 2, 400);
});

test('gateway errors stay short and keep their status, and broken batches report their progress', async (t) => {
  let batches = 0;
  const gateway = createServer((req, res) => {
    req.resume();
    const send = (status: number, type: string, body: string) => void res.writeHead(status, { 'content-type': type }).end(body);
    if (req.url!.endsWith('/html')) return send(502, 'text/html', '<html>' + 'x'.repeat(100_000));
    if (req.url!.endsWith('/broken')) return send(502, 'application/json', '<html>bad gateway</html>');
    if (req.url!.endsWith('/cut')) return send(200, 'application/json', '{"items":[');
    if (++batches === 2) return send(502, 'application/json', '{"error":"mail server offline"}');
    send(200, 'application/json', '{"updated":1000}');
  });
  await new Promise<void>((r) => gateway.listen(0, 'localhost', r));
  t.after(() => new Promise<void>((r) => gateway.close(() => r())));
  const vars = { DAMAIL_URL: 'http://localhost:' + (gateway.address() as AddressInfo).port };
  assert.ok(failure(await run(['api', '/html'], { vars }), 1, 502).error.length <= 501);
  failure(await run(['api', '/broken'], { vars }), 1, 502);
  const invalid = JSON.parse((await run(['api', '/cut'], { vars })).stderr);
  assert.match(invalid.error, /JSON response/);
  assert.equal(invalid.status, null);
  const input = Array.from({ length: 2500 }, (_, i) => i + 1).join('\n');
  const err = failure(await run(['msg', 'batch', 'read', '-'], { vars, input }), 1, 502);
  assert.equal(err.processed, 1000);
  assert.deepEqual(err.batches, [{ updated: 1000 }]);
  assert.equal(batches, 2);
});

test('long attachment names are shortened to fit the file system and keep their extension', async (t) => {
  const { messages } = env.schema;
  const where = eq(messages.id, attachmentId);
  const { attachments } = (await env.db.query.messages.findFirst({ where }))!;
  t.after(async () => { await env.db.update(messages).set({ attachments }).where(where); });
  for (const [filename, ext] of [['会议记录'.repeat(80) + '.pdf', '.pdf'], ['📝'.repeat(200), ''], ['a.' + 'b'.repeat(400), '']]) {
    await env.db.update(messages).set({ attachments: attachments.map((a) => a.inline ? a : { ...a, filename }) }).where(where);
    const result = await json(['att', 'pull', String(attachmentId), '-o', path.join(dir, 'long')]);
    assert.ok(Buffer.byteLength(path.basename(result.path)) <= 220);
    assert.ok(result.filename.endsWith(ext) && result.filename.isWellFormed());
    assert.ok(filename.startsWith(result.filename.slice(0, result.filename.length - ext.length)));
    assert.deepEqual(await readFile(result.path), content);
  }
});

test('installation guides use the repository distribution', async () => {
  const docs = [
    'README.md', 'README.zh-CN.md', 'skills/damail/SKILL.md', 'skills/damail/references/api.md', 'skills/damail/references/search.md',
    'website/src/content/docs/docs/cli.md', 'website/src/content/docs/zh/docs/cli.md',
  ];
  for (const file of docs) {
    assert.doesNotMatch(await readFile(path.join(root, file), 'utf8'), /npx\s+@damail|npm\s+i(nstall)?\s+(-g\s+)?(@damail|damail)/i, file);
  }
});
