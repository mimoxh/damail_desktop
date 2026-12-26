/**
 * 撤销倒计时暂停：鼠标停在「将在 N 秒后发出」上时，服务端推迟发送时间；
 * 只作用于撤销窗口内的邮件，定时发送和未入队的草稿不受影响。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { PASSWORD, setup, Browser, type Env } from './helpers.js';

let env: Env;
let web: Browser;
before(async () => {
  env = await setup();
  web = new Browser(env.base);
  const res = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(res.status, 200);
});
after(async () => {
  await env?.close();
});

const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json', origin: env.base, 'x-damail': '1' }, body: JSON.stringify(body) });

async function draftWith(status: 'draft' | 'queued', sendInSec: number | null) {
  const res = await web.request('/api/v1/drafts', json({ accountId: env.accounts.work.id, to: ['friend@example.com'], subject: 'hold', body: '正文' }));
  assert.equal(res.status, 201, await res.clone().text());
  const { id } = (await res.json()) as { id: number };
  const { drafts } = env.schema;
  await env.db
    .update(drafts)
    .set({ status, sendAt: sendInSec === null ? null : new Date(Date.now() + sendInSec * 1000) })
    .where(eq(drafts.id, id));
  return id;
}

async function draftKey() {
  const res = await web.request('/api/admin/api-keys', json({ name: 'draft-only', scopes: ['draft'] }));
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { key: string }).key;
}

const sendAt = async (id: number) => (await env.db.query.drafts.findFirst({ where: (d, { eq }) => eq(d.id, id) }))!.sendAt!.getTime();

describe('撤销倒计时暂停', () => {
  test('撤销窗口内：发送时间推迟到 now + seconds，可以反复续期，也可以缩短回剩余秒数', async () => {
    const id = await draftWith('queued', 5);
    const t0 = Date.now();
    assert.equal((await web.request(`/api/v1/drafts/${id}/hold`, json({ seconds: 30 }))).status, 200);
    assert.ok(Math.abs((await sendAt(id)) - (t0 + 30_000)) < 3000);
    // 离开提示：按剩余 4 秒发出
    assert.equal((await web.request(`/api/v1/drafts/${id}/hold`, json({ seconds: 4 }))).status, 200);
    assert.ok((await sendAt(id)) < Date.now() + 6000);
  });

  test('定时发送、普通草稿不能被推迟', async () => {
    const scheduled = await draftWith('queued', 3600);
    const before = await sendAt(scheduled);
    assert.equal((await web.request(`/api/v1/drafts/${scheduled}/hold`, json({ seconds: 30 }))).status, 409);
    assert.equal(await sendAt(scheduled), before);
    const draft = await draftWith('draft', null);
    assert.equal((await web.request(`/api/v1/drafts/${draft}/hold`, json({ seconds: 30 }))).status, 409);
  });

  test('API Key 不能调整自己创建的草稿的撤销窗口', async () => {
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${await draftKey()}` };
    const created = await fetch(`${env.base}/api/v1/drafts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ accountId: env.accounts.work.id, to: ['friend@example.com'], subject: 'agent', body: '正文' }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const { id } = (await created.json()) as { id: number };
    const { drafts } = env.schema;
    await env.db.update(drafts).set({ status: 'queued', sendAt: new Date(Date.now() + 30_000) }).where(eq(drafts.id, id));
    const before = await sendAt(id);
    const res = await fetch(`${env.base}/api/v1/drafts/${id}/hold`, { method: 'POST', headers, body: JSON.stringify({ seconds: 1 }) });
    assert.equal(res.status, 403);
    assert.equal(await sendAt(id), before);
  });

  test('单次暂停有上限', async () => {
    const id = await draftWith('queued', 5);
    assert.equal((await web.request(`/api/v1/drafts/${id}/hold`, json({ seconds: 3600 }))).status, 400);
  });
});
