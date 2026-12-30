/**
 * 修改收信规则和标签：没提交的字段保持不变，创建时的默认值不能套进来；提交的内容照常校验。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;

const call = (path: string, method: string, body: unknown) =>
  web.request(path, { method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: JSON.stringify(body) });

async function created<T>(path: string, body: unknown) {
  const res = await call(path, 'POST', body);
  assert.ok(res.ok, await res.clone().text());
  return (await res.json()) as T & { id: number };
}

before(async () => {
  env = await setup();
  web = new Browser(env.base);
  const res = await call('/api/auth/login', 'POST', { username: 'alice', password: PASSWORD });
  assert.equal(res.status, 200);
});

after(async () => {
  await env?.close();
});

describe('PATCH /api/v1/rules/:id', () => {
  const base = { name: '原名称', conditions: [{ field: 'from', op: 'contains', value: 'a' }], actions: [{ type: 'star' }] };
  const row = async (id: number) => (await env.db.query.rules.findFirst({ where: (r, { eq }) => eq(r.id, id) }))!;
  const custom = () => created('/api/v1/rules', { ...base, enabled: false, match: 'any', stopProcessing: true, accountIds: [env.accounts.work.id] });

  test('只改一个字段，其余保持不变', async () => {
    const { id } = await custom();
    const original = await row(id);
    for (const patch of [{ enabled: true }, { name: '新名称' }, { stopProcessing: false }, { match: 'all' as const }]) {
      const before = await row(id);
      assert.equal((await call(`/api/v1/rules/${id}`, 'PATCH', patch)).status, 200);
      assert.deepEqual(await row(id), { ...before, ...patch });
    }
    assert.deepEqual((await row(id)).accountIds, original.accountIds);
  });

  test('空的修改返回原规则', async () => {
    const { id } = await custom();
    const original = await row(id);
    const res = await call(`/api/v1/rules/${id}`, 'PATCH', {});
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { name: string }).name, original.name);
    assert.deepEqual(await row(id), original);
  });

  test('提交的条件和动作照常校验', async () => {
    const { id } = await custom();
    const original = await row(id);
    for (const bad of [
      { conditions: [] },
      { conditions: [{ field: 'category', op: 'contains', value: 'work' }] },
      { conditions: [{ field: 'from', op: 'regex', value: '(' }] },
      { actions: [{ type: 'move' }] },
      { name: ' ' },
    ])
      assert.equal((await call(`/api/v1/rules/${id}`, 'PATCH', bad)).status, 400, JSON.stringify(bad));
    assert.deepEqual(await row(id), original);
  });

  test('创建时的默认值不变', async () => {
    const { id } = await created('/api/v1/rules', base);
    const r = await row(id);
    assert.deepEqual([r.enabled, r.match, r.stopProcessing, r.accountIds], [true, 'all', false, null]);
  });
});

describe('PATCH /api/admin/labels/:id', () => {
  const row = async (id: number) => (await env.db.query.labels.findFirst({ where: (l, { eq }) => eq(l.id, id) }))!;
  const i18n = (name: string) => ({ 'zh-CN': { name, description: '说明' } });

  test('只改一个字段，其余保持不变', async () => {
    const { id } = await created('/api/admin/labels', { i18n: i18n('客户'), color: 'green', pinned: false });
    for (const patch of [{ pinned: true }, { pinned: false }, { color: 'purple' }, { i18n: i18n('大客户') }]) {
      const before = await row(id);
      assert.equal((await call(`/api/admin/labels/${id}`, 'PATCH', patch)).status, 200);
      const now = await row(id);
      assert.deepEqual({ ...now, updatedAt: null }, { ...before, ...patch, updatedAt: null });
    }
    assert.equal((await call(`/api/admin/labels/${id}`, 'PATCH', { i18n: { 'zh-CN': { name: '缺说明' } } })).status, 400);
  });

  test('创建时的默认值不变', async () => {
    const { id } = await created('/api/admin/labels', { i18n: i18n('默认') });
    const l = await row(id);
    assert.deepEqual([l.color, l.pinned], ['blue', true]);
  });
});
