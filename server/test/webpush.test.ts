/**
 * Web Push 渠道（UnifiedPush 客户端使用）：订阅配置校验与遮盖、VAPID 密钥只生成一次、
 * 消息按 RFC 8291 加密并带 RFC 8292 签名、404/410 删除渠道、5xx 可重试。
 * 推送服务用本机的假服务代替，不访问外网；订阅方在测试里用 node:crypto 自己解密。
 */
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let notify: typeof import('../src/services/notify.js');
let webpush: typeof import('../src/services/webpush.js');
let jobs: typeof import('../src/services/jobs.js');
let cryptoLib: typeof import('../src/lib/crypto.js');
let appConfig: typeof import('../src/config.js').config;

// ---- 假推送服务：记录收到的请求，状态码由测试设定 ----
type Captured = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };
const push = { status: 201, requests: [] as Captured[], origin: '', server: undefined as unknown as http.Server };

function startPushService() {
  push.server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      push.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.statusCode = push.status;
      res.end(push.status < 300 ? '' : 'rejected');
    });
  });
  return new Promise<void>((resolve) =>
    push.server.listen(0, '127.0.0.1', () => {
      push.origin = `http://127.0.0.1:${(push.server.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

// ---- 订阅方：生成密钥对，按 RFC 8291 解密 aes128gcm ----
type Subscriber = ReturnType<typeof newSubscriber>;

function newSubscriber() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, p256dh: ecdh.getPublicKey().toString('base64url'), authText: auth.toString('base64url') };
}

function decrypt(body: Buffer, ecdh: ReturnType<typeof createECDH>, auth: Buffer) {
  // RFC 8188 头：salt(16) | record size(4) | key id 长度(1) | key id（发送方的临时公钥）
  const salt = body.subarray(0, 16);
  const idLen = body[20]!;
  const senderPublic = body.subarray(21, 21 + idLen);
  const record = body.subarray(21 + idLen);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), senderPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(senderPublic), auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  // 明文后面是分隔字节 0x02（最后一条记录）和可选的 0 填充
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0) end--;
  assert.equal(padded[end - 1], 2, '最后一条记录的分隔字节应为 0x02');
  return padded.subarray(0, end - 1).toString('utf8');
}

/** 解密整条请求体并解析成通知 JSON */
function open(req: Captured, sub: Subscriber) {
  return JSON.parse(decrypt(req.body, sub.ecdh, sub.auth)) as Record<string, unknown>;
}

// ---- 辅助 ----
function admin(path: string, method: string, body?: unknown, b = web) {
  return b.request(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-damail': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

let seq = 0;
async function createChannel(sub: Subscriber, over: { events?: string[]; endpoint?: string } = {}) {
  const n = ++seq;
  const res = await admin('/api/admin/channels', 'POST', {
    name: `手机 ${n}`,
    type: 'webpush',
    config: { endpoint: over.endpoint ?? `${push.origin}/up/device-${n}?up=1`, p256dh: sub.p256dh, auth: sub.authText },
    events: over.events ?? ['message.received'],
    enabled: true,
  });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()) as { id: number; config: Record<string, string> };
}

const channelRow = async (id: number) => env.db.query.channels.findFirst({ where: (c, { eq }) => eq(c.id, id) });

/** 发一条通知到渠道：返回假推送服务收到的请求 */
async function deliver(id: number, notice: Partial<import('../src/services/notify.js').Notice> = {}, status = 201) {
  push.status = status;
  push.requests = [];
  const row = (await channelRow(id))!;
  await notify.sendToChannel(row, { event: 'message.received', title: '新邮件', body: '内容', ...notice });
  assert.equal(push.requests.length, 1);
  return push.requests[0]!;
}

const vapidKey = async () => ((await (await web.request('/api/admin/channels/webpush/vapid')).json()) as { publicKey: string }).publicKey;

before(async () => {
  env = await setup({ ALLOW_PRIVATE_WEBHOOKS: 'true' });
  notify = await import('../src/services/notify.js');
  webpush = await import('../src/services/webpush.js');
  jobs = await import('../src/services/jobs.js');
  cryptoLib = await import('../src/lib/crypto.js');
  appConfig = (await import('../src/config.js')).config;
  await startPushService();
  web = new Browser(env.base);
  const res = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(res.status, 200);
});

after(async () => {
  jobs?.stopJobs();
  await new Promise((r) => push.server?.close(r));
  await env?.close();
});

describe('VAPID 密钥', () => {
  test('并发的第一次调用只会留下一对密钥，之后保持不变', async () => {
    await env.db.delete(env.schema.settings).where((await import('drizzle-orm')).eq(env.schema.settings.key, 'webpush.vapid'));
    const keys = await Promise.all(Array.from({ length: 6 }, vapidKey));
    assert.equal(new Set(keys).size, 1);
    const rows = await env.db.select().from(env.schema.settings);
    assert.equal(rows.filter((r) => r.key === 'webpush.vapid').length, 1);
    assert.equal(await vapidKey(), keys[0]);
    // 再读一次存储，值没有被改写
    const again = await env.db.query.settings.findFirst({ where: (s, { eq }) => eq(s.key, 'webpush.vapid') });
    assert.deepEqual(again!.value, rows.find((r) => r.key === 'webpush.vapid')!.value);
  });

  test('公钥是未压缩的 P-256 点', async () => {
    const pub = Buffer.from(await vapidKey(), 'base64url');
    assert.equal(pub.length, 65);
    assert.equal(pub[0], 0x04);
  });

  test('私钥加密保存，且与公钥配对', async () => {
    const row = await env.db.query.settings.findFirst({ where: (s, { eq }) => eq(s.key, 'webpush.vapid') });
    const value = row!.value as { publicKey: string; privateKeyEnc: string };
    assert.deepEqual(Object.keys(value).sort(), ['privateKeyEnc', 'publicKey']);
    const priv = Buffer.from(cryptoLib.decryptSecret(value.privateKeyEnc), 'base64url');
    assert.equal(priv.length, 32);
    assert.ok(!JSON.stringify(value).includes(priv.toString('base64url')));
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(priv);
    assert.equal(ecdh.getPublicKey().toString('base64url'), value.publicKey);
  });

  test('只有网页登录态能读取', async () => {
    const url = `${env.base}/api/admin/channels/webpush/vapid`;
    assert.equal((await fetch(url)).status, 401);
    // API Key 不行：渠道配置只允许网页登录态管理
    assert.equal((await fetch(url, { headers: { authorization: `Bearer ${env.apiKey.value}` } })).status, 401);
    const res = await web.request('/api/admin/channels/webpush/vapid');
    assert.equal(res.status, 200);
    assert.match(((await res.json()) as { publicKey: string }).publicKey, /^[A-Za-z0-9_-]{87}$/);
  });
});

describe('渠道配置', () => {
  test('创建：base64url 去掉填充后保存，返回遮盖后的 endpoint 和 auth', async () => {
    const sub = newSubscriber();
    const endpoint = `${push.origin}/up/mask-test?up=1`;
    const res = await admin('/api/admin/channels', 'POST', {
      name: '我的手机',
      type: 'webpush',
      // 带填充的写法也接受
      config: { endpoint, p256dh: `${sub.p256dh}=`, auth: `${sub.authText}==` },
      events: ['message.received'],
      enabled: true,
    });
    assert.equal(res.status, 201);
    const ch = (await res.json()) as { id: number; type: string; config: Record<string, string> };
    assert.equal(ch.type, 'webpush');
    assert.notEqual(ch.config.endpoint, endpoint);
    assert.match(ch.config.endpoint!, /…/);
    assert.notEqual(ch.config.auth, sub.authText);
    assert.match(ch.config.auth!, /…/);
    // 公钥不是秘密，原样返回
    assert.equal(ch.config.p256dh, sub.p256dh);

    const stored = notify.readChannelConfig((await channelRow(ch.id))!);
    assert.deepEqual(stored, { endpoint, p256dh: sub.p256dh, auth: sub.authText });
  });

  test('列表的渠道类型包含 webpush', async () => {
    const data = (await (await web.request('/api/admin/channels')).json()) as { types: string[] };
    assert.ok(data.types.includes('webpush'));
  });

  test('拒绝不合法的订阅信息', async () => {
    const sub = newSubscriber();
    const good = { endpoint: `${push.origin}/up/x`, p256dh: sub.p256dh, auth: sub.authText };
    const key = (first: number, len: number) => Buffer.concat([Buffer.from([first]), randomBytes(len - 1)]).toString('base64url');
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['endpoint 不是网址', { ...good, endpoint: 'not a url' }, /URL|地址/],
      ['缺少 endpoint', { p256dh: good.p256dh, auth: good.auth }, /./],
      ['p256dh 是压缩公钥', { ...good, p256dh: key(0x02, 33) }, /p256dh/],
      ['p256dh 首字节不是 0x04', { ...good, p256dh: key(0x05, 65) }, /p256dh/],
      ['p256dh 长度不对', { ...good, p256dh: key(0x04, 64) }, /p256dh/],
      ['p256dh 含标准 base64 字符', { ...good, p256dh: `${good.p256dh.slice(0, 40)}+/${good.p256dh.slice(42)}` }, /p256dh/],
      ['p256dh 不是 base64', { ...good, p256dh: 'not base64 at all!' }, /p256dh/],
      ['缺少 p256dh', { endpoint: good.endpoint, auth: good.auth }, /./],
      ['auth 太短', { ...good, auth: randomBytes(15).toString('base64url') }, /auth/],
      ['auth 太长', { ...good, auth: randomBytes(17).toString('base64url') }, /auth/],
      ['auth 含标准 base64 字符', { ...good, auth: 'ab+/cdefghijklmnopqrst==' }, /auth/],
      ['缺少 auth', { endpoint: good.endpoint, p256dh: good.p256dh }, /./],
    ];
    for (const [label, config, message] of cases) {
      const res = await admin('/api/admin/channels', 'POST', { name: label, type: 'webpush', config, events: [], enabled: true });
      assert.equal(res.status, 400, label);
      const { error } = (await res.json()) as { error: string };
      assert.match(error, message, label);
    }
    const names = (await env.db.select().from(env.schema.channels)).map((c) => c.name);
    assert.ok(!cases.some(([label]) => names.includes(label)));
  });

  test('编辑：带回遮盖值时保持原配置，只改名称、事件和启用状态', async () => {
    const sub = newSubscriber();
    const ch = await createChannel(sub);
    const before = notify.readChannelConfig((await channelRow(ch.id))!);
    const res = await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { name: '改名', events: ['message.important', 'draft.sent'], enabled: false, config: ch.config });
    assert.equal(res.status, 200);
    const row = (await channelRow(ch.id))!;
    assert.equal(row.name, '改名');
    assert.deepEqual(row.events, ['message.important', 'draft.sent']);
    assert.equal(row.enabled, false);
    assert.deepEqual(notify.readChannelConfig(row), before);
    // 只改名称时不带配置也可以
    assert.equal((await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { name: '再改名' })).status, 200);
    assert.deepEqual(notify.readChannelConfig((await channelRow(ch.id))!), before);
  });

  test('编辑：客户端换了推送地址时更新整份配置；渠道不存在返回 404', async () => {
    const sub = newSubscriber();
    const ch = await createChannel(sub);
    const next = newSubscriber();
    const endpoint = `${push.origin}/up/moved?up=1`;
    const res = await admin(`/api/admin/channels/${ch.id}`, 'PATCH', { config: { endpoint, p256dh: next.p256dh, auth: next.authText } });
    assert.equal(res.status, 200);
    assert.deepEqual(notify.readChannelConfig((await channelRow(ch.id))!), { endpoint, p256dh: next.p256dh, auth: next.authText });
    assert.equal((await admin('/api/admin/channels/99999999', 'PATCH', { name: 'x' })).status, 404);
  });

  test('删除渠道；id 不存在时同样返回 ok', async () => {
    const ch = await createChannel(newSubscriber());
    const res = await admin(`/api/admin/channels/${ch.id}`, 'DELETE');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(await channelRow(ch.id), undefined);
    assert.deepEqual(await (await admin(`/api/admin/channels/${ch.id}`, 'DELETE')).json(), { ok: true });
  });

  test('审计日志里不记录 endpoint 和 auth', async () => {
    const sub = newSubscriber();
    const ch = await createChannel(sub, { endpoint: `${push.origin}/up/audit-secret-topic` });
    const { asc } = await import('drizzle-orm');
    let text = '';
    for (let i = 0; i < 50 && !text.includes(`channel:${ch.id}`); i++) {
      await new Promise((r) => setTimeout(r, 40));
      text = JSON.stringify(await env.db.select().from(env.schema.auditLogs).orderBy(asc(env.schema.auditLogs.id)));
    }
    assert.ok(text.includes(`channel:${ch.id}`), '没有等到审计记录');
    assert.ok(!text.includes('audit-secret-topic'));
    assert.ok(!text.includes(sub.authText));
  });
});

describe('消息加密和请求头', () => {
  test('订阅方能解密，内容和 webhook 渠道的格式一致', async () => {
    const sub = newSubscriber();
    const ch = await createChannel(sub);
    const req = await deliver(ch.id, {
      event: 'message.verification',
      title: '验证码 · 测试 🙂',
      body: '你的验证码是 123456',
      url: 'https://mail.example.com/inbox',
      copy: '123456',
      data: { messageId: 7, from: 'noreply@example.com' },
    });
    const msg = open(req, sub);
    assert.deepEqual(
      { ...msg, timestamp: undefined },
      {
        event: 'message.verification',
        title: '验证码 · 测试 🙂',
        body: '你的验证码是 123456',
        url: 'https://mail.example.com/inbox',
        copy: '123456',
        data: { messageId: 7, from: 'noreply@example.com' },
        timestamp: undefined,
      },
    );
    assert.ok(Math.abs(Date.parse(msg.timestamp as string) - Date.now()) < 60_000);
    // 每次加密用新的临时密钥和盐
    const again = await deliver(ch.id, { event: 'message.verification', title: '验证码 · 测试 🙂', body: '你的验证码是 123456' });
    assert.notDeepEqual(again.body.subarray(0, 16), req.body.subarray(0, 16));
    // 别的订阅方解不开
    assert.throws(() => decrypt(req.body, newSubscriber().ecdh, sub.auth));
  });

  test('解密函数与 RFC 8291 第 5 节的示例一致', () => {
    const b64 = (s: string) => Buffer.from(s, 'base64url');
    const ua = createECDH('prime256v1');
    ua.setPrivateKey(b64('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'));
    assert.equal(ua.getPublicKey().toString('base64url'), 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4');
    const body = b64(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
    assert.equal(decrypt(body, ua, b64('BTBZMqHH6r4Tts7J_aSIgg')), 'When I grow up, I want to be a watermelon');
  });

  test('请求头：aes128gcm、TTL、Urgency 和 VAPID 签名', async () => {
    const sub = newSubscriber();
    const ch = await createChannel(sub, { endpoint: `${push.origin}/up/headers?up=1` });
    const req = await deliver(ch.id);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/up/headers?up=1');
    assert.equal(req.headers['content-encoding'], 'aes128gcm');
    assert.equal(req.headers['content-type'], 'application/octet-stream');
    assert.equal(req.headers.ttl, '86400');
    assert.equal(req.headers.urgency, 'high');
    assert.equal(req.headers['content-length'], String(req.body.length));
    // RFC 8188 头里的 record size 是 4096，密文不超过一条记录
    assert.equal(req.body.readUInt32BE(16), 4096);
    assert.ok(req.body.length <= 4096);

    const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(String(req.headers.authorization));
    assert.ok(m, `Authorization 格式不对：${req.headers.authorization}`);
    const [, header, claims, signature, k] = m;
    assert.equal(k, await vapidKey());
    assert.deepEqual(JSON.parse(Buffer.from(header!, 'base64url').toString()), { typ: 'JWT', alg: 'ES256' });
    const payload = JSON.parse(Buffer.from(claims!, 'base64url').toString()) as { aud: string; sub: string; exp: number };
    assert.equal(payload.aud, push.origin);
    assert.match(payload.sub, /^(https:\/\/|mailto:)/);
    const left = payload.exp - Date.now() / 1000;
    assert.ok(left > 0 && left <= 24 * 3600, `exp 应在 24 小时内：${left}`);
    // 用 VAPID 公钥验证 ES256 签名
    const pub = Buffer.from(k!, 'base64url');
    const key = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') },
      format: 'jwk',
    });
    assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url')));
  });

  test('Urgency：message.*、rule.matched、test 为 high，其余为 normal', async () => {
    const ch = await createChannel(newSubscriber());
    for (const [event, urgency] of [
      ['message.received', 'high'],
      ['message.important', 'high'],
      ['message.verification', 'high'],
      ['rule.matched', 'high'],
      ['test', 'high'],
      ['draft.pending', 'normal'],
      ['followup.due', 'normal'],
      ['account.error', 'normal'],
      ['report.daily', 'normal'],
    ] as const)
      assert.equal((await deliver(ch.id, { event })).headers.urgency, urgency, event);
  });

  test('VAPID sub：PUBLIC_URL 是 https 时用它，否则用 mailto', () => {
    assert.equal(webpush.vapidSubject('https://mail.example.com'), 'https://mail.example.com');
    assert.match(webpush.vapidSubject('http://localhost:8787'), /^mailto:.+@.+/);
    assert.match(webpush.vapidSubject('http://mail.example.com'), /^mailto:/);
    // 测试环境的 PUBLIC_URL 是 http，实际发出的签名里是 mailto
    assert.match(webpush.vapidSubject(), /^mailto:/);
  });
});

describe('消息大小', () => {
  const bytes = (s: string) => Buffer.byteLength(s);
  // 落单的代理项编码成 UTF-8 时会变成 U+FFFD，来回一次就对不上
  const wellFormed = (s: string) => Buffer.from(s, 'utf8').toString('utf8') === s;

  test('小消息原样发送，包括 data', () => {
    const json = webpush.webPushPayload({ event: 'message.received', title: 't', body: 'b', data: { a: 1 } }, '2030-01-01T00:00:00.000Z');
    assert.deepEqual(JSON.parse(json), { event: 'message.received', title: 't', body: 'b', data: { a: 1 }, timestamp: '2030-01-01T00:00:00.000Z' });
  });

  test('超过 3800 字节时先去掉 data，body 保持完整', () => {
    const notice = { event: 'message.received', title: '标题', body: '正文', url: 'https://mail.example.com/x', data: { blob: 'x'.repeat(5000) } };
    const json = webpush.webPushPayload(notice);
    assert.ok(bytes(json) <= 3800);
    const msg = JSON.parse(json);
    assert.equal(msg.data, undefined);
    assert.equal(msg.body, '正文');
    assert.equal(msg.url, notice.url);
  });

  test('正文过长时缩短并加省略号，多字节字符不会被切开', () => {
    for (const unit of ['a', '邮', '🙂']) {
      const body = unit.repeat(6000);
      const json = webpush.webPushPayload({ event: 'message.received', title: '新邮件 🙂', body, copy: '123456', data: { x: 1 } });
      const msg = JSON.parse(json) as { title: string; body: string; copy: string; data?: unknown };
      assert.ok(bytes(json) <= 3800, `${unit}：${bytes(json)} 字节`);
      assert.ok(bytes(json) > 3800 - 8, `${unit}：缩得太多：${bytes(json)} 字节`);
      assert.ok(msg.body.endsWith('…') && msg.body.length > 100);
      assert.ok(wellFormed(msg.body));
      assert.ok(Array.from(msg.body.slice(0, -1)).every((c) => c === unit));
      assert.equal(msg.title, '新邮件 🙂');
      assert.equal(msg.copy, '123456');
      assert.equal(msg.data, undefined);
    }
  });

  test('标题过长时也会缩短；仍然是合法 JSON', () => {
    const json = webpush.webPushPayload({ event: 'message.received', title: '题'.repeat(5000), body: '正文' });
    const msg = JSON.parse(json) as { title: string; body: string };
    assert.ok(bytes(json) <= 3800);
    assert.equal(msg.body, '…');
    assert.ok(msg.title.endsWith('…') && wellFormed(msg.title));
  });

  test('线上收到的是缩短后的内容，订阅方照样能解密', async () => {
    const sub = newSubscriber();
    const ch = await createChannel(sub);
    const req = await deliver(ch.id, { body: '🙂'.repeat(4000), data: { blob: 'x'.repeat(9000) } });
    assert.ok(req.body.length <= 4096);
    const msg = open(req, sub) as { body: string; data?: unknown; event: string };
    assert.equal(msg.event, 'message.received');
    assert.equal(msg.data, undefined);
    assert.ok(msg.body.endsWith('…'));
  });
});

describe('推送服务的响应', () => {
  test('2xx 都算成功', async () => {
    const ch = await createChannel(newSubscriber());
    for (const status of [200, 201, 202]) await deliver(ch.id, {}, status);
    assert.ok(await channelRow(ch.id));
  });

  test('404 和 410：订阅已失效，删除渠道且不重试', async () => {
    for (const status of [404, 410]) {
      const keep = await createChannel(newSubscriber());
      const gone = await createChannel(newSubscriber());
      push.status = status;
      const err = await notify.sendToChannel((await channelRow(gone.id))!, { event: 'message.received', title: 't', body: 'b' }).then(
        () => assert.fail('应该抛出错误'),
        (e: Error) => e,
      );
      assert.ok(!(err instanceof jobs.RetryableError), `${status} 不应重试`);
      assert.match(err.message, new RegExp(String(status)));
      assert.equal(await channelRow(gone.id), undefined, `${status} 应该删除渠道`);
      assert.ok(await channelRow(keep.id), '其他渠道不受影响');
    }
  });

  test('5xx 和 429 可重试，渠道保留', async () => {
    const ch = await createChannel(newSubscriber());
    for (const status of [500, 502, 503, 429]) {
      push.status = status;
      await assert.rejects(
        notify.sendToChannel((await channelRow(ch.id))!, { event: 'message.received', title: 't', body: 'b' }),
        (e: Error) => e instanceof jobs.RetryableError && e.message.includes(String(status)),
        String(status),
      );
    }
    assert.ok(await channelRow(ch.id));
  });

  test('连接失败可重试，渠道保留', async () => {
    // 先占一个端口再关掉，保证没人监听
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    const ch = await createChannel(newSubscriber(), { endpoint: `http://127.0.0.1:${port}/up/offline` });
    await assert.rejects(notify.sendToChannel((await channelRow(ch.id))!, { event: 'message.received', title: 't', body: 'b' }), jobs.RetryableError);
    assert.ok(await channelRow(ch.id));
  });

  test('413、其他 4xx 和跳转：失败但不重试，渠道保留', async () => {
    const ch = await createChannel(newSubscriber());
    for (const status of [301, 307, 400, 401, 403, 413]) {
      push.status = status;
      await assert.rejects(
        notify.sendToChannel((await channelRow(ch.id))!, { event: 'message.received', title: 't', body: 'b' }),
        (e: Error) => !(e instanceof jobs.RetryableError) && e.message.includes(String(status)),
        String(status),
      );
    }
    assert.ok(await channelRow(ch.id));
  });

  test('和其他渠道一样拒绝内网地址，除非设置 ALLOW_PRIVATE_WEBHOOKS', async () => {
    const ch = await createChannel(newSubscriber());
    push.requests = [];
    appConfig.allowPrivateWebhooks = false;
    try {
      await assert.rejects(
        notify.sendToChannel((await channelRow(ch.id))!, { event: 'message.received', title: 't', body: 'b' }),
        (e: Error) => !(e instanceof jobs.RetryableError) && e.message.includes('ALLOW_PRIVATE_WEBHOOKS'),
      );
    } finally {
      appConfig.allowPrivateWebhooks = true;
    }
    assert.equal(push.requests.length, 0);
    assert.ok(await channelRow(ch.id));
  });
});

