/**
 * 发件队列：只有确定还没开始投递时才自动重试；退订邮件真正发出后才算退订；引用原文里的图片随邮件发出。
 * 用本机的简易 SMTP 服务器，不访问外网。
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { eq, inArray, sql } from 'drizzle-orm';
import pg from 'pg';
import { Browser, loseCommit, PASSWORD, setup, TEST_DB, type Env } from './helpers.js';

type Mode = 'ok' | 'drop-greeting' | 'drop-auth' | 'drop-mail' | 'drop-after-data' | 'reject' | 'reject-nul';

let env: Env;
let web: Browser;
let outbox: typeof import('../src/services/send.js');
let mode: Mode = 'ok';
let connections = 0;
let received: string[] = [];
const sockets = new Set<net.Socket>();

const smtp = net.createServer((socket) => {
  connections++;
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  if (mode === 'drop-greeting') return void socket.destroy();
  socket.write('220 test ESMTP\r\n');
  let buf = '';
  let data = false;
  socket.on('data', (chunk) => {
    buf += chunk.toString('latin1');
    for (;;) {
      if (data) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        received.push(buf.slice(0, end));
        buf = buf.slice(end + 5);
        data = false;
        // 正文已经收下，回 250 之前断线
        if (mode === 'drop-after-data') return void socket.destroy();
        socket.write('250 queued\r\n');
        continue;
      }
      const eol = buf.indexOf('\r\n');
      if (eol < 0) return;
      const line = buf.slice(0, eol).toUpperCase();
      buf = buf.slice(eol + 2);
      if (line.startsWith('EHLO')) socket.write('250-test\r\n250 AUTH PLAIN\r\n');
      else if (line.startsWith('AUTH')) {
        if (mode === 'drop-auth') return void socket.destroy();
        socket.write('235 ok\r\n');
      } else if (line.startsWith('MAIL')) {
        if (mode === 'drop-mail') return void socket.destroy();
        socket.write(mode === 'reject' ? '550 no\r\n' : mode === 'reject-nul' ? '550 bad\0user\r\n' : '250 ok\r\n');
      } else if (line.startsWith('RCPT') && line.includes('REJECTED')) {
        socket.write('550 no such recipient\r\n');
      } else if (line === 'DATA') {
        data = true;
        socket.write('354 go\r\n');
      } else if (line === 'QUIT') socket.end('221 bye\r\n');
      else socket.write('250 ok\r\n');
    }
  });
});

before(async () => {
  env = await setup();
  await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
  const { encryptSecret } = await import('../src/lib/crypto.js');
  await env.db.update(env.schema.accounts).set({
    secretEnc: encryptSecret('test-password'),
    smtpHost: '127.0.0.1',
    smtpPort: (smtp.address() as net.AddressInfo).port,
    smtpSecure: false,
  });
  web = new Browser(env.base);
  const res = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  outbox = await import('../src/services/send.js');
  // 队列每 2 秒查一次，测试里加快
  const { setInterval } = globalThis;
  globalThis.setInterval = ((run: () => void) => setInterval(run, 50)) as typeof globalThis.setInterval;
  await outbox.startOutbox().finally(() => (globalThis.setInterval = setInterval));
});
after(async () => {
  outbox?.stopOutbox();
  for (const s of sockets) s.destroy();
  await new Promise((r) => smtp.close(r));
  await env?.close();
});
beforeEach(() => {
  mode = 'ok';
  connections = 0;
  received = [];
});

const call = (method: string, url: string, body?: unknown) =>
  web.request(url, {
    method,
    headers: { 'content-type': 'application/json', origin: env.base, 'x-damail': '1' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const draftOf = async (id: number) => (await env.db.query.drafts.findFirst({ where: eq(env.schema.drafts.id, id) }))!;

async function newDraft(to = ['friend@example.com']) {
  const [d] = await env.db
    .insert(env.schema.drafts)
    .values({ accountId: env.accounts.work.id, to: to.map((address) => ({ address })), subject: 'delivery', body: 'hi' })
    .returning();
  return d!.id;
}

/** 立即到期，等队列处理完这一次。调用前别先让草稿到期：队列可能已经在发，这里会把它又放回队列 */
async function process(id: number) {
  const { attempts } = await draftOf(id);
  await env.db.update(env.schema.drafts).set({ status: 'queued', sendAt: new Date(0) }).where(eq(env.schema.drafts.id, id));
  for (let i = 0; i < 200; i++) {
    const d = await draftOf(id);
    if (d.attempts > attempts && d.status !== 'sending') return d;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('队列没有处理这封邮件');
}

describe('自动重试', () => {
  test('正文发完、服务器确认之前断线：标为失败，不再自动发第二封', async () => {
    mode = 'drop-after-data';
    const d = await process(await newDraft());
    assert.equal(received.length, 1, '服务器已经收下正文');
    assert.equal(d.status, 'failed');
    assert.match(d.error!, /无法确认是否已发出/);
  });

  test('开始提交邮件后断线：同样不自动重试', async () => {
    mode = 'drop-mail';
    assert.equal((await process(await newDraft())).status, 'failed');
  });

  for (const m of ['drop-greeting', 'drop-auth'] as const)
    test(`会话就绪之前断线（${m}）：稍后重试，恢复后发出一封`, async () => {
      mode = m;
      const id = await newDraft();
      const d = await process(id);
      assert.equal(d.status, 'queued');
      assert.ok(d.sendAt!.getTime() > Date.now());
      assert.equal(received.length, 0);
      mode = 'ok';
      assert.equal((await process(id)).status, 'sent');
      assert.equal(received.length, 1);
    });

  test('连接被拒绝：重试，次数用完后标为失败', async () => {
    const { accounts } = env.schema;
    await env.db.update(accounts).set({ smtpPort: 1 }).where(eq(accounts.id, env.accounts.work.id));
    try {
      const id = await newDraft();
      assert.equal((await process(id)).status, 'queued');
      assert.equal((await process(id)).status, 'queued');
      assert.equal((await process(id)).status, 'failed');
      assert.equal(connections, 0);
    } finally {
      await env.db.update(accounts).set({ smtpPort: (smtp.address() as net.AddressInfo).port }).where(eq(accounts.id, env.accounts.work.id));
    }
  });

  test('服务器明确拒收：显示原因，不说「无法确认」', async () => {
    mode = 'reject';
    const d = await process(await newDraft());
    assert.equal(d.status, 'failed');
    assert.doesNotMatch(d.error!, /无法确认/);
  });
});

describe('部分收件人被拒收', () => {
  test('记为已发送，同时列出被拒的地址和原因，不自动重发', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const id = await newDraft(['friend@example.com', 'rejected-1@example.com', 'rejected-2@example.com']);
    // 一变成「已发送」说明就在，不用等收尾
    const d = await process(id);
    assert.equal(d.status, 'sent');
    assert.match(d.error!, /rejected-1@example\.com（550 no such recipient）、rejected-2@example\.com（550 no such recipient）/);
    assert.doesNotMatch(d.error!, /friend@/);
    // 测试账户没有「已发送」文件夹，收尾还会加一条说明，不能把被拒的提示盖掉
    for (let i = 0; i < 100 && !(await draftOf(id)).error!.includes('已发送」文件夹'); i++) await new Promise((r) => setTimeout(r, 50));
    const settled = await draftOf(id);
    assert.match(settled.error!, /rejected-1@example\.com.*；没有找到「已发送」文件夹/);
    assert.deepEqual([settled.status, settled.attempts, received.length], ['sent', 1, 1]);
  });

  test('全部被拒收：仍标为失败', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const d = await process(await newDraft(['rejected@example.com']));
    assert.equal(d.status, 'failed');
    assert.match(d.error!, /收件人被服务器拒绝：550 no such recipient/);
    assert.equal(received.length, 0);
  });
});

