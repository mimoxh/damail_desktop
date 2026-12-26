/**
 * 全渠道推送记录接口：筛选（渠道 / 状态 / 事件）、关联渠道名称（已删除渠道返回 null）、按 id 倒序游标分页。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

type DeliveryItem = {
  id: number;
  status: 'queued' | 'running' | 'done' | 'failed';
  attempts: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  event: string;
  title: string;
  channelId: number | null;
  channelName: string | null;
};

type DeliveryPage = { items: DeliveryItem[]; nextBefore: number | null };

let env: Env;
let web: Browser;
let ch1Id: number;
let ch2Id: number;
let insertedIds: number[] = [];

function getDeliveries(qs = '', b = web) {
  return b.request(`/api/admin/notify/deliveries${qs ? `?${qs}` : ''}`, {
    headers: { 'x-damail': '1' },
  });
}

before(async () => {
  env = await setup();
  web = new Browser(env.base);
  const res = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(res.status, 200);

  const { encryptChannelConfig } = await import('../src/services/notify.js');
  const enc = encryptChannelConfig({ url: 'https://example.com/hook' });
  const [c1, c2] = await env.db
    .insert(env.schema.channels)
    .values([
      { name: '主通知', type: 'webhook', configEnc: enc, events: ['message.important'], enabled: true },
      { name: '告警群', type: 'webhook', configEnc: enc, events: ['account.error'], enabled: true },
    ])
    .returning();
  ch1Id = c1!.id;
  ch2Id = c2!.id;

  const finishedAt = new Date();
  const rows = await env.db
    .insert(env.schema.jobs)
    .values([
      // 非 notify 类型的任务不应出现在结果里
      { type: 'process_message', payload: { messageId: 1 }, status: 'done', attempts: 1, finishedAt },
      {
        type: 'notify',
        payload: { channelId: ch1Id, notice: { event: 'message.important', title: '重要邮件 1', body: 'body 1' } },
        status: 'done',
        attempts: 1,
        finishedAt,
      },
      {
        type: 'notify',
        payload: { channelId: ch1Id, notice: { event: 'message.verification', title: '验证码 2', body: 'body 2' } },
        status: 'failed',
        attempts: 3,
        error: 'upstream 502',
        finishedAt,
      },
      {
        type: 'notify',
        payload: { channelId: ch2Id, notice: { event: 'account.error', title: '账户异常 3', body: 'body 3' } },
        status: 'queued',
        attempts: 0,
      },
      // 指向已删除的渠道：channelName 应为 null
      {
        type: 'notify',
        payload: { channelId: 999999, notice: { event: 'rule.matched', title: '规则推送 4', body: 'body 4' } },
        status: 'done',
        attempts: 1,
        finishedAt,
      },
    ])
    .returning({ id: env.schema.jobs.id, type: env.schema.jobs.type });

  insertedIds = rows.filter((r) => r.type === 'notify').map((r) => r.id);
  assert.equal(insertedIds.length, 4);
});

after(async () => {
  await env?.close();
});

describe('GET /api/admin/notify/deliveries', () => {
  test('需要登录态', async () => {
    const res = await fetch(`${env.base}/api/admin/notify/deliveries`);
    assert.equal(res.status, 401);
  });

  test('按 id 倒序返回 notify 任务并关联渠道名，已删除渠道返回 null', async () => {
    const res = await getDeliveries();
    assert.equal(res.status, 200);
    const data = (await res.json()) as DeliveryPage;
    assert.equal(data.nextBefore, null);
    assert.deepEqual(
      data.items.map((x) => x.id),
      [...insertedIds].reverse(),
    );

    const [deletedRow, ch2Row, failedRow, doneRow] = data.items;
    assert.equal(deletedRow!.channelId, 999999);
    assert.equal(deletedRow!.channelName, null);
    assert.equal(deletedRow!.event, 'rule.matched');
    assert.equal(deletedRow!.title, '规则推送 4');

    assert.equal(ch2Row!.channelId, ch2Id);
    assert.equal(ch2Row!.channelName, '告警群');
    assert.equal(ch2Row!.status, 'queued');

    assert.equal(failedRow!.channelId, ch1Id);
    assert.equal(failedRow!.channelName, '主通知');
    assert.equal(failedRow!.status, 'failed');
    assert.equal(failedRow!.attempts, 3);
    assert.equal(failedRow!.error, 'upstream 502');

    assert.equal(doneRow!.channelId, ch1Id);
    assert.equal(doneRow!.channelName, '主通知');
    assert.equal(doneRow!.status, 'done');
  });

  test('支持按 channelId、status、event 筛选', async () => {
    const byChannel = (await (await getDeliveries(`channelId=${ch1Id}`)).json()) as DeliveryPage;
    assert.equal(byChannel.items.length, 2);
    assert.ok(byChannel.items.every((x) => x.channelId === ch1Id && x.channelName === '主通知'));

    const byStatus = (await (await getDeliveries('status=failed')).json()) as DeliveryPage;
    assert.equal(byStatus.items.length, 1);
    assert.equal(byStatus.items[0]!.title, '验证码 2');

    const byEvent = (await (await getDeliveries('event=account.error')).json()) as DeliveryPage;
    assert.equal(byEvent.items.length, 1);
    assert.equal(byEvent.items[0]!.channelId, ch2Id);

    const combined = (await (await getDeliveries(`channelId=${ch1Id}&status=done`)).json()) as DeliveryPage;
    assert.equal(combined.items.length, 1);
    assert.equal(combined.items[0]!.event, 'message.important');
  });

  test('支持 limit 和 before 游标分页', async () => {
    const p1 = (await (await getDeliveries('limit=2')).json()) as DeliveryPage;
    assert.equal(p1.items.length, 2);
    assert.equal(p1.nextBefore, p1.items[1]!.id);

    const p2 = (await (await getDeliveries(`limit=2&before=${p1.nextBefore}`)).json()) as DeliveryPage;
    assert.equal(p2.items.length, 2);
    assert.equal(p2.nextBefore, p2.items[1]!.id);
    assert.ok(p2.items[0]!.id < p1.items[1]!.id);

    const p3 = (await (await getDeliveries(`limit=2&before=${p2.nextBefore}`)).json()) as DeliveryPage;
    assert.equal(p3.items.length, 0);
    assert.equal(p3.nextBefore, null);

    // 拼接所有页等于全量倒序
    assert.deepEqual(
      [...p1.items, ...p2.items].map((x) => x.id),
      [...insertedIds].reverse(),
    );
  });

  test('渠道停用而跳过的任务没有推送，不算推送记录', async () => {
    const [job] = await env.db
      .insert(env.schema.jobs)
      .values({
        type: 'notify',
        payload: { channelId: ch1Id, notice: { event: 'rule.matched', title: '跳过 5', body: 'body 5' } },
        status: 'done',
        attempts: 1,
        result: { skipped: '渠道已停用' },
        finishedAt: new Date(),
      })
      .returning();
    const all = (await (await getDeliveries()).json()) as DeliveryPage;
    assert.deepEqual(
      all.items.map((x) => x.id),
      [...insertedIds].reverse(),
    );
    const res = await web.request(`/api/admin/channels/${ch1Id}/deliveries`, { headers: { 'x-damail': '1' } });
    assert.equal(res.status, 200);
    const one = (await res.json()) as DeliveryItem[];
    assert.equal(one.length, 2);
    assert.ok(one.every((x) => x.id !== job!.id));
  });

  test('非法 status 参数返回 400', async () => {
    const res = await getDeliveries('status=unknown');
    assert.equal(res.status, 400);
  });
});
