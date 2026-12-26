/** 同步流程：批量标记更新、下载预取与字节上限、收件箱插队、Graph 并发下载 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import type { ImapFlow } from 'imapflow';
import { bus, type HubEvent } from '../src/lib/events.js';
import { setup, type Env } from './helpers.js';

let env: Env;
let inbox: number;
let sent: number;
before(async () => {
  env = await setup();
  inbox = env.messages.work.folderId;
  const [f] = await env.db.insert(env.schema.folders).values({ accountId: env.accounts.work.id, path: 'Sent', name: 'Sent', specialUse: '\\Sent', syncEnabled: true }).returning();
  sent = f!.id;
});
after(() => env?.close());
beforeEach(async () => {
  const { messages, folders, jobs } = env.schema;
  await env.db.delete(jobs);
  await env.db.delete(messages).where(eq(messages.accountId, env.accounts.work.id));
  await env.db.update(folders).set({ uidValidity: null, lastUid: 0, totalCount: 0, highestModseq: null }).where(eq(folders.accountId, env.accounts.work.id));
});

const source = (tag: string) => Buffer.from(`From: a@x.test\r\nDate: ${new Date().toUTCString()}\r\nSubject: ${tag}\r\n\r\nbody`);
const folder = async (id: number) => (await env.db.query.folders.findFirst({ where: eq(env.schema.folders.id, id) }))!;
const stored = async (folderId: number) =>
  (await env.db.select({ uid: env.schema.messages.uid }).from(env.schema.messages).where(eq(env.schema.messages.folderId, folderId)).orderBy(asc(env.schema.messages.uid))).map((r) => r.uid);
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/** 内存里的 IMAP 服务器：记录下载顺序，检查同一时刻只持有一个文件夹锁、只有一个命令在进行 */
function server(uids: Record<string, number[]>, sizeOf = (_uid: number) => 1000) {
  const state = {
    uids,
    log: [] as string[],
    held: null as string | null,
    busy: 0,
    modseq: 10n,
    uidValidity: 1n,
    onFetch: async (_path: string, _uids: number[]) => {},
    onFlagFetch: () => {},
    flags: new Map<number, string[]>(),
  };
  const uidNext = (path: string) => Math.max(0, ...state.uids[path]!) + 1;
  const client = {
    mailbox: undefined as unknown,
    capabilities: new Map(),
    getMailboxLock: async (path: string) => {
      assert.equal(state.held, null, '同时持有两个文件夹锁');
      state.held = path;
      client.mailbox = { path, uidValidity: state.uidValidity, uidNext: uidNext(path), get exists() { return state.uids[path]!.length; }, get highestModseq() { return state.modseq; } };
      return { release: () => { assert.equal(state.busy, 0, '放锁时还有命令在进行'); state.held = null; } };
    },
    status: async (path: string) => ({ uidNext: uidNext(path) }),
    search: async (q: { uid?: string }) => state.uids[state.held!]!.filter((u) => !q.uid || u >= Number(q.uid.split(':')[0])),
    fetchAll: async (list: number[] | string, query: { source?: unknown }) => {
      assert.equal(++state.busy, 1, 'IMAP 命令并发');
      try {
        await new Promise((r) => setImmediate(r));
        const path = state.held!;
        if (typeof list === 'string') {
          state.onFlagFetch();
          return state.uids[path]!.map((uid) => ({ uid, flags: new Set(state.flags.get(uid) ?? []) }));
        }
        if (query.source) {
          state.log.push(`${path}:${list.join(',')}`);
          await state.onFetch(path, list);
        }
        return list.map((uid) => ({ uid, size: sizeOf(uid), flags: new Set<string>(), ...(query.source ? { source: source(`${path} ${uid}`) } : {}) }));
      } finally {
        state.busy--;
      }
    },
  };
  return { state, client: client as unknown as ImapFlow };
}

async function worker() {
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  return new AccountWorker(env.accounts.work.id);
}
function events(t: TestContext) {
  const list: HubEvent[] = [];
  t.after(bus.subscribe((e) => list.push(e)));
  return list;
}