describe('退订邮件', () => {
  let uid = 7000;
  async function listMail() {
    const n = ++uid;
    const [m] = await env.db
      .insert(env.schema.messages)
      .values({
        accountId: env.accounts.work.id,
        folderId: env.messages.work.folderId,
        uid: n,
        threadId: `list-${n}`,
        messageId: `<list-${n}@news.example>`,
        subject: 'news',
        fromAddress: `news-${n}@news.example`,
        textBody: 'x',
        listInfo: { id: `list-${n}`, mailto: 'mailto:leave@news.example?subject=bye' },
        date: new Date(),
      })
      .returning();
    return m!.id;
  }
  const unsubscribe = async (id: number) => {
    const res = await call('POST', `/api/v1/messages/${id}/unsubscribe`);
    return { status: res.status, body: (await res.json()) as { status: string; draftId: number; error?: string } };
  };
  const rowOf = async (messageId: number) => (await env.db.query.unsubscriptions.findFirst({ where: eq(env.schema.unsubscriptions.messageId, messageId) }))!;
  const listed = async (messageId: number, filter: 'all' | 'unsubscribed') => {
    const { querySubscriptions } = await import('../src/services/subscriptions.js');
    return (await querySubscriptions({ accountIds: null }, { filter, limit: 300 })).items.find((r) => r.latestMessageId === messageId);
  };

  test('入队时只是待发送，发出后才算退订；之后删除发送记录不影响', async () => {
    const id = await listMail();
    const { status, body } = await unsubscribe(id);
    assert.equal(status, 200);
    assert.equal(body.status, 'sending');
    assert.equal((await rowOf(id)).status, 'sending');
    assert.equal((await listed(id, 'all'))!.unsubscribed!.status, 'sending');
    assert.equal(await listed(id, 'unsubscribed'), undefined, '没发出不进「已退订」');

    assert.equal((await process(body.draftId)).status, 'sent');
    assert.equal((await rowOf(id)).status, 'done');
    assert.ok(await listed(id, 'unsubscribed'));
    assert.equal((await call('DELETE', `/api/v1/drafts/${body.draftId}`)).status, 200);
    const row = await rowOf(id);
    assert.deepEqual([row.status, row.draftId], ['done', null]);
  });

  test('撤销后不算退订；重新发出这封草稿后才算', async () => {
    const id = await listMail();
    const { body } = await unsubscribe(id);
    assert.equal((await call('POST', `/api/v1/drafts/${body.draftId}/cancel`)).status, 200);
    assert.equal((await rowOf(id)).status, 'failed');
    assert.equal((await call('POST', `/api/v1/drafts/${body.draftId}/send`, {})).status, 200);
    assert.equal((await rowOf(id)).status, 'sending');
    assert.equal((await process(body.draftId)).status, 'sent');
    assert.equal(received.length, 1);
    assert.equal((await rowOf(id)).status, 'done');
  });

  test('撤销后删除草稿：不算退订', async () => {
    const id = await listMail();
    const { body } = await unsubscribe(id);
    await call('POST', `/api/v1/drafts/${body.draftId}/cancel`);
    assert.equal((await call('DELETE', `/api/v1/drafts/${body.draftId}`)).status, 200);
    const row = await rowOf(id);
    assert.deepEqual([row.status, row.draftId], ['failed', null]);
  });

  test('发送失败：不算退订，记下原因', async () => {
    mode = 'reject';
    const id = await listMail();
    const { body } = await unsubscribe(id);
    assert.equal((await process(body.draftId)).status, 'failed');
    const row = await rowOf(id);
    assert.equal(row.status, 'failed');
    assert.ok(row.error);
  });

  test('提交审批、被拒绝都不算退订', async () => {
    const id = await listMail();
    const { body } = await unsubscribe(id);
    await call('POST', `/api/v1/drafts/${body.draftId}/cancel`);
    assert.equal((await call('POST', `/api/v1/drafts/${body.draftId}/submit`, {})).status, 200);
    assert.equal((await rowOf(id)).status, 'sending');
    assert.equal((await call('POST', `/api/v1/drafts/${body.draftId}/reject`, {})).status, 200);
    assert.equal((await rowOf(id)).status, 'failed');
  });

  test('还在等着发出时再点一次：沿用同一封，不发第二封', async () => {
    const id = await listMail();
    const first = await unsubscribe(id);
    assert.equal((await unsubscribe(id)).body.draftId, first.body.draftId);
  });

  test('没能入队：报错，不留草稿，也不算退订', async () => {
    const { accounts, drafts } = env.schema;
    const id = await listMail();
    const count = await env.db.$count(drafts);
    await env.db.update(accounts).set({ smtpHost: null }).where(eq(accounts.id, env.accounts.work.id));
    try {
      assert.ok((await unsubscribe(id)).status >= 400);
    } finally {
      await env.db.update(accounts).set({ smtpHost: '127.0.0.1' }).where(eq(accounts.id, env.accounts.work.id));
    }
    assert.equal(await env.db.$count(drafts), count);
    assert.equal((await rowOf(id)).status, 'failed');
  });
});

