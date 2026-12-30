import assert from 'node:assert/strict';
import { before, after, test, type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import type { ImapFlow } from 'imapflow';
import { bus, type HubEvent } from '../src/lib/events.js';
import { setup, type Env } from './helpers.js';

let env: Env;
before(async () => { env = await setup(); });
after(() => env.close());

const source = (days = 0) => 'From: sender@example.com\r\nDate: ' + new Date(Date.now() - days * 86400_000).toUTCString() + '\r\nSubject: Hello\r\n\r\nHello';
const jobs = () => env.db.query.jobs.findMany({ where: eq(env.schema.jobs.type, 'process_message') });
type Arrival = Extract<HubEvent, { type: 'messages.new' }>;

function capture(t: TestContext) {
  const events: Arrival[] = [];
  const off = bus.subscribe((e) => { if (e.type === 'messages.new') events.push(e); });
  t.after(async () => {
    off();
    await env.db.delete(env.schema.jobs);
  });
  return events;
}

async function imap(t: TestContext) {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const events = capture(t);
  const worker = new AccountWorker(env.accounts.work.id);
  const { folders, messages } = env.schema;
  const where = eq(folders.id, env.messages.work.folderId);
  const folder = async () => (await env.db.query.folders.findFirst({ where }))!;
  await env.db.delete(messages).where(eq(messages.accountId, worker.accountId));
  await env.db.update(folders).set({ uidValidity: null, lastUid: 0, totalCount: 0, lastSyncAt: null }).where(where);
  const mailbox = { exists: 0, uidValidity: 1n, uidNext: undefined as number | undefined };
  const client = {
    mailbox, capabilities: new Map(),
    getMailboxLock: async () => ({ release() {} }),
    search: async (_query: unknown): Promise<number[] | false> => [1],
    fetchAll: async (uids: number[] | string) => typeof uids === 'string' ? [] : uids.map(uid => ({
      uid, source: Buffer.from(source()), flags: new Set<string>(),
    })),
  };
  const sync = async (w = worker, reconcile = false) => w['syncFolder'](client as unknown as ImapFlow, await folder(), reconcile);
  return { events, mailbox, client, folder, sync, worker };
}

test('IMAP 空收件箱的首封增量邮件同时提醒和自动化，UIDVALIDITY 重建不触发', async (t) => {
  const { events, mailbox, folder, sync } = await imap(t);
  await sync();
  assert.equal((await folder()).lastUid, 0);
  mailbox.exists = 1;
  await sync();
  assert.equal(events[0]?.inbox?.count, 1);
  assert.deepEqual((await jobs()).map(j => j.payload.messageId), [events[0]!.inbox!.messages[0]!.id]);
  mailbox.uidValidity++;
  await sync();
  assert.equal(events.length, 2);
  assert.equal(events[1]!.inbox, undefined);
  assert.equal((await jobs()).length, 1);
});

test('IMAP 只有窗口外的旧邮件时记录搜索前的 UIDNEXT，随后首封新信正常提醒', async (t) => {
  const { events, mailbox, client, folder, sync } = await imap(t);
  mailbox.exists = 8;
  mailbox.uidNext = 42;
  client.search = async () => {
    mailbox.uidNext = 43; // 查询期间又来了一封
    return [];
  };
  await sync();
  assert.equal((await folder()).lastUid, 41);
  assert.equal(events.length, 0);
  mailbox.exists++;
  client.search = async (query) => {
    assert.deepEqual(query, { uid: '42:*' });
    return [42];
  };
  await sync();
  assert.equal(events[0]?.inbox?.count, 1);
  assert.deepEqual((await jobs()).map(j => j.payload.messageId), [events[0]!.inbox!.messages[0]!.id]);
});

test('IMAP 搜索被拒或回溯中断不推进游标，续传和扩大同步范围仍静默', async (t) => {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  const { events, mailbox, client, folder, sync, worker } = await imap(t);
  mailbox.exists = 2;
  mailbox.uidNext = 9;
  client.search = async () => false;
  await assert.rejects(sync(), /搜索失败|search failed/);
  assert.equal((await folder()).lastUid, 0);
  client.search = async () => [8];
  await worker.stop();
  await sync();
  assert.equal((await folder()).lastUid, 0);
  const resumed = new AccountWorker(worker.accountId);
  mailbox.uidNext = 4;
  await sync(resumed);
  assert.equal((await folder()).lastUid, 8);
  await env.db.update(env.schema.folders).set({ lastUid: 0 }).where(eq(env.schema.folders.id, (await folder()).id));
  client.search = async () => [4, 8];
  mailbox.uidNext = undefined;
  await sync(resumed);
  assert.equal((await folder()).lastUid, 8);
  assert.deepEqual(events.map(e => e.inbox), [undefined, undefined]);
  assert.equal((await jobs()).length, 0);
});

test('IMAP 删除检测的搜索被拒时保留本地邮件，搜索成功后才按结果删除', async (t) => {
  const { mailbox, client, folder, sync, worker } = await imap(t);
  const { messages } = env.schema;
  const localUids = async () => {
    const rows = await env.db.query.messages.findMany({ where: eq(messages.folderId, (await folder()).id) });
    return rows.map(m => m.uid).sort((a, b) => a - b);
  };
  mailbox.exists = 3;
  client.search = async () => [1, 2, 3];
  await sync();
  assert.deepEqual(await localUids(), [1, 2, 3]);

  // 增量搜索正常返回，只有删除检测的搜索被服务器拒绝（NO / BAD 时 imapflow 返回 false）
  let refused = 0;
  client.search = async (query) => {
    if ((query as { uid: string }).uid !== '1:*') return [];
    refused++;
    return false;
  };
  await sync(worker, true);
  assert.equal(refused, 1);
  assert.deepEqual(await localUids(), [1, 2, 3]);
  assert.equal((await folder()).lastUid, 3);

  client.search = async (query) => (query as { uid: string }).uid === '1:*' ? [1, 3] : [];
  mailbox.exists = 2;
  await sync(worker, true);
  assert.deepEqual(await localUids(), [1, 3]);

  // 搜索成功但结果为空，说明文件夹确实被清空
  client.search = async () => [];
  mailbox.exists = 0;
  await sync(worker, true);
  assert.deepEqual(await localUids(), []);
});

test('IMAP 混合批次只提醒近期未读邮件，已读邮件仍参与自动化', async (t) => {
  const { events, mailbox, client, sync } = await imap(t);
  await sync();
  mailbox.exists = 3;
  client.search = async () => [1, 2, 3];
  client.fetchAll = async (uids) => typeof uids === 'string' ? [] : uids.map(uid => ({
    uid, source: Buffer.from(source(uid === 1 ? 4 : 0)), flags: new Set(uid === 2 ? ['\\Seen'] : []),
  }));
  await sync();
  assert.equal(events[0]?.count, 3);
  assert.equal(events[0]?.inbox?.count, 1);
  const next = await env.db.query.messages.findFirst({ where: eq(env.schema.messages.uid, 3) });
  assert.equal(events[0]?.inbox?.messages[0]?.id, next!.id);
  assert.equal((await jobs()).length, 2);
});

test('Graph 仅按系统角色识别收件箱，重建游标时收件箱和垃圾邮件保留自动化', async () => {
  const { arrivalPolicy, isDefaultSynced } = await import('../src/sync/status.js');
  const folder = { path: 'Inbox', specialUse: null };
  const silent = { notify: false, automate: false };
  assert.equal(isDefaultSynced('graph', 'Inbox', null), false);
  assert.equal(isDefaultSynced('graph', '收件箱', '\\Inbox'), true);
  assert.equal(isDefaultSynced('imap', 'Inbox', null), true);
  assert.deepEqual(arrivalPolicy('graph', folder, 'incremental'), silent);
  assert.deepEqual(arrivalPolicy('imap', folder, 'incremental'), { notify: true, automate: true });
  for (const specialUse of ['\\Inbox', '\\Junk']) {
    const system = { ...folder, specialUse };
    assert.deepEqual(arrivalPolicy('graph', system, 'initial'), silent);
    assert.deepEqual(arrivalPolicy('graph', system, 'reset'), { notify: false, automate: true });
    assert.deepEqual(arrivalPolicy('imap', system, 'reset'), silent);
  }
});

test('Graph 410 后各页静默，仅新入库的近期邮件执行自动化，新游标恢复未读提醒', async (t) => {
  const events = capture(t);
  const { GraphWorker } = await import('../src/sync/graph-worker.js');
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { accounts, folders, messages } = env.schema;
  const [account] = await env.db.update(accounts).set({
    authType: 'oauth2', protocol: 'graph', provider: 'outlook',
    secretEnc: encryptSecret(JSON.stringify({ accessToken: 'test', expiresAt: Date.now() + 3600000 })),
  }).where(eq(accounts.id, env.accounts.home.id)).returning();
  const worker = new GraphWorker(account!.id);
  const seed = env.messages.home;
  await env.db.update(messages).set({ remoteId: 'existing' }).where(eq(messages.id, seed.id));
  const [folder] = await env.db.update(folders).set({ remoteId: 'inbox', deltaLink: '/expired', lastUid: seed.uid })
    .where(eq(folders.id, seed.folderId)).returning();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/expired')) return Response.json({}, { status: 410 });
    if (url.endsWith('/$value')) return new Response(source(url.includes('/old') ? 4 : 0));
    // 新邮件缺少已读、星标时单独查一次
    if (url.includes('?$select=isRead')) return Response.json({ isRead: false, flag: { flagStatus: 'notFlagged' } });
    if (url.includes('/messages/delta?')) return Response.json({ value: [{ id: 'existing' }, { id: 'missed' }], '@odata.nextLink': '/next' });
    if (url.endsWith('/next')) return Response.json({ value: [{ id: 'old1' }, { id: 'missed2' }], '@odata.deltaLink': '/fresh' });
    assert.ok(url.endsWith('/fresh'));
    return Response.json({ value: [{ id: 'new' }, { id: 'read', isRead: true }, { id: 'old2' }], '@odata.deltaLink': '/later' });
  });
  const messageId = async (id: string) => (await env.db.query.messages.findFirst({ where: eq(messages.remoteId, id) }))!.id;
  await worker['syncFolder'](account!, folder!);
  assert.deepEqual(events.map(e => e.inbox), [undefined, undefined]);
  const missed = [await messageId('missed'), await messageId('missed2')];
  assert.deepEqual((await jobs()).map(j => j.payload.messageId).sort(), missed.sort());
  const fresh = await env.db.query.folders.findFirst({ where: eq(folders.id, folder!.id) });
  assert.equal(fresh!.deltaLink, '/fresh');
  await worker['syncFolder'](account!, fresh!);
  assert.equal(events[2]?.count, 3);
  assert.equal(events[2]?.inbox?.count, 1);
  assert.equal(events[2]?.inbox?.messages[0]?.id, await messageId('new'));
  assert.deepEqual((await jobs()).map(j => j.payload.messageId).sort(), [...missed, await messageId('new'), await messageId('read')].sort());
});
