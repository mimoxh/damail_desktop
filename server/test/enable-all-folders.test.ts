import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import type { ImapFlow } from 'imapflow';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
const headers = { 'content-type': 'application/json', 'x-damail': '1' };

before(async () => {
  env = await setup();
  web = new Browser(env.base);
  const res = await web.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ username: 'alice', password: PASSWORD }) });
  assert.equal(res.status, 200);
});
after(() => env?.close());

const enableAll = (id: number, init: RequestInit = {}) =>
  web.request(`/api/admin/accounts/${id}/folders/enable-all`, { method: 'POST', headers, ...init });

test('全部开启只影响该邮箱，并跳过汇总文件夹', async () => {
  const { folders } = env.schema;
  const { work, home } = env.accounts;
  const add = (accountId: number, path: string, specialUse: string | null = null) => ({
    accountId, path, name: path.split('/').at(-1)!, delimiter: '/', specialUse, syncEnabled: false,
  });
  await env.db.insert(folders).values([
    add(work.id, 'A'), add(work.id, 'A/a'), add(work.id, '[Archive]', '\\Archive'),
    add(work.id, '[Gmail]/All Mail', '\\All'), add(work.id, '[Gmail]/Starred', '\\Flagged'), add(work.id, '[Gmail]/Important'),
    add(home.id, 'B'),
  ]);
  const off = async () =>
    (await env.db.select({ path: folders.path }).from(folders).where(eq(folders.syncEnabled, false))).map((f) => f.path).sort();
  const others = (await off()).filter((p) => !['A', 'A/a', '[Archive]'].includes(p));

  const res = await enableAll(work.id);
  assert.equal(res.status, 200);
  // A、A/a、[Archive]，加上 Gmail 已归档的邮件
  assert.deepEqual(await res.json(), { enabled: 4 });
  const gmail = await env.db.query.folders.findFirst({ where: eq(folders.path, '[Gmail]/All Mail') });
  assert.deepEqual([gmail!.syncEnabled, gmail!.syncArchived], [false, true]);
  assert.deepEqual(await off(), others);
  for (const p of ['B', '[Gmail]/All Mail', '[Gmail]/Starred', '[Gmail]/Important']) assert.ok(others.includes(p), p);
  assert.deepEqual(await (await enableAll(work.id)).json(), { enabled: 0 });

  const list = (await (await web.request('/api/v1/folders')).json()) as { path: string; delimiter: string | null }[];
  assert.equal(list.find((f) => f.path === 'A/a')?.delimiter, '/');
});

const setAuto = (id: number, enabled: unknown, init: RequestInit = {}) =>
  web.request(`/api/admin/accounts/${id}/auto-sync-folders`, { method: 'PUT', headers, body: JSON.stringify({ enabled }), ...init });
const entry = (path: string, specialUse?: string) => {
  const parts = path.split('/');
  return { path, name: parts.at(-1)!, parent: parts.slice(0, -1), delimiter: '/', specialUse, specialUseSource: specialUse && 'extension', flags: new Set<string>() };
};
async function discover(accountId: number, ...list: ReturnType<typeof entry>[]) {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  await new AccountWorker(accountId)['refreshFolders']({ list: async () => list } as unknown as ImapFlow);
  const rows = await env.db.query.folders.findMany({ where: eq(env.schema.folders.accountId, accountId) });
  return Object.fromEntries(rows.map((f) => [f.path, f.syncEnabled]));
}

test('自动同步：开启已有的文件夹和以后新建的，单独关掉的不会重新打开', async () => {
  const { folders } = env.schema;
  const { id } = env.accounts.home;
  const base = [entry('INBOX', '\\Inbox'), entry('供应商'), entry('供应商/甲')];
  assert.deepEqual(await discover(id, ...base), { INBOX: true, 供应商: false, '供应商/甲': false });

  const res = await setAuto(id, true);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { autoSyncFolders: true, enabled: 2 });
  const list = (await (await web.request('/api/admin/accounts')).json()) as { id: number; autoSyncFolders: boolean }[];
  assert.deepEqual(list.filter((a) => a.autoSyncFolders).map((a) => a.id), [id]);

  await env.db.update(folders).set({ syncEnabled: false }).where(eq(folders.path, '供应商/甲'));
  const all = entry('[Gmail]/All Mail', '\\All');
  assert.deepEqual(await discover(id, ...base, entry('供应商/乙'), all, entry('[Gmail]/Important'), entry('[Gmail]/Starred', '\\Flagged')), {
    INBOX: true, 供应商: true, '供应商/甲': false, '供应商/乙': true, '[Gmail]/All Mail': false, '[Gmail]/Important': false, '[Gmail]/Starred': false,
  });
  const gmail = await env.db.query.folders.findFirst({ where: and(eq(folders.accountId, id), eq(folders.path, '[Gmail]/All Mail')) });
  assert.equal(gmail!.syncArchived, true);

  // 关闭后已开启的保持不变，新建的不再自动开启
  assert.deepEqual(await (await setAuto(id, false)).json(), { autoSyncFolders: false, enabled: 0 });
  assert.deepEqual(await discover(id, ...base, entry('供应商/乙'), entry('供应商/丙')), {
    INBOX: true, 供应商: true, '供应商/甲': false, '供应商/乙': true, '供应商/丙': false,
  });
});

test('修改邮箱设置不影响自动同步开关', async () => {
  const { id } = env.accounts.home;
  await setAuto(id, true);
  const res = await web.request(`/api/admin/accounts/${id}`, { method: 'PATCH', headers, body: JSON.stringify({ name: 'Home 2' }) });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { autoSyncFolders: boolean }).autoSyncFolders, true);
});

test('自动同步的参数、邮箱和权限检查', async () => {
  const { id } = env.accounts.work;
  assert.equal((await setAuto(id, 'yes')).status, 400);
  assert.equal((await setAuto(999_999, true)).status, 404);
  const res = await new Browser(env.base).request(`/api/admin/accounts/${id}/auto-sync-folders`, {
    method: 'PUT', headers: { ...headers, authorization: `Bearer ${env.apiKey.value}` }, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(res.status, 401);
});

test('Graph 邮箱新建的文件夹也按开关自动同步', async () => {
  const { newFolderSync } = await import('../src/sync/status.js');
  const on = (path: string, specialUse: string | null, auto: boolean) => newFolderSync('graph', { path, specialUse }, auto).syncEnabled;
  assert.deepEqual([on('Suppliers', null, false), on('Suppliers', null, true), on('Inbox', '\\Inbox', false)], [false, true, true]);
});

test('邮箱不存在返回 404，API Key 不能调用', async () => {
  assert.equal((await enableAll(999_999)).status, 404);
  const res = await new Browser(env.base).request(`/api/admin/accounts/${env.accounts.work.id}/folders/enable-all`, {
    method: 'POST', headers: { ...headers, authorization: `Bearer ${env.apiKey.value}` },
  });
  assert.equal(res.status, 401);
});