describe('发送时数据库断开', () => {
  const queue = (ids: number[]) =>
    env.db.update(env.schema.drafts).set({ status: 'queued', sendAt: new Date(0) }).where(inArray(env.schema.drafts.id, ids));
  const until = async (ok: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 15_000; !(await ok()); await new Promise((r) => setTimeout(r, 30))) assert.ok(Date.now() < end, '超时');
  };

  test('同一批里发出的恢复后记为已发送，没开始的回到队列；不重发、不漏发', async (t) => {
    const { pool } = await import('../src/db/index.js');
    const warn = t.mock.method(console, 'warn', () => {});
    let down = false;
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    t.mock.method(pool, 'connect', ((cb?: (err: Error) => void) => {
      // 第一封的正文收下之后数据库就断了
      if (received.length === 1 && !recovered) down = true;
      if (!down) return cb ? connect(cb) : connect();
      const err = new Error('database is down');
      return cb ? cb(err) : Promise.reject(err);
    }) as typeof pool.connect);
    let recovered = false;
    const ids = [await newDraft(), await newDraft(), await newDraft()];
    await queue(ids);
    await until(() => warn.mock.calls.filter((c) => String(c.arguments[0]).includes('没写进数据库')).length === 3);
    recovered = true;
    down = false;
    const rows = () => Promise.all(ids.map(draftOf));
    await until(async () => (await rows()).every((d) => d.status !== 'sending'));
    assert.deepEqual((await rows()).map((d) => d.status).sort(), ['queued', 'queued', 'sent']);
    assert.equal(received.length, 1);
    const sent = (await rows()).find((d) => d.status === 'sent')!;
    assert.match(received[0]!, new RegExp(sent.sentMessageId!.replace(/[^\w@-]/g, '.')));
    await queue((await rows()).filter((d) => d.status === 'queued').map((d) => d.id));
    await until(async () => (await rows()).every((d) => d.status === 'sent'));
    assert.equal(received.length, 3);
  });

  test('发出后写说明失败：仍是已发送', async (t) => {
    // 没有「已发送」文件夹，发出后会再更新一次草稿写说明
    await env.db.execute(sql`CREATE FUNCTION reject_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$`);
    await env.db.execute(sql`CREATE TRIGGER reject_note BEFORE UPDATE ON drafts FOR EACH ROW WHEN (OLD.status = 'sent' AND NEW.status = 'sent') EXECUTE FUNCTION reject_note()`);
    const warn = t.mock.method(console, 'warn', () => {});
    try {
      const id = await newDraft();
      assert.equal((await process(id)).status, 'sent');
      await until(() => warn.mock.calls.some((c) => String(c.arguments[0]).includes('收尾工作出错')));
      assert.equal((await draftOf(id)).status, 'sent');
    } finally {
      await env.db.execute(sql`DROP FUNCTION reject_note CASCADE`);
    }
  });

  test('服务器返回的错误里有数据库存不了的字符：照常标为失败', async () => {
    mode = 'reject-nul';
    const d = await process(await newDraft());
    assert.equal(d.status, 'failed');
    assert.match(d.error!, /baduser/);
  });

  test('「已发送」第一次没写进去：补写后收尾的说明还在', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const real = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    let cut = 0;
    t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client & { connection: { stream: net.Socket } }, ...args: unknown[]) {
      const first = args[0] as string | { text?: string };
      const text = typeof first === 'string' ? first : (first?.text ?? '');
      if (!cut && received.length && /^update "drafts" set "status"/.test(text)) {
        cut++;
        this.connection.stream.destroy();
      }
      return real.apply(this, args);
    } as never);
    const id = await newDraft();
    await queue([id]);
    // 测试账户没有「已发送」文件夹，收尾会写一条说明
    await until(async () => Boolean((await draftOf(id)).error));
    const d = await draftOf(id);
    assert.equal(cut, 1);
    assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes('没写进数据库')));
    assert.equal(d.status, 'sent');
    assert.equal(received.length, 1);
  });

  test('认领时提交成功但没收到回应：放回队列后发出一封', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const id = await newDraft();
    const lost = loseCommit(t, /^update "drafts"[^]*"attempts" \+ 1/);
    await queue([id]);
    await until(async () => (await draftOf(id)).status === 'sent');
    assert.equal(lost(), 1);
    assert.equal(received.length, 1);
    assert.equal((await draftOf(id)).attempts, 1);
  });

  test('结果没写进去期间用户已经重新处理过这封草稿：不覆盖', async (t) => {
    const { pool } = await import('../src/db/index.js');
    const warn = t.mock.method(console, 'warn', () => {});
    let down = false;
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    const mock = t.mock.method(pool, 'connect', ((cb?: (err: Error) => void) => {
      if (received.length === 1) down = true;
      if (!down) return cb ? connect(cb) : connect();
      const err = new Error('database is down');
      return cb ? cb(err) : Promise.reject(err);
    }) as typeof pool.connect);
    const id = await newDraft();
    await queue([id]);
    await until(() => warn.mock.calls.some((c) => String(c.arguments[0]).includes('没写进数据库')));
    // 另一个连接：相当于别的实例启动时标为失败，用户改过之后存成草稿
    const other = new pg.Client({ connectionString: TEST_DB });
    await other.connect();
    await other.query(`UPDATE drafts SET status = 'draft', updated_at = now() WHERE id = $1`, [id]);
    await other.end();
    mock.mock.restore();
    // 之后的邮件能发出，说明补写已经执行过
    assert.equal((await process(await newDraft())).status, 'sent');
    assert.equal((await draftOf(id)).status, 'draft');
  });
});

