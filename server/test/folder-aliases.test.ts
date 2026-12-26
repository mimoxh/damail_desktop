import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import type { ImapFlow } from 'imapflow';
import { setup, type Env } from './helpers.js';

let env: Env;
before(async () => { env = await setup(); });
after(() => env.close());

const entry = (path: string, specialUse?: string, specialUseSource?: 'extension' | 'name') => {
  const parts = path.split('/');
  return { path, name: parts.at(-1)!, parent: parts.slice(0, -1), delimiter: '/', specialUse, specialUseSource, flags: new Set<string>() };
};

async function uses(...list: ReturnType<typeof entry>[]) {
  const { fillSpecialUse } = await import('../src/sync/imap.js');
  return Object.fromEntries(fillSpecialUse(list).map((f) => [f.path, f.specialUse]));
}

test('补认 imapflow 没收录的归档和已删除文件夹名', async () => {
  assert.deepEqual(await uses(entry('INBOX', '\\Inbox'), entry('已归档'), entry('已删除'), entry('客户')), {
    INBOX: '\\Inbox', 已归档: '\\Archive', 已删除: '\\Trash', 客户: undefined,
  });
  assert.deepEqual(await uses(entry('INBOX/Archived')), { 'INBOX/Archived': '\\Archive' });
});

test('已有系统文件夹时不改用同名的自建文件夹', async () => {
  assert.deepEqual(await uses(entry('已归档'), entry('Archive', '\\Archive')), { 已归档: undefined, Archive: '\\Archive' });
  // 同类名称出现两次时只认第一个
  assert.deepEqual(await uses(entry('已归档'), entry('Archived')), { 已归档: '\\Archive', Archived: undefined });
  // Gmail：归档仍然走「所有邮件」
  assert.deepEqual(await uses(entry('已归档'), entry('[Gmail]/所有邮件', '\\All')), { 已归档: undefined, '[Gmail]/所有邮件': '\\All' });
});

test('Gmail 自建的「存档」标签不算归档文件夹', async () => {
  const all = entry('[Gmail]/所有邮件', '\\All', 'extension');
  assert.deepEqual(await uses(all, entry('存档', '\\Archive', 'name')), { '[Gmail]/所有邮件': '\\All', 存档: undefined });
  // 其他服务商的归档文件夹照常按名称识别，有「所有邮件」也一样
  assert.deepEqual(await uses(entry('存档', '\\Archive', 'name')), { 存档: '\\Archive' });
  assert.deepEqual(await uses(entry('All', '\\All', 'extension'), entry('Archive', '\\Archive', 'name')), { All: '\\All', Archive: '\\Archive' });
});

test('已经误标成归档的 Gmail 标签在下次同步时改正，归档改为移到「所有邮件」', async () => {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const { folders } = env.schema;
  const accountId = env.accounts.home.id;
  const [old] = await env.db.insert(folders)
    .values({ accountId, path: '存档', name: '存档', delimiter: '/', specialUse: '\\Archive', syncEnabled: true }).returning();
  const client = { list: async () => [entry('INBOX', '\\Inbox'), entry('[Gmail]/所有邮件', '\\All', 'extension'), entry('存档', '\\Archive', 'name')] };
  await new AccountWorker(accountId)['refreshFolders'](client as unknown as ImapFlow);
  const rows = await env.db.query.folders.findMany({ where: eq(folders.accountId, accountId) });
  const label = rows.find((f) => f.id === old!.id)!;
  assert.equal(label.specialUse, null);
  assert.equal(label.syncEnabled, true);
  assert.equal(rows.find((f) => f.specialUse === '\\All')!.path, '[Gmail]/所有邮件');
});

test('嵌套在自建文件夹里的同名文件夹不算系统文件夹', async () => {
  assert.deepEqual(await uses(entry('项目'), entry('项目/已归档')), { 项目: undefined, '项目/已归档': undefined });
});

test('已经入库的「已归档」在下次同步时补上归档标记，并保留同步开关', async () => {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const { folders } = env.schema;
  const accountId = env.accounts.work.id;
  const [old] = await env.db.insert(folders)
    .values({ accountId, path: '已归档', name: '已归档', delimiter: '/', specialUse: null, syncEnabled: true }).returning();
  const client = { list: async () => [entry('INBOX', '\\Inbox'), entry('已归档')] };
  await new AccountWorker(accountId)['refreshFolders'](client as unknown as ImapFlow);
  const row = await env.db.query.folders.findFirst({ where: eq(folders.id, old!.id) });
  assert.equal(row!.specialUse, '\\Archive');
  assert.equal(row!.syncEnabled, true);
});
