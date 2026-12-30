/**
 * 等回复：还没发出的草稿不算在等对方回复，发出去的邮件不受后来的草稿影响。
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setup, type Env } from './helpers.js';

let env: Env;
let findWaiting: typeof import('../src/services/followups.js').findWaiting;
const folders: Record<'sent' | 'drafts' | 'all', number> = { sent: 0, drafts: 0, all: 0 };
let uid = 100;

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

async function add(folder: keyof typeof folders | 'inbox', id: string, days: number, extra: Partial<typeof env.schema.messages.$inferInsert> = {}) {
  const [m] = await env.db
    .insert(env.schema.messages)
    .values({
      accountId: env.accounts.work.id,
      folderId: folder === 'inbox' ? env.messages.work.folderId : folders[folder],
      uid: uid++,
      threadId: 'talk',
      messageId: `<${id}@local.test>`,
      subject: '合同',
      snippet: '请确认',
      fromAddress: 'work@local.test',
      to: [{ address: 'client@example.com' }],
      date: daysAgo(days),
      ...extra,
    })
    .returning();
  return m!.id;
}
const waiting = async () => (await findWaiting({ accountIds: null })).map((w) => w.latestId);

before(async () => {
  env = await setup();
  ({ findWaiting } = await import('../src/services/followups.js'));
  const defs = { sent: ['Sent', '\\Sent'], drafts: ['Drafts', '\\Drafts'], all: ['[Gmail]/All Mail', '\\All'] } as const;
  for (const [k, [path, specialUse]] of Object.entries(defs))
    folders[k as keyof typeof folders] = (
      await env.db.insert(env.schema.folders).values({ accountId: env.accounts.work.id, path, name: path, specialUse, syncEnabled: true }).returning()
    )[0]!.id;
});

after(async () => {
  await env?.close();
});

beforeEach(async () => {
  await env.db.delete(env.schema.messages);
});

describe('草稿和等回复', () => {
  test('没发出的新邮件不算，Gmail「所有邮件」里的副本也不算', async () => {
    await add('drafts', 'draft', 3);
    assert.deepEqual(await waiting(), []);
    await add('all', 'draft', 3);
    assert.deepEqual(await waiting(), []);
  });

  test('已发送之后又写了草稿：仍然在等，列出的是发出的那封', async () => {
    const sent = await add('sent', 'sent', 4);
    await add('drafts', 'reply-draft', 3, { inReplyTo: '<sent@local.test>' });
    await add('all', 'reply-draft', 3, { inReplyTo: '<sent@local.test>' });
    assert.deepEqual(await waiting(), [sent]);
  });

  test('给来信写了回复草稿没发：不算在等对方', async () => {
    await add('inbox', 'incoming', 5, { fromAddress: 'client@example.com', to: [{ address: 'work@local.test' }] });
    await add('drafts', 'answer', 3, { inReplyTo: '<incoming@local.test>' });
    assert.deepEqual(await waiting(), []);
  });

  test('发出后草稿箱里还留着同一封：已发送的那封照常算', async () => {
    const sent = await add('sent', 'same', 3);
    await add('drafts', 'same', 3);
    await add('all', 'same', 3);
    assert.deepEqual(await waiting(), [sent]);
  });

  test('Gmail 发出的邮件在「所有邮件」里也有一份：只列一次', async () => {
    await add('sent', 'gmail', 3);
    await add('all', 'gmail', 3);
    assert.equal((await waiting()).length, 1);
  });
});
