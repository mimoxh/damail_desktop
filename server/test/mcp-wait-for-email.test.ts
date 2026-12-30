import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { bus } from '../src/lib/events.js';
import { callTool, mcp, obtainTokens, setup, type Env } from './helpers.js';

let env: Env;
before(async () => { env = await setup(); });
after(() => env?.close());

const since = '2000-01-01T00:00:00+08:00';
const call = (args: Record<string, unknown>, key = env.apiKey.value) =>
  callTool(env, key, 'wait_for_email', { account_id: env.accounts.work.id, after: since, timeout_seconds: 0, ...args });

function result(r: Awaited<ReturnType<typeof call>>) {
  assert.equal(r.status, 200, r.text);
  assert.notEqual(r.json.result?.isError, true, r.text);
  const data = JSON.parse(r.json.result!.content![0].text);
  assert.deepEqual((r.json.result as { structuredContent?: unknown }).structuredContent, data);
  return data;
}

test('read-only OAuth checks the local inbox immediately and respects the mailbox grant', async () => {
  const { access_token } = await obtainTokens(env, { scope: 'mail:read', mailboxes: [env.accounts.work.id] });
  const tools = (await mcp(env, access_token!, 'tools/list')).json.result!.tools!;
  assert.deepEqual(tools.find((t) => t.name === 'wait_for_email')?._meta?.securitySchemes, [{ type: 'oauth2', scopes: ['mail:read'] }]);
  const m = env.messages.work;
  const match = result(await call({ after: m.date.toISOString(), from: 'SENDER@example.com', subject_contains: 'WORK-', rfc_message_id: m.messageId }, access_token));
  assert.equal(match.message_id, m.id);
  assert.equal(match.matched, true);
  assert.ok(match.waited_ms >= 0);
  assert.equal(match.last_sync_at, null);
  assert.ok(!('body' in match));
  const denied = await call({ account_id: env.accounts.home.id }, access_token);
  assert.equal(denied.json.result?.isError, true);
  const missing = await call({ account_id: 2147483647 });
  assert.equal(missing.json.result?.content?.[0]?.text, denied.json.result?.content?.[0]?.text);
});

test('sender and Message-ID are exact, subject is literal, and older or non-inbox copies do not match', async () => {
  const { db, schema, accounts, messages } = env;
  const accountId = accounts.work.id;
  const [sent] = await db.insert(schema.folders).values({ accountId, path: 'Sent', name: 'Sent', specialUse: '\\Sent' }).returning();
  await db.insert(schema.messages).values({
    accountId, folderId: sent.id, uid: 1, threadId: 'sent', subject: 'sent-only', date: new Date(),
  });
  for (const filter of [
    { subject_contains: 'sent-only' }, { subject_contains: 'home-mail' }, { from: 'ender@example.com' },
    { subject_contains: 'work%mail' }, { subject_contains: 'work_mail' }, { rfc_message_id: '<different@local.test>' },
    { after: new Date(messages.work.date.getTime() + 1000).toISOString() },
  ]) {
    const r = result(await call(filter));
    assert.equal(r.matched, false, JSON.stringify(filter));
    assert.equal(r.message_id, null);
  }
});

test('after is compared to the second, because Date headers carry no fraction', async () => {
  const { accountId, folderId } = env.messages.work;
  const [m] = await env.db.insert(env.schema.messages).values({
    accountId, folderId, uid: 3, threadId: 'same-second', subject: 'same-second', date: new Date('2026-03-01T10:00:00Z'),
  }).returning();
  const filter = { subject_contains: 'same-second' };
  assert.equal(result(await call({ ...filter, after: '2026-03-01T10:00:00.900Z' })).message_id, m.id);
  assert.equal(result(await call({ ...filter, after: '2026-03-01T10:00:01Z' })).matched, false);
});