describe('Graph 发信的 4MB 上限', () => {
  test('回复只因引用里的图片超限：图片换成文字后发出；转发和自己的内容超限仍报错', async (t) => {
    const { accounts } = env.schema;
    const { ingestMessage } = await import('../src/services/ingest.js');
    const { encryptSecret } = await import('../src/lib/crypto.js');
    const token = encryptSecret(JSON.stringify({ refreshToken: 'test-refresh', accessToken: 'test-access', expiresAt: Date.now() + 3600_000 }));
    const home = env.accounts.home.id;
    await env.db.update(accounts).set({ protocol: 'graph', authType: 'oauth2', provider: 'outlook', secretEnc: token }).where(eq(accounts.id, home));
    t.mock.method(console, 'warn', () => {});
    const sent: string[] = [];
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!String(input).startsWith('https://graph.microsoft.com/')) return original(input, init);
      if (String(input).endsWith('/me/sendMail')) sent.push(Buffer.from(String(init!.body), 'base64').toString());
      return new Response(null, { status: 202 });
    });
    const source = Buffer.from(
      [
        'From: a@example.com', 'Subject: big', 'Message-ID: <big@example.com>', 'MIME-Version: 1.0', 'Content-Type: multipart/related; boundary="b"', '',
        '--b', 'Content-Type: text/html', '', '<p>look</p><img alt="a > b" src="cid:big (1).png"><p>end</p>',
        '--b', 'Content-Type: image/png; name="big <1>.png"', 'Content-ID: <big (1).png>', 'Content-Disposition: inline; filename="big <1>.png"',
        'Content-Transfer-Encoding: base64', '', Buffer.alloc(2.6 * 1024 * 1024, 7).toString('base64'), '--b--', '',
      ].join('\r\n'),
    );
    const msg = await ingestMessage({ accountId: home, folderId: env.messages.home.folderId, uid: 7950, source, flags: [] });
    const send = async (body: object) => {
      const res = await call('POST', '/api/v1/drafts', { sourceMessageId: msg.id, to: ['friend@example.com'], body: 'thanks', ...body });
      assert.equal(res.status, 201, await res.clone().text());
      return process(((await res.json()) as { id: number }).id);
    };

    const reply = await send({ mode: 'reply' });
    assert.equal(reply.attachments.length, 1, '草稿里带着引用的图片');
    assert.equal(reply.status, 'sent', reply.error ?? '');
    assert.equal(sent.length, 1);
    const { simpleParser } = await import('mailparser');
    const mail = await simpleParser(sent[0]!, { keepCidLinks: true });
    assert.equal(mail.attachments.length, 0);
    assert.match(mail.html as string, /<p>look<\/p>\[图片：big (&lt;|<|_)1(&gt;|>|_)\.png\]<p>end<\/p>/);
    assert.doesNotMatch(mail.html as string, /cid:|<img/);
    assert.equal(mail.messageId, reply.sentMessageId);
    for (let i = 0; i < 40 && !(await draftOf(reply.id)).error; i++) await new Promise((r) => setTimeout(r, 50));
    assert.match((await draftOf(reply.id)).error!, /已换成文字/);

    const own = `<p>x</p><img src="data:image/png;base64,${Buffer.alloc(2.6 * 1024 * 1024, 9).toString('base64')}">`;
    for (const body of [{ mode: 'forward' }, { mode: 'reply', bodyHtml: own }]) {
      const d = await send(body);
      assert.equal(d.status, 'failed');
      assert.match(d.error!, /超过 4MB/);
    }
    assert.equal(sent.length, 1);
  });
});

