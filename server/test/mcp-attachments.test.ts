import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { desc, eq } from 'drizzle-orm';
import { callTool, mcp, obtainTokens, setup, type Env } from './helpers.js';

let env: Env;
let config: typeof import('../src/config.js').config;
before(async () => {
  env = await setup();
  ({ config } = await import('../src/config.js'));
});
after(() => env?.close());

type DraftResult = { id: number; attachments: { index: number; filename: string; contentType: string; size: number }[] };
type Reply = Awaited<ReturnType<typeof callTool>>;

const text = (r: Reply) => r.json.result?.content?.[0]?.text ?? r.text;
const call = (name: string, args: Record<string, unknown>, token = env.apiKey.value) => callTool(env, token, name, args);
const ok = (r: Reply) => {
  assert.equal(r.status, 200, r.text);
  assert.notEqual(r.json.result?.isError, true, text(r));
  return JSON.parse(text(r)) as DraftResult;
};
const fails = (r: Reply, re: RegExp) => {
  assert.equal(r.json.result?.isError, true, r.text);
  assert.match(text(r), re);
};
const newDraft = async (token?: string) =>
  ok(await call('create_draft', { body: 'hi', to: ['friend@example.com'], account_id: env.accounts.work.id }, token)).id;
const stored = async (id: number) => (await env.db.query.drafts.findFirst({ where: eq(env.schema.drafts.id, id) }))!;
const contentOf = async (id: number, index: number) => readFile(path.join(config.uploadDir, (await stored(id)).attachments[index]!.path));

async function mailWithAttachment(messageId: number, content: Buffer) {
  const raw = [
    'From: sender@example.com', 'To: work@local.test', 'Subject: files', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b"', '',
    '--b', 'Content-Type: text/plain', '', 'see attached',
    '--b', 'Content-Type: application/pdf; name="quote.pdf"', 'Content-Disposition: attachment; filename="quote.pdf"', 'Content-Transfer-Encoding: base64', '',
    content.toString('base64'), '--b--', '',
  ].join('\r\n');
  const rawPath = `mcp-test/${messageId}.eml`;
  await mkdir(path.join(config.rawDir, 'mcp-test'), { recursive: true });
  await writeFile(path.join(config.rawDir, rawPath), raw);
  await env.db
    .update(env.schema.messages)
    .set({ rawPath, messageId: null, hasAttachments: true, attachments: [{ filename: 'quote.pdf', contentType: 'application/pdf', size: content.length, inline: false }] as never })
    .where(eq(env.schema.messages.id, messageId));
}

test('Base64 和文本附件按原内容保存，类型按扩展名识别，可以逐个移除', async () => {
  const id = await newDraft();
  const bytes = Buffer.from([0, 255, 1, 254, 10, 13]);
  ok(await call('add_attachment', { id, filename: '报价.pdf', content_base64: bytes.toString('base64') }));
  const d = ok(await call('add_attachment', { id, filename: 'data.csv', text: '名称,数量\n甲,1' }));
  assert.deepEqual(d.attachments, [
    { index: 0, filename: '报价.pdf', contentType: 'application/pdf', size: 6 },
    { index: 1, filename: 'data.csv', contentType: 'text/csv', size: Buffer.byteLength('名称,数量\n甲,1') },
  ]);
  assert.deepEqual(await contentOf(id, 0), bytes);
  assert.equal((await contentOf(id, 1)).toString('utf8'), '名称,数量\n甲,1');

  const left = ok(await call('remove_attachment', { id, index: 0 }));
  assert.deepEqual(left.attachments.map((a) => [a.index, a.filename]), [[0, 'data.csv']]);
  fails(await call('remove_attachment', { id, index: 5 }), /附件不存在/);
});

test('复制已有邮件里的附件，不能读取授权范围外的邮箱', async () => {
  const content = Buffer.from('%PDF-1.4 quote');
  await mailWithAttachment(env.messages.work.id, content);
  await mailWithAttachment(env.messages.home.id, content);
  const id = await newDraft();
  const d = ok(await call('add_attachment', { id, message_id: env.messages.work.id, attachment_index: 0 }));
  assert.deepEqual(d.attachments, [{ index: 0, filename: 'quote.pdf', contentType: 'application/pdf', size: content.length }]);
  assert.deepEqual(await contentOf(id, 0), content);
  assert.equal(ok(await call('add_attachment', { id, message_id: env.messages.work.id, attachment_index: 0, filename: 'renamed.pdf' })).attachments[1]!.filename, 'renamed.pdf');
  fails(await call('add_attachment', { id, message_id: env.messages.work.id, attachment_index: 9 }), /不存在/);

  const { apiKeys } = env.schema;
  await env.db.update(apiKeys).set({ accountIds: [env.accounts.work.id] }).where(eq(apiKeys.id, env.apiKey.row.id));
  try {
    fails(await call('add_attachment', { id, message_id: env.messages.home.id, attachment_index: 0 }), /无权访问/);
  } finally {
    await env.db.update(apiKeys).set({ accountIds: null }).where(eq(apiKeys.id, env.apiKey.row.id));
  }
  assert.equal((await stored(id)).attachments.length, 2);
});