test('标记用一条语句批量更新：只改有变化的行，发一次事件，记录下载前的 HIGHESTMODSEQ', async (t) => {
  const { state, client } = server({ INBOX: range(400) });
  const w = await worker();
  await w['syncFolder'](client, await folder(inbox), false);
  const { pool } = await import('../src/db/index.js');
  state.modseq = 20n;
  for (const uid of range(400)) state.flags.set(uid, uid <= 300 ? ['\\Seen', '\\Answered', 'custom'] : []);
  // 下载标记期间服务器又有变化
  state.onFlagFetch = () => (state.modseq = 30n);
  const seen = events(t);
  const query = t.mock.method(pool, 'query');
  await w['syncFolder'](client, await folder(inbox), false);
  const updates = query.mock.calls.filter((c) => /UPDATE messages/i.test(String((c.arguments[0] as { text?: string }).text)));
  assert.equal(updates.length, 1);
  assert.equal((await folder(inbox)).highestModseq, 20n);
  assert.equal(seen.filter((e) => e.type === 'messages.updated').length, 1);
  assert.equal((await folder(inbox)).unreadCount, 100);
  const row = await env.db.query.messages.findFirst({ where: and(eq(env.schema.messages.folderId, inbox), eq(env.schema.messages.uid, 1)) });
  assert.deepEqual([row!.flags, row!.seen, row!.answered, row!.flagged], [['\\Seen', '\\Answered', 'custom'], true, true, false]);
});

test('按字节上限分批，当前批次入库时已在下载下一批', async () => {
  const { state, client } = server({ INBOX: range(5) }, () => 7 * 1024 * 1024);
  const atFetch: number[] = [];
  state.onFetch = async () => void atFetch.push((await stored(inbox)).length);
  await (await worker())['syncFolder'](client, await folder(inbox), false);
  assert.deepEqual(state.log, ['INBOX:5,4', 'INBOX:3,2', 'INBOX:1']);
  assert.equal(atFetch[1], 0, '第二批在第一批入库前就开始下载');
  assert.deepEqual(await stored(inbox), range(5));
});

test('中途下载失败不推进游标，在途请求结束后才放锁', async () => {
  const { state, client } = server({ INBOX: range(80) });
  state.onFetch = async (_p, uids) => { if (uids.includes(30)) throw new Error('boom'); };
  await assert.rejects((await worker())['syncFolder'](client, await folder(inbox), false), /boom/);
  assert.equal(state.held, null);
  assert.equal((await folder(inbox)).lastUid, 0);
  assert.equal((await stored(inbox)).length, 50);
});

test('回溯收件箱期间的新邮件插到下一批，按增量邮件自动化', async () => {
  const { state, client } = server({ INBOX: range(60) });
  const w = await worker();
  state.onFetch = async () => {
    if (state.log.length === 1) {
      state.uids.INBOX!.push(61);
      w.requestSync('inbox');
    }
  };
  await w['syncFolder'](client, await folder(inbox), false);
  assert.deepEqual(state.log.map((l) => l.split(':')[1]!.split(',')[0]), ['60', '61', '35', '10']);
  assert.equal((await folder(inbox)).lastUid, 61);
  const jobs = await env.db.query.jobs.findMany();
  const newest = await env.db.query.messages.findFirst({ where: and(eq(env.schema.messages.folderId, inbox), eq(env.schema.messages.uid, 61)) });
  assert.deepEqual(jobs.map((j) => j.payload.messageId), [newest!.id]);
});

test('回溯其他文件夹期间收件箱有新邮件时先同步收件箱，再回来继续', async () => {
  const { state, client } = server({ INBOX: [1], Sent: range(80) });
  const w = await worker();
  await w['syncFolder'](client, await folder(inbox), false);
  state.log.length = 0;
  w['inboxProbeMs'] = 0;
  state.onFetch = async (path) => {
    if (path === 'Sent' && state.log.length === 1) state.uids.INBOX!.push(2);
  };
  await w['syncFolder'](client, await folder(sent), false);
  const order = state.log.map((l) => l.split(':')[0]);
  assert.ok(order.indexOf('INBOX') > 0 && order.indexOf('INBOX') < order.length - 1, order.join());
  assert.deepEqual(await stored(inbox), [1, 2]);
  assert.deepEqual(await stored(sent), range(80));
  assert.equal((await folder(sent)).lastUid, 80);
  assert.equal(state.held, null);
});