test('转发带截图的邮件：发出的邮件里 cid 引用和内嵌图片对得上', async () => {
  const { ingestMessage } = await import('../src/services/ingest.js');
  const png = Buffer.from('fake-png-screenshot');
  const source = Buffer.from(
    [
      'From: a@example.com', 'Subject: shot', 'Message-ID: <shot@example.com>', 'MIME-Version: 1.0',
      'Content-Type: multipart/related; boundary="b"', '',
      '--b', 'Content-Type: text/html', '', '<p>look</p><img src="cid:Image001%40X">',
      '--b', 'Content-Type: image/png; name="shot.png"', 'Content-ID: <image001@x>', 'Content-Disposition: inline; filename="shot.png"',
      'Content-Transfer-Encoding: base64', '', png.toString('base64'), '--b--', '',
    ].join('\r\n'),
  );
  const msg = await ingestMessage({ accountId: env.accounts.work.id, folderId: env.messages.work.folderId, uid: 7900, source, flags: [] });
  const res = await call('POST', '/api/v1/drafts', { mode: 'forward', sourceMessageId: msg.id, to: ['friend@example.com'] });
  assert.equal(res.status, 201, await res.clone().text());
  const { id } = (await res.json()) as { id: number };
  assert.equal((await process(id)).status, 'sent');
  const { simpleParser } = await import('mailparser');
  const mail = await simpleParser(received[0]!, { keepCidLinks: true });
  const cid = /<img[^>]+src="cid:([^"]+)"/.exec(mail.html as string)![1];
  assert.equal(mail.attachments.length, 1);
  assert.equal(mail.attachments[0]!.cid, cid);
  assert.equal(mail.attachments[0]!.contentDisposition, 'inline');
  assert.deepEqual(mail.attachments[0]!.content, png);

  // 取消附上引用：图片也不带
  const again = (await (await call('POST', '/api/v1/drafts', { mode: 'forward', sourceMessageId: msg.id, to: ['friend@example.com'], includeQuote: false, body: 'x' })).json()) as { id: number };
  await process(again.id);
  assert.equal((await simpleParser(received[1]!)).attachments.length, 0);
});
