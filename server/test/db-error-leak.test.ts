/**
 * 数据库写入失败时，错误文字不能带出邮件内容：drizzle 的 message 含整条 SQL 和全部参数，
 * PostgreSQL 的 message / detail 也可能带字段值。覆盖账户状态、异常通知、日志、接口响应、任务记录，以及邮箱 OAuth 凭据和 MCP 授权记录。
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import { format } from 'node:util';
import { and, eq, sql } from 'drizzle-orm';
import type { ImapFlow } from 'imapflow';
import { Browser, PASSWORD, setup, startAuthorize, type Env } from './helpers.js';

const SUBJECT = 'Quarterly-Subject-7f3a';
const BODY = 'Confidential-Body-91bc';
const SENDER = 'leaky-sender@example.com';
const SOURCE = `From: ${SENDER}\r\nDate: ${new Date().toUTCString()}\r\nSubject: ${SUBJECT}\r\n\r\n${BODY}\r\n`;

let env: Env;
before(async () => {
  env = await setup();
  const { encryptChannelConfig } = await import('../src/services/notify.js');
  await env.db.insert(env.schema.channels).values({
    name: 'test',
    type: 'dingtalk',
    configEnc: encryptChannelConfig({ webhook: 'http://127.0.0.1:9/robot' }),
    events: ['account.error'],
  });
});
after(() => env?.close());

function assertClean(text: string, where: string) {
  for (const secret of [SUBJECT, BODY, SENDER, 'Failed query', 'params:', 'insert into'])
    assert.ok(!text.includes(secret), `${where} 泄露了「${secret}」：${text.slice(0, 300)}`);
}

/** 收集 console 输出，按 console 的格式化方式展开（Error 对象会带上 stack、query、params） */
function captureLogs(t: TestContext) {
  const lines: string[] = [];
  for (const m of ['log', 'warn', 'error'] as const) t.mock.method(console, m, (...args: unknown[]) => void lines.push(format(...args)));
  return lines;
}

/** 检查账户的 last_error、异常通知和日志：不含邮件内容，但能看出是什么数据库错误 */
async function assertSyncError(accountId: number, logs: string[]) {
  const account = await env.db.query.accounts.findFirst({ where: eq(env.schema.accounts.id, accountId) });
  assert.equal(account!.status, 'error');
  assertClean(account!.lastError!, 'last_error');
  assert.match(account!.lastError!, /23503.*messages_folder_id/);

  const { jobs } = env.schema;
  const find = () =>
    env.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, 'notify'), sql`(${jobs.payload}->'notice'->'data'->>'accountId')::int = ${accountId}`));
  // emitEvent 是异步发出的，写进队列要多久取决于数据库：先等到有，再多等一会儿确认没有多发
  for (const end = Date.now() + 10_000; !(await find()).length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  const notices = await find();
  assert.equal(notices.length, 1);
  assertClean(JSON.stringify(notices[0]!.payload), '异常通知');
  assert.equal((notices[0]!.payload.notice as { body: string }).body, account!.lastError);

  const line = logs.find((l) => l.includes('同步失败'));
  assert.match(line ?? '', /23503/);
  assertClean(logs.join('\n'), '日志');
}

test('IMAP 同步时入库失败，状态、通知和日志都不含邮件内容', async (t) => {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const { folders } = env.schema;
  const folderId = env.messages.work.folderId;
  await env.db.update(folders).set({ uidValidity: 1n, lastUid: 1 }).where(eq(folders.id, folderId));
  const worker = new AccountWorker(env.accounts.work.id);
  let closed = false;
  const client = {
    usable: true,
    mailbox: { exists: 2, uidValidity: 1n, uidNext: 3 },
    capabilities: new Map(),
    getMailboxLock: async () => ({ release() {} }),
    search: async () => [2],
    fetchAll: async (uids: number[] | string, query: { source?: unknown }) => {
      if (typeof uids === 'string') return [];
      // 取到邮件后、入库前，文件夹被删掉：插入时触发外键错误
      if (query.source) await env.db.delete(folders).where(eq(folders.id, folderId));
      return uids.map((uid) => ({ uid, size: SOURCE.length, source: Buffer.from(SOURCE), flags: new Set<string>() }));
    },
    close: () => void (closed = true),
  };
  worker['client'] = client as unknown as ImapFlow;
  worker['pending'] = 'inbox';
  const logs = captureLogs(t);
  await worker['drain']();
  assert.ok(closed);
  await assertSyncError(worker.accountId, logs);
});