test('an unmarked INBOX is an IMAP inbox but not a Graph inbox', async () => {
  const { db, schema, messages } = env;
  const { folderId, accountId } = messages.home;
  await db.update(schema.folders).set({ specialUse: null }).where(eq(schema.folders.id, folderId));
  const opts = { account_id: accountId, subject_contains: 'home-mail' };
  assert.equal(result(await call(opts)).message_id, messages.home.id);
  await db.update(schema.accounts).set({ protocol: 'graph' }).where(eq(schema.accounts.id, accountId));
  assert.equal(result(await call(opts)).matched, false);
  await db.update(schema.folders).set({ specialUse: '\\Inbox' }).where(eq(schema.folders.id, folderId));
  assert.equal(result(await call(opts)).message_id, messages.home.id);
});

test('waits for a matching sync event, including messages outside the preview, and releases the listener', async () => {
  const count = bus.listenerCount('event');
  const pending = call({ subject_contains: 'invoice_100%', timeout_seconds: 5 });
  for (let i = 0; i < 200 && bus.listenerCount('event') === count; i++) await delay(10);
  assert.equal(bus.listenerCount('event'), count + 1);
  const { accountId, folderId } = env.messages.work;
  const event = { type: 'messages.new' as const, accountId, folderId, count: 4 };
  bus.publish({ ...event, accountId: env.accounts.home.id });
  bus.publish(event);
  const [m] = await env.db.insert(env.schema.messages).values({
    accountId, folderId, threadId: 'invoice', uid: 2, date: new Date(), subject: 'Invoice_100% received',
  }).returning();
  bus.publish(event);
  const r = result(await pending);
  assert.equal(r.message_id, m.id);
  assert.ok(r.waited_ms < 4500);
  assert.equal(bus.listenerCount('event'), count);
});

test('timeout reports the sync watermark, cleans up, and can be retried with the same filters', async () => {
  const count = bus.listenerCount('event');
  const stamp = new Date('2026-01-02T12:00:00Z');
  await env.db.update(env.schema.accounts).set({ lastSyncAt: stamp }).where(eq(env.schema.accounts.id, env.accounts.work.id));
  const r = result(await call({ subject_contains: 'not-here', timeout_seconds: 1 }));
  assert.equal(r.matched, false);
  assert.equal(r.last_sync_at, stamp.toISOString());
  assert.ok(r.waited_ms >= 900);
  assert.equal(bus.listenerCount('event'), count);
  assert.equal(result(await call({ subject_contains: 'not-here' })).matched, false);
});

test('invalid time bounds and empty filters are rejected before waiting', async () => {
  for (const args of [{ after: '2026-01-01' }, { timeout_seconds: -1 }, { timeout_seconds: 31 }, { from: ' ' }, { subject_contains: '' }]) {
    const res = await call(args);
    assert.equal(res.json.result?.isError, true, res.text);
  }
});

test('get_draft exposes the RFC Message-ID on sent mail for a precise inbox check', async () => {
  const id = env.drafts.key.id;
  const { drafts } = env.schema;
  const sentMessageId = env.messages.work.messageId;
  await env.db.update(drafts).set({ status: 'sent', sentMessageId }).where(eq(drafts.id, id));
  const reply = await callTool(env, env.apiKey.value, 'get_draft', { id });
  const draft = JSON.parse(reply.json.result!.content![0].text);
  assert.equal(draft.rfcMessageId, sentMessageId);
  assert.equal(result(await call({ rfc_message_id: draft.rfcMessageId })).message_id, env.messages.work.id);
});

test('aborting a wait releases its subscription and per-caller slot', async () => {
  const { waitForEmail } = await import('../src/services/wait-for-email.js');
  const scope = { accountIds: [env.accounts.work.id] };
  const opts = { account_id: env.accounts.work.id, after: since, subject_contains: 'not-here' };
  const count = bus.listenerCount('event');
  const controller = new AbortController();
  const pending = Array.from({ length: 4 }, () => waitForEmail(scope, opts, controller.signal));
  assert.equal(bus.listenerCount('event'), count + 4);
  await assert.rejects(waitForEmail(scope, opts, controller.signal), { status: 429 });
  controller.abort();
  await Promise.all(pending.map((p) => assert.rejects(p, { name: 'AbortError' })));
  assert.equal(bus.listenerCount('event'), count);
  await waitForEmail(scope, { ...opts, timeout_seconds: 0 }, new AbortController().signal);
});
