/**
 * 草稿附件：按 path 删除不会删错；转发先取回完整原文；回复、转发带上引用里的内嵌图片。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { cidKey, cidRefs, dropCidImages, replaceCids } from '../src/lib/quote-images.js';
import { callTool, setup, type Env } from './helpers.js';

let env: Env;
let config: typeof import('../src/config.js').config;
before(async () => {
  env = await setup();
  ({ config } = await import('../src/config.js'));
});
after(() => env?.close());

type Att = { path: string; filename: string; cid?: string };
type D = { id: number; attachments: Att[]; quoteHtml: string | null };
const api = (method: string, url: string, body?: unknown) =>
  fetch(`${env.base}/api/v1${url}`, {
    method,
    headers: { authorization: `Bearer ${env.apiKey.value}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const stored = async (id: number) => (await env.db.query.drafts.findFirst({ where: eq(env.schema.drafts.id, id) }))!;
const names = async (id: number) => (await stored(id)).attachments.map((a) => a.filename);

async function draftWith(...files: string[]) {
  const d = (await (await api('POST', '/drafts', { accountId: env.accounts.work.id, to: ['friend@example.com'], body: 'x' })).json()) as D;
  for (const f of files) {
    const form = new FormData();
    form.append('file', new File([f], f));
    const res = await fetch(`${env.base}/api/v1/drafts/${d.id}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${env.apiKey.value}` }, body: form });
    assert.equal(res.status, 200);
  }
  return stored(d.id);
}
const removeByPath = (id: number, index: number, p: string) => api('DELETE', `/drafts/${id}/attachments/${index}?path=${encodeURIComponent(p)}`);

describe('删除附件', () => {
  test('按 path 连着删 A、B（下标是删除前的）：只剩 C，文件也还在', async () => {
    const d = await draftWith('A', 'B', 'C');
    const [a, b, c] = d.attachments;
    assert.equal((await removeByPath(d.id, 0, a!.path)).status, 200);
    assert.equal((await removeByPath(d.id, 1, b!.path)).status, 200);
    assert.deepEqual(await names(d.id), ['C']);
    assert.equal(existsSync(path.join(config.uploadDir, c!.path)), true);
    assert.equal(existsSync(path.join(config.uploadDir, b!.path)), false);
  });

  test('同时删几个：都成功，互不覆盖；重复删同一个返回 404，不会多删', async () => {
    const d = await draftWith('A', 'B', 'C', 'D');
    const [a, b, c] = d.attachments;
    const res = await Promise.all([a!, b!, c!, a!].map((x) => removeByPath(d.id, 0, x.path)));
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 200, 200, 404]);
    assert.deepEqual(await names(d.id), ['D']);
  });

  test('按下标删除照旧可用', async () => {
    const d = await draftWith('A', 'B');
    assert.equal((await api('DELETE', `/drafts/${d.id}/attachments/1`)).status, 200);
    assert.deepEqual(await names(d.id), ['A']);
    assert.equal((await api('DELETE', `/drafts/${d.id}/attachments/5`)).status, 404);
  });
});

const png = (s: string) => Buffer.from(`png-${s}`);
type Part = { type: string; name?: string; cid?: string; disposition?: string; content: Buffer };
let uid = 8000;
async function mail(html: string, parts: Part[], extra: { truncated?: boolean } = {}) {
  const { ingestMessage } = await import('../src/services/ingest.js');
  const n = ++uid;
  const source = Buffer.from(
    [
      'From: a@example.com', `Subject: mail ${n}`, `Message-ID: <mail-${n}@example.com>`, 'MIME-Version: 1.0', 'Content-Type: multipart/related; boundary="b"', '',
      '--b', 'Content-Type: text/html; charset=utf-8', '', html,
      ...parts.flatMap((p) => [
        '--b', `Content-Type: ${p.type}${p.name ? `; name="${p.name}"` : ''}`, ...(p.cid ? [`Content-ID: <${p.cid}>`] : []),
        `Content-Disposition: ${p.disposition ?? 'inline'}${p.name ? `; filename="${p.name}"` : ''}`, 'Content-Transfer-Encoding: base64', '', p.content.toString('base64'),
      ]),
      '--b--', '',
    ].join('\r\n'),
  );
  return ingestMessage({ accountId: env.accounts.work.id, folderId: env.messages.work.folderId, uid: n, source, flags: [], ...extra });
}
const create = async (mode: string, id: number) => {
  const res = await api('POST', '/drafts', { mode, sourceMessageId: id, to: ['friend@example.com'], body: 'x' });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()) as D;
};

describe('引用原文里的内嵌图片', () => {
  test('回复和转发都带上被引用的图片；大小写、URL 编码不同也对得上；重复的只带一份', async () => {
    const m = await mail('<img src="cid:Logo@X"><img src="cid:logo%40x"><div style="background:url(&quot;cid:bg@x&quot;)"></div>', [
      { type: 'image/png', name: 'logo.png', cid: 'logo@x', content: png('logo') },
      { type: 'image/png', name: 'logo.png', cid: 'logo@x', content: png('logo') },
      { type: 'application/octet-stream', name: 'bg.jpg', cid: 'bg@x', content: png('bg') },
      { type: 'application/pdf', name: 'quote.pdf', disposition: 'attachment', content: Buffer.from('pdf') },
    ]);
    for (const [mode, regular] of [['reply', []], ['forward', ['quote.pdf']]] as const) {
      const d = await create(mode, m.id);
      const inline = d.attachments.filter((a) => a.cid);
      assert.deepEqual(inline.map((a) => a.filename), ['logo.png', 'bg.jpg'], mode);
      assert.deepEqual(d.attachments.filter((a) => !a.cid).map((a) => a.filename), regular, `${mode}：内嵌图片不再当普通附件重复带一份`);
      assert.deepEqual([...cidRefs(d.quoteHtml!)].sort(), inline.map((a) => a.cid!).sort(), '引用里的 cid 都有对应的图片');
      assert.deepEqual(await readFile(path.join(config.uploadDir, inline[0]!.path)), png('logo'));
    }
  });

  test('转发：没被引用的内嵌文件当普通附件带上，不会悄悄丢掉', async () => {
    const m = await mail('<p>见附件</p>', [{ type: 'application/pdf', name: 'scan.pdf', cid: 'scan@x', content: Buffer.from('scan') }]);
    assert.deepEqual((await create('forward', m.id)).attachments.map((a) => [a.filename, a.cid]), [['scan.pdf', undefined]]);
    assert.deepEqual((await create('reply', m.id)).attachments, []);
  });

  test('草稿列表的附件数和 MCP 返回的附件不含内嵌图片，也不能单独删掉', async () => {
    const m = await mail('<img src="cid:a@x">', [
      { type: 'image/png', name: 'a.png', cid: 'a@x', content: png('a') },
      { type: 'application/pdf', name: 'b.pdf', disposition: 'attachment', content: Buffer.from('b') },
    ]);
    const d = await create('forward', m.id);
    const list = (await (await api('GET', '/drafts')).json()) as { id: number; attachmentCount: number }[];
    assert.equal(list.find((x) => x.id === d.id)!.attachmentCount, 1);
    const got = JSON.parse((await callTool(env, env.apiKey.value, 'get_draft', { id: d.id })).json.result!.content![0]!.text) as { attachments: { index: number; filename: string }[] };
    assert.deepEqual(got.attachments.map((a) => [a.index, a.filename]), [[1, 'b.pdf']]);
    assert.equal((await api('DELETE', `/drafts/${d.id}/attachments/0`)).status, 404);
    assert.equal((await api('DELETE', `/drafts/${d.id}/attachments/1`)).status, 200);
    assert.deepEqual(await names(d.id), ['a.png']);
  });

  test('cid 比较和替换', () => {
    assert.equal(cidKey('<Image001.PNG@01D%2B1>'), 'image001.png@01d+1');
    assert.equal(cidKey('a&#64;x&amp;y'), 'a@x&y');
    assert.equal(cidKey('100%@x'), '100%@x');
    assert.equal(replaceCids('<img src="cid:A@x"><img src="cid:b@x">', new Map([['a@x', 'new@y']])), '<img src="cid:new@y"><img src="cid:b@x">');
  });

  test('文件名当 cid（有空格、括号、逗号、引号）：回复里的图片对得上', async () => {
    const m = await mail(`<img src="cid:photo (1).png"><img src='cid:a, b.png'><img src="cid:it&#39;s.png">`, [
      { type: 'image/png', name: '1.png', cid: 'photo (1).png', content: png('1') },
      { type: 'image/png', name: '2.png', cid: 'a, b.png', content: png('2') },
      { type: 'image/png', name: '3.png', cid: "it's.png", content: png('3') },
    ]);
    const d = await create('reply', m.id);
    assert.deepEqual(d.attachments.map((a) => a.filename), ['1.png', '2.png', '3.png']);
    assert.deepEqual([...cidRefs(d.quoteHtml!)], d.attachments.map((a) => a.cid));
  });

  test('只有带引号的 src 才放宽：url()、srcset、不带引号的属性仍在分隔符处结束', () => {
    const refs = (html: string) => [...cidRefs(html)];
    assert.deepEqual(refs('<div style="background:url(cid:a@x) no-repeat, url(\'cid:b@x\')">'), ['a@x', 'b@x']);
    assert.deepEqual(refs('<img srcset="cid:a@x 1x, cid:b@x 2x">'), ['a@x', 'b@x']);
    assert.deepEqual(refs('<img src=cid:a@x alt=b><img src = " cid:C (1)@x ">'), ['a@x', 'c (1)@x']);
    assert.equal(replaceCids('<img src="cid:c (1)" alt="x">', new Map([['c (1)', 'n@y']])), '<img src="cid:n@y" alt="x">');
  });

  test('去掉引用里的图片：只换指定的，标签里的 > 和没结束的标签都不出错', () => {
    const labels = new Map([['a@x', '[A]']]);
    assert.equal(dropCidImages('<p>1</p><IMG alt="x > y" src="cid:A@x"/>2<img src="cid:b@x"><img src="https://e.example/i.png">', labels), '<p>1</p>[A]2<img src="cid:b@x"><img src="https://e.example/i.png">');
    assert.equal(dropCidImages('<td style="background:url(cid:a@x)">', labels), '<td style="background:url()">');
    assert.equal(dropCidImages('<img alt="没结束 src=cid:a@x', labels), '<img alt="没结束 src=');
  });

  test('很大的正文也是线性时间', () => {
    const n = 200_000;
    for (const s of ['<img ', '<img a="', 'src="cid:', "src='cid:", 'src=', 'cid:(', 'cid:&'].map((x) => x.repeat(n)).concat(`src=${' '.repeat(n * 5)}`)) {
      const started = performance.now();
      dropCidImages(s, new Map([['a@x', '[A]']]));
      assert.ok(performance.now() - started < 1000, s.slice(0, 12));
    }
  });
});

describe('原邮件超过大小上限，本地只有开头一段', () => {
  const uploads = async () => (await readdir(config.uploadDir).catch(() => [])).sort();
  const parts = [{ type: 'application/pdf', name: 'big.pdf', disposition: 'attachment', content: Buffer.from('partial') }];

  test('取不到完整内容时转发报错，不留草稿和文件', async () => {
    // 测试邮箱的 IMAP 端口连不上
    const m = await mail('<p>x</p>', parts, { truncated: true });
    const { encryptSecret } = await import('../src/lib/crypto.js');
    await env.db.update(env.schema.accounts).set({ secretEnc: encryptSecret('x') });
    const [count, files] = [await env.db.$count(env.schema.drafts), await uploads()];
    const res = await api('POST', '/drafts', { mode: 'forward', sourceMessageId: m.id, to: ['friend@example.com'] });
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as { error: string }).error, /取不到完整的原邮件/);
    assert.equal(await env.db.$count(env.schema.drafts), count);
    assert.deepEqual(await uploads(), files);
    // 回复不带附件，照常起草
    assert.deepEqual((await create('reply', m.id)).attachments, []);
  });

  test('能取回时转发带上完整的附件', async (t) => {
    const { accounts, messages } = env.schema;
    const m = await mail('<p>x</p>', parts, { truncated: true });
    const { readRaw } = await import('../src/services/ingest.js');
    const { rawPath } = (await env.db.query.messages.findFirst({ where: eq(messages.id, m.id) }))!;
    const full = Buffer.from((await readRaw(rawPath!)).toString().replace(Buffer.from('partial').toString('base64'), Buffer.from('complete file').toString('base64')));
    const { encryptSecret } = await import('../src/lib/crypto.js');
    const token = encryptSecret(JSON.stringify({ refreshToken: 'test-refresh', accessToken: 'test-access', expiresAt: Date.now() + 3600_000 }));
    await env.db.update(accounts).set({ protocol: 'graph', authType: 'oauth2', provider: 'outlook', secretEnc: token }).where(eq(accounts.id, env.accounts.work.id));
    await env.db.update(messages).set({ remoteId: 'big-1' }).where(eq(messages.id, m.id));
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(input).startsWith('https://graph.microsoft.com/') ? new Response(full) : original(input, init),
    );
    try {
      const d = await create('forward', m.id);
      assert.equal(await readFile(path.join(config.uploadDir, d.attachments[0]!.path), 'utf8'), 'complete file');
    } finally {
      await env.db.update(accounts).set({ protocol: 'imap', authType: 'password' }).where(eq(accounts.id, env.accounts.work.id));
    }
  });
});