test('来源缺失、重复或内容无效时不保存附件', async () => {
  const id = await newDraft();
  for (const [args, re] of [
    [{ filename: 'a.txt' }, /必须且只能传一种/],
    [{ filename: 'a.txt', text: 'x', content_base64: 'eA==' }, /必须且只能传一种/],
    [{ message_id: env.messages.work.id }, /一起传/],
    [{ text: 'x' }, /filename/],
    [{ filename: 'a.txt', text: '' }, /为空/],
    [{ filename: 'a.bin', content_base64: 'not base64!' }, /Base64/],
    [{ filename: 'a.bin', content_base64: 'YWJj=' }, /Base64/],
    [{ filename: 'a.bin', content_base64: 'data:text/plain;base64,YWJj' }, /Base64/],
    [{ filename: 'a\r\nX: y', text: 'x' }, /filename/],
    [{ filename: 'a.txt', text: 'x', content_type: 'text/plain\r\nX: y' }, /content_type/],
  ] as [Record<string, unknown>, RegExp][]) {
    fails(await call('add_attachment', { id, ...args }), re);
  }
  assert.deepEqual((await stored(id)).attachments, []);
});

test('接近请求上限的附件可以添加，草稿附件总大小仍受限制', async () => {
  const id = await newDraft();
  const content_base64 = Buffer.alloc(11 * 1024 * 1024, 7).toString('base64');
  ok(await call('add_attachment', { id, filename: '1.bin', content_base64 }));
  ok(await call('add_attachment', { id, filename: '2.bin', content_base64 }));
  fails(await call('add_attachment', { id, filename: '3.bin', content_base64 }), /总大小不能超过 25 MB/);
  assert.equal((await stored(id)).attachments.length, 2);
});

test('只能修改自己创建的草稿；待审批时修改附件会让已打开的审批页失效', async () => {
  fails(await call('add_attachment', { id: env.drafts.web.id, filename: 'a.txt', text: 'x' }), /./);
  assert.deepEqual((await stored(env.drafts.web.id)).attachments, []);
  const id = await newDraft();
  ok(await call('request_send', { id }));
  const { revision } = await stored(id);
  ok(await call('add_attachment', { id, filename: 'a.txt', text: 'x' }));
  assert.ok((await stored(id)).revision > revision);
});

test('OAuth 需要草稿权限，审计日志不记录附件内容', async () => {
  const reader = await obtainTokens(env, { scope: 'mail:read' });
  assert.equal((await call('add_attachment', { id: 1, filename: 'a.txt', text: 'x' }, reader.access_token!)).status, 403);
  const writer = await obtainTokens(env, { scope: 'mail:read mail:draft' });
  const id = await newDraft(writer.access_token!);
  const secret = Buffer.from('confidential').toString('base64');
  ok(await call('add_attachment', { id, filename: 'a.bin', content_base64: secret }, writer.access_token!));
  const tools = (await mcp(env, writer.access_token!, 'tools/list')).json.result!.tools!;
  for (const name of ['add_attachment', 'remove_attachment']) {
    assert.deepEqual(tools.find((t) => t.name === name)?._meta?.securitySchemes, [{ type: 'oauth2', scopes: ['mail:draft'] }]);
  }

  const { auditLogs } = env.schema;
  let log: typeof auditLogs.$inferSelect | undefined;
  for (let i = 0; i < 50 && !log; i++) {
    log = (await env.db.select().from(auditLogs).where(eq(auditLogs.target, 'add_attachment')).orderBy(desc(auditLogs.id)).limit(1))[0];
    if (log && !JSON.stringify(log.detail).includes('a.bin')) log = undefined;
    if (!log) await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(log);
  assert.ok(!JSON.stringify(log.detail).includes(secret));
});
