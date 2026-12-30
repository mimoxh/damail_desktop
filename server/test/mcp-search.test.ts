import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { callTool, obtainTokens, setup, type Env } from './helpers.js';

let env: Env;
let archiveId: number;
let homeId: number;
let replyId: number;
const query = 'subject:work-mail';
const attachment = { index: 1, filename: 'memo.txt', contentType: 'text/plain', size: 4 };

before(async () => {
  env = await setup();
  const { db, schema, accounts, messages } = env;
  const m = messages.work;
  const [archive] = await db.insert(schema.folders).values({ accountId: m.accountId, path: 'All Mail', name: 'All Mail' }).returning();
  await db.update(schema.messages).set({
    seen: true, hasAttachments: true, textBody: 'x'.repeat(1999) + '🐈tail',
    attachments: [{ ...attachment, index: 0, inline: true, cid: 'logo' }, { ...attachment, inline: false, cid: null }],
  }).where(eq(schema.messages.id, m.id));
  const copy = { messageId: m.messageId, fromAddress: m.fromAddress, subject: m.subject, threadId: m.threadId, uid: 2 };
  const [archiveCopy, homeCopy, reply] = await db.insert(schema.messages).values([
    { ...copy, accountId: m.accountId, folderId: archive.id, date: new Date('2020-01-02'), seen: true },
    { ...copy, accountId: accounts.home.id, folderId: messages.home.folderId, date: new Date('2020-01-01'), flagged: true },
    { ...copy, accountId: m.accountId, folderId: m.folderId, messageId: '<reply@local.test>', date: new Date('2020-01-03') },
  ]).returning();
  archiveId = archiveCopy.id;
  homeId = homeCopy.id;
  replyId = reply.id;
  const { currentRules } = await import('../src/services/security.js');
  const { fingerprint } = await currentRules();
  await db.insert(schema.messageSecurity).values({ messageId: homeId, verdict: 'dangerous', score: 90, signals: [], version: fingerprint });
});
after(() => env?.close());

async function search(args: Record<string, unknown> = {}, key = env.apiKey.value) {
  const r = await callTool(env, key, 'search_emails', { query, ...args });
  assert.equal(r.status, 200, r.text);
  assert.notEqual(r.json.result?.isError, true, r.text);
  return JSON.parse(r.json.result!.content![0].text);
}

test('dedupe: false returns every copy, fields restrict summaries, and includes are opt-in', async () => {
  const { items } = await search({ dedupe: false });
  assert.equal(items.length, 4);
  assert.equal(items[0].account, env.accounts.work.email);
  assert.equal(items[0].from, env.messages.work.fromAddress);
  for (const key of ['copies', 'accountId', 'attachments', 'text', 'truncated']) assert.ok(!(key in items[0]));
  const { items: slim } = await search({ fields: ['subject'], limit: 1, dedupe: false });
  assert.deepEqual(slim, [{ id: env.messages.work.id, subject: env.messages.work.subject }]);
});

test('dedupe groups copies before paging, keeps distinct messages in one thread and warns about risky copies', async () => {
  const args = { fields: ['id', 'flagged', 'seen'], limit: 1 };
  const first = await search(args);
  assert.deepEqual(first.items, [{
    id: env.messages.work.id, accountId: env.accounts.work.id, folder: 'INBOX', flagged: true, seen: false, risk: 'dangerous',
    copies: [
      { id: archiveId, accountId: env.accounts.work.id, folder: 'All Mail' },
      { id: homeId, accountId: env.accounts.home.id, folder: 'INBOX' },
    ],
  }]);
  assert.ok(first.nextCursor);
  const second = await search({ ...args, cursor: first.nextCursor });
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].id, replyId);
  assert.ok(!('copies' in second.items[0]));
  assert.equal(second.nextCursor, null);
});

test('only matching and authorized copies affect flags, risk and provenance', async () => {
  const { access_token } = await obtainTokens(env, { mailboxes: [env.accounts.work.id] });
  const args = { dedupe: true, fields: ['flagged', 'seen'], limit: 1 };
  const scoped = await search(args, access_token);
  assert.deepEqual(scoped.items, [{
    id: env.messages.work.id, accountId: env.accounts.work.id, folder: 'INBOX', flagged: false, seen: true,
    copies: [{ id: archiveId, accountId: env.accounts.work.id, folder: 'All Mail' }],
  }]);
  const inbox = await search({ ...args, query: query + ' folder:inbox', account_id: env.accounts.work.id });
  assert.ok(!('copies' in inbox.items[0]));
});

test('cached previews preserve attachment indices and avoid splitting emoji at the text cap', async () => {
  const args = { fields: ['id'], limit: 1, dedupe: false };
  const meta = await search({ ...args, include: ['attachments'] });
  assert.deepEqual(meta.items, [{ id: env.messages.work.id, attachments: [attachment], truncated: false }]);
  const preview = await search({ ...args, include: ['text'] });
  assert.deepEqual(preview.items, [{ id: env.messages.work.id, text: 'x'.repeat(1999) + '🐈', truncated: true }]);
});

test('fields and include reject unknown names', async () => {
  for (const args of [{ fields: ['text'] }, { fields: ['__proto__'] }, { include: ['html'] }]) {
    const r = await callTool(env, env.apiKey.value, 'search_emails', { query, ...args });
    assert.equal(r.json.result?.isError, true, r.text);
  }
});