test('Graph 同步时入库失败，状态、通知和日志都不含邮件内容', async (t) => {
  const { GraphWorker } = await import('../src/sync/graph-worker.js');
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { accounts, folders } = env.schema;
  const folderId = env.messages.home.folderId;
  await env.db.update(accounts).set({
    authType: 'oauth2', protocol: 'graph', provider: 'outlook',
    secretEnc: encryptSecret(JSON.stringify({ accessToken: 'test', expiresAt: Date.now() + 3600000 })),
  }).where(eq(accounts.id, env.accounts.home.id));
  await env.db.update(folders).set({ remoteId: 'inbox', deltaLink: '/delta', lastUid: 1 }).where(eq(folders.id, folderId));
  // nextUid 先更新文件夹行，所以要在它之后、插入邮件之前删掉文件夹
  await env.db.execute(sql`CREATE FUNCTION drop_folder() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM folders WHERE id = NEW.folder_id; RETURN NEW; END $$`);
  await env.db.execute(sql.raw(`CREATE TRIGGER drop_folder BEFORE INSERT ON messages FOR EACH ROW WHEN (NEW.folder_id = ${folderId}) EXECUTE FUNCTION drop_folder()`));
  t.after(() => env.db.execute(sql`DROP FUNCTION drop_folder CASCADE`));
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    url.endsWith('/$value') ? new Response(SOURCE) : Response.json({ value: [{ id: 'new' }], '@odata.deltaLink': '/later' }),
  );
  const worker = new GraphWorker(env.accounts.home.id);
  worker['running'] = true;
  worker['pending'] = 'inbox';
  const logs = captureLogs(t);
  await worker['drain']();
  await assertSyncError(worker.accountId, logs);
});

