/**
 * 首屏相关的 HTTP 行为：静态文件的缓存头 / 预压缩 / 404，接口 JSON 压缩，事件流和 /mcp 不被压缩或缓冲，图标失败短缓存。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

const dist = mkdtempSync(path.join(os.tmpdir(), 'damail-dist-'));
const JS = `console.log(${JSON.stringify('x'.repeat(5000))});`;
const HTML = `<!doctype html><title>DaMail</title>${'<p>hello</p>'.repeat(200)}`;
const file = (name: string, body: string) => {
  writeFileSync(path.join(dist, name), body);
  writeFileSync(path.join(dist, `${name}.br`), brotliCompressSync(body));
  writeFileSync(path.join(dist, `${name}.gz`), gzipSync(body));
};
mkdirSync(path.join(dist, 'assets'));
file('index.html', HTML);
file('assets/app-abc123.js', JS);
writeFileSync(path.join(dist, 'manifest.webmanifest'), '{"name":"DaMail"}');

let env: Env;
let cookie = '';

/** fetch 会自动解压并藏起 Content-Encoding 的细节，这里用 node:http 看原始响应 */
function raw(url: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    http
      .request(env.base + url, { method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on('error', reject)
      .end();
  });
}

before(async () => {
  env = await setup({ WEB_DIST: dist });
  const web = new Browser(env.base);
  const res = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
});

after(() => env.close());

describe('静态文件', () => {
  test('带哈希的分包：永久缓存，按 Accept-Encoding 返回预压缩文件', async () => {
    const br = await raw('/assets/app-abc123.js', { 'accept-encoding': 'gzip, br' });
    assert.equal(br.status, 200);
    assert.equal(br.headers['content-encoding'], 'br');
    assert.equal(br.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.match(br.headers.vary ?? '', /Accept-Encoding/i);
    assert.equal(brotliDecompressSync(br.body).toString(), JS);
    const gz = await raw('/assets/app-abc123.js', { 'accept-encoding': 'gzip' });
    assert.equal(gunzipSync(gz.body).toString(), JS);
    const plain = await raw('/assets/app-abc123.js');
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.body.toString(), JS);
  });

  test('index.html（首页和前端路由回退）、manifest：no-cache + ETag / 304', async () => {
    for (const url of ['/', '/index.html', '/mail', '/settings/accounts', '/manifest.webmanifest']) {
      const first = await raw(url, { 'accept-encoding': 'br' });
      assert.equal(first.status, 200, url);
      assert.equal(first.headers['cache-control'], 'no-cache', url);
      assert.ok(first.headers.etag, url);
      const again = await raw(url, { 'accept-encoding': 'br', 'if-none-match': first.headers.etag! });
      assert.equal(again.status, 304, url);
      assert.equal(again.body.length, 0);
      assert.equal(again.headers['cache-control'], 'no-cache');
    }
    assert.equal(brotliDecompressSync((await raw('/mail', { 'accept-encoding': 'br' })).body).toString(), HTML);
    assert.match((await raw('/manifest.webmanifest')).headers['content-type']!, /manifest\+json/);
    assert.equal((await raw('/', {}, 'HEAD')).status, 200);
  });

  test('不存在的分包返回 404，不回退到 index.html，也不缓存', async () => {
    const res = await raw('/assets/gone-000.js', { 'accept-encoding': 'br' });
    assert.equal(res.status, 404);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.doesNotMatch(res.body.toString(), /doctype/);
  });
});

describe('接口压缩', () => {
  test('JSON 按 gzip 压缩', async () => {
    const res = await raw('/api/admin/providers', { cookie, 'accept-encoding': 'gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.ok(JSON.parse(gunzipSync(res.body).toString()));
  });

  test('事件流不压缩、不缓冲', async () => {
    const first = await new Promise<{ headers: http.IncomingHttpHeaders; chunk: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('事件流被缓冲')), 5000);
      const req = http.get(`${env.base}/api/v1/events`, { headers: { cookie, 'accept-encoding': 'gzip, br' } }, (res) => {
        res.once('data', (c) => {
          clearTimeout(timer);
          resolve({ headers: res.headers, chunk: String(c) });
          req.destroy();
        });
      });
      req.on('error', reject);
    });
    assert.match(first.headers['content-type']!, /text\/event-stream/);
    assert.equal(first.headers['content-encoding'], undefined);
    assert.ok(first.chunk.length > 0);
  });

  test('/mcp 不压缩', async () => {
    const res = await raw('/mcp', { 'accept-encoding': 'gzip, br' }, 'POST');
    assert.equal(res.headers['content-encoding'], undefined);
  });
});

test('图标服务出错后短时间内不再请求', async (t) => {
  const real = globalThis.fetch;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', (input: Parameters<typeof real>[0], init?: RequestInit) => {
    if (String(input).startsWith('https://twenty-icons.com')) {
      calls++;
      return Promise.reject(new Error('offline'));
    }
    return real(input, init);
  });
  const { senderIcon } = await import('../src/services/sender-icons.js');
  await assert.rejects(senderIcon('brand.example'));
  await assert.rejects(senderIcon('brand.example'));
  assert.equal(calls, 1);
  const res = await raw('/api/admin/icons/brand.example', { cookie });
  assert.equal(res.status, 502);
  assert.equal(res.headers['cache-control'], 'private, max-age=300');
});