describe('发送测试', () => {
  test('编辑已有渠道时不带配置也能测试，沿用已保存的订阅', async () => {
    const sub = newSubscriber();
    const ch = await createChannel(sub);
    push.status = 201;
    push.requests = [];
    const res = await admin('/api/admin/channels/test', 'POST', { id: ch.id, name: '我的手机' });
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(push.requests.length, 1);
    const msg = open(push.requests[0]!, sub);
    assert.equal(msg.event, 'test');
    assert.equal(msg.copy, '123456');
    assert.equal(push.requests[0]!.headers.urgency, 'high');
  });

  test('带回遮盖后的配置也能测试', async () => {
    const sub = newSubscriber();
    const ch = await createChannel(sub);
    push.status = 201;
    push.requests = [];
    const res = await admin('/api/admin/channels/test', 'POST', { id: ch.id, type: 'webpush', name: '我的手机', config: ch.config });
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(open(push.requests[0]!, sub).event, 'test');
  });

  test('订阅已失效时测试失败并删除渠道', async () => {
    const ch = await createChannel(newSubscriber());
    push.status = 410;
    const res = await admin('/api/admin/channels/test', 'POST', { id: ch.id });
    const body = (await res.json()) as { ok: boolean; error?: string };
    assert.equal(body.ok, false);
    assert.match(body.error!, /410/);
    assert.equal(await channelRow(ch.id), undefined);
  });
});