test('接口遇到数据库错误时，响应和日志不含提交的内容', async (t) => {
  const logs = captureLogs(t);
  // NUL 字符 PostgreSQL 存不了，写草稿时报 22021
  const res = await fetch(`${env.base}/api/v1/drafts`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.apiKey.value}`, 'content-type': 'application/json' },
    body: JSON.stringify({ accountId: env.accounts.work.id, to: [SENDER], subject: `${SUBJECT}\0`, body: BODY }),
  });
  const text = await res.text();
  assert.equal(res.status, 500, text);
  assertClean(text, '响应');
  assert.match(text, /22021/);
  assertClean(logs.join('\n'), '日志');
  assert.match(logs.join('\n'), /\[http\].*22021[\s\S]*\n\s+at /, '日志保留调用栈，方便排查');
});

test('任务失败时，任务记录和日志不含邮件内容', async (t) => {
  const { registerJob, enqueue, startJobs, stopJobs } = await import('../src/services/jobs.js');
  const { jobs, messages } = env.schema;
  registerJob('db_error_test', async () => {
    await env.db.insert(messages).values({ accountId: 0, folderId: 0, uid: 1, threadId: 't', subject: SUBJECT, textBody: BODY, fromAddress: SENDER, date: new Date() });
  });
  await env.db.delete(jobs);
  const logs = captureLogs(t);
  t.after(stopJobs);
  await startJobs();
  await enqueue('db_error_test', {});
  let job: typeof jobs.$inferSelect | undefined;
  for (let i = 0; i < 100 && job?.status !== 'failed'; i++) {
    await new Promise((r) => setTimeout(r, 50));
    job = await env.db.query.jobs.findFirst({ where: eq(jobs.type, 'db_error_test') });
  }
  assert.equal(job?.status, 'failed');
  assert.match(job!.error!, /23503/);
  assertClean(job!.error!, '任务记录');
  assert.match(logs.join('\n'), /db_error_test#\d+ 失败/);
  assertClean(logs.join('\n'), '日志');
});

test('数据库错误只给错误码和约束名，其他错误保持原样', async () => {
  const { describeDbError, errorMessage, loggableError } = await import('../src/lib/db-errors.js');
  const { pool } = await import('../src/db/index.js');
  const { describeImapError } = await import('../src/sync/imap.js');
  const { describeGraphError } = await import('../src/sync/graph.js');
  const { describeSmtpError } = await import('../src/services/send.js');
  const failure = (run: Promise<unknown>) => run.then(() => assert.fail('应该报错'), (err: unknown) => err);

  // 22P02 的 PostgreSQL message 本身就带着字段值；正文里再放一行假的调用栈
  const value = `${SUBJECT}\n    at ${BODY}`;
  const wrapped = await failure(env.db.execute(sql`SELECT ${value}::int`));
  const raw = await failure(pool.query('SELECT $1::int', [value]));
  assert.ok((raw as Error).message.includes(SUBJECT));
  for (const err of [wrapped, raw]) {
    assert.match(describeDbError(err)!, /22P02/);
    for (const text of [errorMessage(err), describeImapError(err), describeGraphError(err), describeSmtpError(err), format(loggableError(err))]) assertClean(text, '错误描述');
    assert.match(format(loggableError(err)), /\n\s+at /);
  }

  const plain = new Error('Mailbox does not exist');
  assert.equal(describeDbError(plain), null);
  assert.equal(errorMessage(plain), plain.message);
  assert.equal(loggableError(plain), plain);
  assert.equal(describeImapError(plain), plain.message);
});

// ---------- 邮箱 OAuth 凭据 ----------

async function login() {
  const browser = new Browser(env.base);
  const res = await browser.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: env.base },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  return browser;
}

/** 替换服务商的令牌接口，其他请求（测试自己访问服务）照常发出 */
function mockTokenEndpoint(t: TestContext, respond: () => Response) {
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) =>
    /^https:\/\/(oauth2\.googleapis\.com|login\.microsoftonline\.com)\//.test(String(input)) ? Promise.resolve(respond()) : realFetch(input, init),
  );
}

const NEW_REFRESH_TOKEN = 'refresh-token-8e41';
// 有效期不到 5 分钟，每次取凭证都会重新刷新
const newTokens = (extra: object = {}) => Response.json({ access_token: 'access-token-5d2c', refresh_token: NEW_REFRESH_TOKEN, expires_in: 60, ...extra });

/** 记下真正写进 SQL 参数的新凭据密文，用来检查有没有泄露 */
async function captureCiphertexts(t: TestContext) {
  const { decryptSecret } = await import('../src/lib/crypto.js');
  const { pool } = await import('../src/db/index.js');
  const found = new Set<string>();
  const realQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  t.mock.method(pool, 'query', (...args: unknown[]) => {
    for (const v of Array.isArray(args[1]) ? args[1] : []) {
      try {
        if (typeof v === 'string' && decryptSecret(v).includes(NEW_REFRESH_TOKEN)) found.add(v);
      } catch {
        // 不是密文
      }
    }
    return realQuery(...args);
  });
  return found;
}

/** 让 OAuth 账户之后的写入都失败。NOT VALID：不检查已有的行 */
async function rejectOAuthWrites(t: TestContext) {
  t.after(() => env.db.execute(sql`ALTER TABLE accounts DROP CONSTRAINT IF EXISTS reject_oauth`));
  await env.db.execute(sql`ALTER TABLE accounts ADD CONSTRAINT reject_oauth CHECK (auth_type <> 'oauth2') NOT VALID`);
}

function assertNoCredentials(text: string, where: string, secrets: Iterable<string>) {
  assertClean(text, where);
  for (const secret of secrets) assert.ok(!text.includes(secret), `${where}泄露了「${secret}」`);
}

/** 令牌已过期的 OAuth 邮箱，取凭证时会先刷新 */
async function expiredOAuthAccount(provider: 'gmail' | 'outlook', email: string, smtpPort = 1) {
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const [row] = await env.db
    .insert(env.schema.accounts)
    .values({
      name: email, email, username: email, provider, protocol: 'imap', authType: 'oauth2',
      imapHost: '127.0.0.1', imapPort: 1, smtpHost: '127.0.0.1', smtpPort, smtpSecure: false,
      secretEnc: encryptSecret(JSON.stringify({ refreshToken: 'refresh-token-old', accessToken: 'expired', expiresAt: 0 })),
      enabled: false, status: 'disabled',
    })
    .returning();
  return row!;
}

test('OAuth 回调写库失败时，跳转地址和日志不含邮箱地址和加密后的凭据', async (t) => {
  const { saveOAuthConfig } = await import('../src/services/oauth.js');
  await saveOAuthConfig('google', { clientId: 'client-id', clientSecret: 'client-secret' });
  const browser = await login();
  let token: () => Response;
  mockTokenEndpoint(t, () => token());
  const granted = (email: string) => () =>
    newTokens({ id_token: `e30.${Buffer.from(JSON.stringify({ email, name: 'Leaky Owner' })).toString('base64url')}.sig` });
  const ciphertexts = await captureCiphertexts(t);
  const logs = captureLogs(t);
  const callback = async (account?: number) => {
    const start = await browser.request(`/api/oauth/google/start${account ? `?account=${account}` : ''}`);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const res = await browser.request(`/api/oauth/google/callback?code=c&state=${state}`);
    assert.equal(res.status, 302);
    return new URL(res.headers.get('location')!, env.base).searchParams.get('oauth_error');
  };

  // 其他错误的提示保持原样
  token = () => Response.json({ error: 'invalid_grant', error_description: 'Code was already redeemed' }, { status: 400 });
  assert.equal(await callback(), 'Code was already redeemed');

  await rejectOAuthWrites(t);
  const cases = [
    { name: '新增邮箱', email: 'new-owner@example.com', account: undefined },
    { name: '重新授权', email: env.accounts.work.email, account: env.accounts.work.id },
  ];
  for (const { name, email, account } of cases) {
    ciphertexts.clear();
    logs.length = 0;
    token = granted(email);
    const error = await callback(account);
    assert.equal(ciphertexts.size, 1, `${name}：应该执行到写库这一步`);
    assertNoCredentials(error!, `${name}的跳转地址`, [email, 'Leaky Owner', ...ciphertexts]);
    assertNoCredentials(logs.join('\n'), `${name}的日志`, [email, 'Leaky Owner', ...ciphertexts]);
    assert.match(error!, /23514 reject_oauth/);
  }
});

test('测试邮箱连接时保存新令牌失败，响应不含邮箱地址和加密后的凭据', async (t) => {
  const { saveOAuthConfig } = await import('../src/services/oauth.js');
  await saveOAuthConfig('google', { clientId: 'client-id', clientSecret: 'client-secret' });
  const account = await expiredOAuthAccount('gmail', 'conn-test@example.com');
  const browser = await login();
  mockTokenEndpoint(t, () => newTokens());
  const ciphertexts = await captureCiphertexts(t);
  const logs = captureLogs(t);
  await rejectOAuthWrites(t);
  const res = await browser.request('/api/admin/accounts/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-damail': '1' },
    body: JSON.stringify({ id: account.id }),
  });
  const text = await res.text();
  assert.equal(ciphertexts.size, 1, `应该执行到写库这一步：${text}`);
  assertNoCredentials(text, '响应', [account.email, ...ciphertexts]);
  assertNoCredentials(logs.join('\n'), '日志', [account.email, ...ciphertexts]);
  assert.match(text, /23514 reject_oauth/);
});

test('发出后保存到「已发送」时保存新令牌失败，草稿的错误说明不含加密后的凭据', async (t) => {
  const { saveOAuthConfig } = await import('../src/services/oauth.js');
  const { startOutbox, stopOutbox } = await import('../src/services/send.js');
  const { closeImapWriters } = await import('../src/sync/imap-writer.js');
  const { drafts, folders } = env.schema;
  await saveOAuthConfig('microsoft', { clientId: 'client-id', clientSecret: 'client-secret' });

  // 最小的 SMTP 服务器：收下邮件后才让账户写入失败，这样发信成功、保存副本时出错
  const smtp = net.createServer((socket) => {
    let inData = false;
    let buffer = '';
    const reply = (line: string) => socket.write(`${line}\r\n`);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (inData) {
        if (!buffer.includes('\r\n.\r\n')) return;
        inData = false;
        buffer = '';
        void rejectOAuthWrites(t).then(() => reply('250 queued'));
        return;
      }
      for (let i = buffer.indexOf('\r\n'); i >= 0 && !inData; i = buffer.indexOf('\r\n')) {
        const verb = buffer.slice(0, i).split(' ')[0]!.toUpperCase();
        buffer = buffer.slice(i + 2);
        if (verb === 'EHLO') reply('250-localhost\r\n250 AUTH XOAUTH2');
        else if (verb === 'AUTH') reply('235 ok');
        else if (verb === 'DATA') {
          inData = true;
          reply('354 go ahead');
        } else reply(verb === 'QUIT' ? '221 bye' : '250 ok');
      }
    });
    reply('220 localhost ESMTP');
  });
  await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => smtp.close(r)));
  t.after(stopOutbox);
  // 写连接有 60 秒的空闲定时器，不关掉进程退不出去
  t.after(closeImapWriters);

  const account = await expiredOAuthAccount('outlook', 'sent-copy@example.com', (smtp.address() as net.AddressInfo).port);
  await env.db.insert(folders).values({ accountId: account.id, path: 'Sent', name: 'Sent', specialUse: '\\Sent' });
  mockTokenEndpoint(t, () => newTokens());
  const ciphertexts = await captureCiphertexts(t);
  const logs = captureLogs(t);
  const [draft] = await env.db
    .insert(drafts)
    .values({ accountId: account.id, subject: SUBJECT, body: BODY, to: [{ address: 'friend@example.com' }], source: 'web', status: 'queued', sendAt: new Date(0) })
    .returning();
  await startOutbox();
  let row: typeof draft | undefined;
  for (let i = 0; i < 200 && !row?.error; i++) {
    await new Promise((r) => setTimeout(r, 50));
    row = await env.db.query.drafts.findFirst({ where: eq(drafts.id, draft!.id) });
  }
  assert.equal(row?.status, 'sent', row?.error ?? '');
  assert.equal(ciphertexts.size, 2, '发信和保存副本各刷新一次令牌');
  assertNoCredentials(row!.error!, '草稿的错误说明', [account.email, ...ciphertexts]);
  assert.match(row!.error!, /23514 reject_oauth/);
  assert.ok(![...ciphertexts].some((c) => logs.join('\n').includes(c)), '日志泄露了密文');
});

test('MCP 授权记录写库失败时，日志和错误页不含授权内容', async (t) => {
  const state = 'leaky-state-6b9d';
  const logs = captureLogs(t);
  await env.db.execute(sql`ALTER TABLE oauth_payloads ADD CONSTRAINT reject_payload CHECK (false) NOT VALID`);
  t.after(() => env.db.execute(sql`ALTER TABLE oauth_payloads DROP CONSTRAINT reject_payload`));
  const { res } = await startAuthorize(env, new Browser(env.base), { scope: 'mail:read', state });
  const page = await res.text();
  const line = logs.find((l) => l.includes('server_error'));
  assert.ok(line, `应该触发 server_error：${res.status} ${page.slice(0, 200)}`);
  assertClean(page, '错误页');
  assertNoCredentials(line, '日志', [state, 'code_challenge']);
  assert.match(line, /23514 reject_payload/);
});