test('补下载漏报的邮件期间，收件箱有新邮件也先同步收件箱；文件夹这时被重建则不写回旧进度', async () => {
  const { state, client } = server({ INBOX: [1], Sent: range(80) });
  const w = await worker();
  await w['syncFolder'](client, await folder(inbox), true);
  await w['syncFolder'](client, await folder(sent), true);
  const ids = async () => (await env.db.select({ id: env.schema.messages.id }).from(env.schema.messages).where(eq(env.schema.messages.folderId, sent)).orderBy(asc(env.schema.messages.uid))).map((r) => r.id);
  const before = await ids();
  // 漏报 60 封，下一轮恢复，分批补下载
  const miss = async (then: () => void) => {
    state.uids.Sent = range(20);
    await w['syncFolder'](client, await folder(sent), true);
    assert.deepEqual(await stored(sent), range(20));
    state.uids.Sent = range(80);
    state.log.length = 0;
    w['inboxProbeMs'] = 0;
    state.onFetch = async (path) => { if (path === 'Sent' && state.log.length === 1) then(); };
    await w['syncFolder'](client, await folder(sent), true);
  };
  await miss(() => state.uids.INBOX!.push(2));
  const order = state.log.map((l) => l.split(':')[0]);
  assert.ok(order.indexOf('INBOX') > 0 && order.indexOf('INBOX') < order.length - 1, order.join());
  assert.deepEqual([await stored(inbox), await stored(sent)], [[1, 2], range(80)]);
  assert.deepEqual(await ids(), before, '沿用原来的 ID');

  await miss(() => { state.uids.INBOX!.push(3); state.uidValidity = 2n; });
  assert.equal(w['pending'], 'all');
  assert.equal((await folder(sent)).uidValidity, 1n, '留给下一轮按重建处理');
  assert.equal(state.held, null);
});

test('同步归档期间插队的收件箱同步又发现有邮件移走时，标记不会丢，接着再同步一次', async (t) => {
  const { client } = server({ INBOX: [1] });
  const w = await worker();
  await w['syncFolder'](client, await folder(inbox), true);
  w['client'] = client;
  let during = true;
  const archived = t.mock.method(w as unknown as { syncArchived: () => Promise<void> }, 'syncArchived', async () => { w['archivedDue'] = during; });
  w['archivedDue'] = true;
  await w['syncInbox']();
  assert.deepEqual([w['archivedDue'], w['pending']], [true, 'inbox']);
  during = false;
  w['pending'] = 'none';
  await w['syncInbox']();
  await w['syncInbox']();
  assert.equal(archived.mock.callCount(), 2);
  assert.deepEqual([w['archivedDue'], w['pending']], [false, 'none']);
});

async function graphAccount() {
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { accounts, folders, messages } = env.schema;
  const { accountId, folderId, uid } = env.messages.home;
  const [account] = await env.db.update(accounts).set({
    authType: 'oauth2', protocol: 'graph', provider: 'outlook',
    secretEnc: encryptSecret(JSON.stringify({ accessToken: 'test', expiresAt: Date.now() + 3600000 })),
  }).where(eq(accounts.id, accountId)).returning();
  await env.db.delete(messages).where(and(eq(messages.folderId, folderId), isNotNull(messages.remoteId)));
  const [f] = await env.db.update(folders).set({ remoteId: 'inbox', deltaLink: '/delta', lastUid: uid }).where(eq(folders.id, folderId)).returning();
  return { account: account!, f: f! };
}
function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
/** 等不到就继续，让断言报出实际的值，而不是一直卡住 */
const within = (p: Promise<unknown>) => Promise.race([p, new Promise((r) => setTimeout(r, 5000).unref())]);