describe('经任务队列投递', () => {
  async function jobRows() {
    const { sql } = await import('drizzle-orm');
    return env.db.select().from(env.schema.jobs).where(sql`${env.schema.jobs.type} = 'notify'`);
  }
  async function until<T>(fn: () => Promise<T | undefined | false>, label: string): Promise<T> {
    for (let i = 0; i < 100; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`等待超时：${label}`);
  }

  test('订阅事件的渠道收到推送；失效的订阅让任务失败且渠道被删除；5xx 让任务排队重试', async () => {
    await env.db.delete(env.schema.channels);
    await env.db.delete(env.schema.jobs);
    jobs.stopJobs();
    await jobs.startJobs();
    try {
      // 正常投递
      const sub = newSubscriber();
      const ok = await createChannel(sub);
      push.status = 201;
      push.requests = [];
      await notify.emitEvent('message.received', { title: '队列测试', body: '正文' });
      await until(async () => push.requests.length > 0, '推送到达');
      assert.equal(open(push.requests[0]!, sub).title, '队列测试');
      await until(async () => (await jobRows()).every((j) => j.status === 'done'), '任务完成');

      // 5xx：任务回到队列等待重试，渠道还在
      await env.db.delete(env.schema.jobs);
      push.status = 503;
      await notify.emitEvent('message.received', { title: '重试测试', body: '正文' });
      const retry = await until(async () => (await jobRows()).find((j) => j.status === 'queued' && j.attempts === 1), '503 后重新排队');
      assert.match(retry.error!, /503/);
      assert.ok(retry.runAt.getTime() > Date.now());
      assert.ok(await channelRow(ok.id));

      // 410：任务失败，渠道被删除
      await env.db.delete(env.schema.jobs);
      push.status = 410;
      await notify.emitEvent('message.received', { title: '失效测试', body: '正文' });
      const failed = await until(async () => (await jobRows()).find((j) => j.status === 'failed'), '410 后任务失败');
      assert.match(failed.error!, /410/);
      assert.equal(failed.attempts, 1);
      assert.equal(await channelRow(ok.id), undefined);
    } finally {
      jobs.stopJobs();
    }
  });
});
