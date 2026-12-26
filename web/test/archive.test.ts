import assert from 'node:assert/strict';
import { test } from 'node:test';
import { archiveSources, archiveSyncPatch } from '../src/lib/folderTree.ts';

const folder = (accountId: number, path: string, specialUse: string | null, on: { syncEnabled?: boolean; syncArchived?: boolean } = {}) => ({
  accountId, path, specialUse, syncEnabled: false, syncArchived: false, ...on,
});
const account = (id: number, enabled = true) => ({ id, enabled });
const summary = (list: ReturnType<typeof archiveSources>) => list.map((s) => [s.account.id, (s.folder as { path: string }).path, s.gmail, s.synced]);

test('有归档文件夹的邮箱用归档文件夹，Gmail 用「所有邮件」，没有归档的和停用的不算', () => {
  const folders = [
    folder(1, 'INBOX', '\\Inbox', { syncEnabled: true }), folder(1, 'Archive', '\\Archive'),
    folder(2, '[Gmail]/所有邮件', '\\All'), folder(2, '存档', null, { syncEnabled: true }),
    folder(3, 'INBOX', '\\Inbox', { syncEnabled: true }),
    folder(4, 'Archive', '\\Archive'),
    folder(5, 'All', '\\All'),
  ];
  assert.deepEqual(summary(archiveSources([account(1), account(2), account(3), account(4, false), account(5)], folders)), [
    [1, 'Archive', false, false],
    [2, '[Gmail]/所有邮件', true, false],
  ]);
});

test('Gmail 只同步归档邮件或同步整个「所有邮件」都算已开启', () => {
  const synced = (on: object) => archiveSources([account(1)], [folder(1, '[Google Mail]/All Mail', '\\All', on)])[0]!.synced;
  assert.equal(synced({ syncArchived: true }), true);
  assert.equal(synced({ syncEnabled: true }), true);
  assert.equal(synced({}), false);
  assert.deepEqual(archiveSyncPatch({ gmail: true }), { syncArchived: true });
  assert.deepEqual(archiveSyncPatch({ gmail: false }), { syncEnabled: true });
});