test('Graph：每页一次查重、最多 4 个并发下载、按顺序入库、页内重复只处理一次，429 后重试', async (t) => {
  const { GraphWorker } = await import('../src/sync/graph-worker.js');
  const { pool } = await import('../src/db/index.js');
  const { messages } = env.schema;
  const { account, f } = await graphAccount();
  const ids = range(12).map((i) => `m${i}`);
  let active = 0;
  let peak = 0;
  let throttled = false;
  const fetched: string[] = [];
  // 前几个请求等到 4 个都在途才返回，并发数不取决于数据库和机器的速度
  const full = signal();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.endsWith('/$value'))
      return Response.json({ value: [...ids.map((id) => ({ id })), { id: 'm2', isRead: true }, { id: 'm3', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': '/next' });
    const id = url.split('/').at(-2)!;
    peak = Math.max(peak, ++active);
    if (active === 4) full.resolve();
    await within(full.promise);
    // 后开始的先返回
    await new Promise((r) => setTimeout(r, 60 - Number(id.slice(1)) * 4));
    active--;
    if (id === 'm5' && !throttled) {
      throttled = true;
      return new Response('', { status: 429, headers: { 'retry-after': '1' } });
    }
    fetched.push(id);
    return new Response(source(id));
  });
  const query = t.mock.method(pool, 'query');
  await new GraphWorker(account.id)['syncFolder'](account, f);
  assert.equal(peak, 4);
  assert.equal(fetched.filter((id) => id === 'm3').length, 0);
  assert.equal(fetched.length, 11);
  const lookups = query.mock.calls.filter((c) => /^select .*"remote_id".* from "messages"/i.test(String((c.arguments[0] as { text?: string }).text)));
  assert.equal(lookups.length, 1);
  const rows = await env.db.select().from(messages).where(eq(messages.folderId, f.id)).orderBy(asc(messages.uid));
  assert.deepEqual(rows.flatMap((m) => (m.remoteId ? [m.remoteId] : [])), ['m1', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12', 'm2']);
  assert.equal(rows.find((m) => m.remoteId === 'm2')!.seen, true);
  assert.equal((await folder(f.id)).deltaLink, '/next');
});

test('Graph：提前下载的大邮件超过字节上限时中断，轮到它时再完整下载', async (t) => {
  const { GraphWorker } = await import('../src/sync/graph-worker.js');
  const { messages } = env.schema;
  const { account, f } = await graphAccount();
  const MB = 1024 * 1024;
  const head = Buffer.from('Subject: big\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=a.bin\r\n\r\n');
  const size = head.length + 20 * MB;
  const stopped = signal();
  let sent = 0;
  const fetched: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.endsWith('/$value')) return Response.json({ value: ['small', 'big', 'last'].map((id) => ({ id })), '@odata.deltaLink': '/next' });
    const id = url.split('/').at(-2)!;
    fetched.push(id);
    // 第一封一直等到大邮件的预取被中断
    if (id === 'small') await within(stopped.promise);
    if (id !== 'big') return new Response(source(id));
    const first = fetched.filter((x) => x === 'big').length === 1;
    let part = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(c) {
        if (part > 20) return c.close();
        c.enqueue(part++ ? new Uint8Array(MB).fill(97) : head);
        if (first) sent++;
      },
      cancel: () => stopped.resolve(),
    }, { highWaterMark: 0 }));
  });
  await new GraphWorker(account.id)['syncFolder'](account, f);
  assert.deepEqual(fetched, ['small', 'big', 'last', 'big']);
  assert.ok(sent <= 18, `到上限就停，实际收了 ${sent} 段`);
  const rows = await env.db.select().from(messages).where(and(eq(messages.folderId, f.id), isNotNull(messages.remoteId))).orderBy(asc(messages.uid));
  assert.deepEqual(rows.map((m) => [m.remoteId, m.truncated]), [['small', false], ['big', false], ['last', false]]);
  assert.equal(rows[1]!.size, size);
});
