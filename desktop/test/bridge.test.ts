import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildMailSnapshot,
  computeTotalUnread,
  evaluateSnapshotFetchResponses,
  isInsecureRemoteHttpUrl,
  isLoopbackHost,
  selectSendingAccountId,
  SERVER_URL_PLACEHOLDER,
  validateServerUrlInput,
} from '../src/bridge-helpers.ts';

describe('validateServerUrlInput', () => {
  it('normalizes valid http(s) and bare host:port URLs', () => {
    assert.deepEqual(validateServerUrlInput('https://mail.example.com///'), {
      ok: true,
      url: 'https://mail.example.com',
    });
    assert.deepEqual(validateServerUrlInput('192.168.1.20:8787/'), {
      ok: true,
      url: 'http://192.168.1.20:8787',
    });
  });

  it('rejects dangerous schemes and credentials with localized zh-CN and en-US errors', () => {
    for (const bad of [
      '',
      'javascript:alert(1)',
      'file:///C:/Windows/win.ini',
      'data:text/html,hi',
      'http://user:pass@mail.example.com',
      'https://mail.example.com/bad path',
    ]) {
      const zhRes = validateServerUrlInput(bad, true);
      assert.equal(zhRes.ok, false, `expected zh failure for ${bad}`);
      const enRes = validateServerUrlInput(bad, false);
      assert.equal(enRes.ok, false, `expected en failure for ${bad}`);
      if (!enRes.ok) {
        assert.equal(
          /[\u4e00-\u9fff]/.test(enRes.error),
          false,
          `English error must not contain CJK characters: ${enRes.error}`,
        );
      }
    }
  });

  it('flags plaintext http:// on non-loopback remote hosts while allowing loopback and https://', () => {
    assert.equal(SERVER_URL_PLACEHOLDER, 'https://mail.example.com');
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('192.168.1.20'), false);

    assert.equal(isInsecureRemoteHttpUrl('http://192.168.1.20:8787'), true);
    assert.equal(isInsecureRemoteHttpUrl('http://mail.example.com'), true);
    assert.equal(isInsecureRemoteHttpUrl('https://mail.example.com'), false);
    assert.equal(isInsecureRemoteHttpUrl('http://127.0.0.1:8787'), false);
    assert.equal(isInsecureRemoteHttpUrl('http://localhost:8787'), false);
  });
});

describe('selectSendingAccountId & computeTotalUnread', () => {
  const accounts = [
    { id: 1, name: 'Disabled', email: 'old@example.com', enabled: false, inboxUnread: 3, messageCount: 10 },
    { id: 2, name: 'Work', email: 'work@example.com', enabled: true, inboxUnread: 5, messageCount: 40 },
    { id: 3, name: 'Personal', email: 'me@example.com', enabled: true, inboxUnread: 2, messageCount: 20 },
  ];

  it('prefers URL account param when enabled, otherwise first enabled account', () => {
    assert.equal(selectSendingAccountId(accounts, new URLSearchParams('account=3')), 3);
    assert.equal(selectSendingAccountId(accounts, new URLSearchParams('account=1')), 2);
    assert.equal(selectSendingAccountId(accounts), 2);
    assert.equal(selectSendingAccountId([]), null);
  });

  it('computes unread totals from stats or accounts fallback', () => {
    assert.equal(computeTotalUnread(accounts, { inboxUnreadTotal: 9 }), 9);
    assert.equal(computeTotalUnread(accounts, null), 10);
  });
});

describe('evaluateSnapshotFetchResponses (m-12)', () => {
  const ok = { ok: true, status: 200, data: {}, networkError: false };

  it('returns ok only when every core response succeeded with non-null data', () => {
    assert.equal(evaluateSnapshotFetchResponses([ok, ok, ok, ok, ok]), 'ok');
  });

  it('returns unauthorized whenever any core or extra response has status 401', () => {
    assert.equal(
      evaluateSnapshotFetchResponses([
        ok,
        { ok: false, status: 500, data: null, networkError: false },
        { ok: false, status: 401, data: null, networkError: false },
      ]),
      'unauthorized',
    );
    assert.equal(
      evaluateSnapshotFetchResponses([ok, ok], [{ ok: false, status: 401, data: null, networkError: false }]),
      'unauthorized',
    );
  });

  it('returns network_error on any single core 5xx or transport failure instead of building fake zeros', () => {
    assert.equal(
      evaluateSnapshotFetchResponses([ok, ok, { ok: false, status: 0, data: null, networkError: true }, ok, ok]),
      'network_error',
    );
    assert.equal(
      evaluateSnapshotFetchResponses([ok, { ok: false, status: 503, data: null, networkError: false }, ok]),
      'network_error',
    );
  });

  it('returns skip on non-5xx non-401 core failure so partial snapshots are never submitted', () => {
    assert.equal(
      evaluateSnapshotFetchResponses([ok, { ok: false, status: 400, data: null, networkError: false }, ok]),
      'skip',
    );
    assert.equal(
      evaluateSnapshotFetchResponses([ok, { ok: true, status: 200, data: null, networkError: false }]),
      'skip',
    );
  });
});

describe('buildMailSnapshot', () => {
  it('builds structured snapshot, carries receivedAtMs & locale, and strips AI codes for dangerous phishing mail', () => {
    const snap = buildMailSnapshot({
      serverKey: 'https://mail.example.com',
      locale: 'en',
      accounts: [{ id: 2, name: 'Work', email: 'work@example.com', enabled: true, inboxUnread: 4, messageCount: 50 }],
      stats: { inboxUnreadTotal: 4 },
      unreadThreads: [
        {
          threadId: 't-1',
          latestMessageId: 42,
          subject: 'GitHub login code',
          snippet: 'Your verification code is 738291',
          from: { name: 'GitHub', address: 'noreply@github.com' },
          lastDate: '2026-12-09T10:00:00.000Z',
          unread: true,
          insight: { category: 'verification', priority: 'normal', needsReply: false, hasCode: true },
        },
        {
          threadId: 't-phish',
          latestMessageId: 44,
          subject: '',
          snippet: '您的验证码是 112233',
          from: { name: null, address: null },
          lastDate: '2026-12-09T10:05:00.000Z',
          unread: true,
          risk: 'dangerous',
          insight: { category: 'verification', priority: 'normal', needsReply: false, hasCode: true },
        },
        {
          threadId: 't-2',
          latestMessageId: 43,
          subject: 'Already read',
          snippet: 'ignore',
          from: { name: 'Bob', address: 'bob@example.com' },
          unread: false,
          insight: null,
        },
      ],
      pendingDrafts: [
        {
          id: 7,
          subject: 'Agent draft',
          status: 'pending',
          source: 'mcp',
          note: 'Claude Code drafted',
          to: [{ name: 'Alice', address: 'alice@example.com' }],
        },
      ],
      aiCodesByMessageId: new Map([
        [42, ['738291']],
        [44, ['112233']],
      ]),
    });

    assert.equal(snap.locale, 'en');
    assert.equal(snap.unreadTotal, 4);
    assert.equal(snap.pendingApprovalTotal, 1);
    assert.equal(snap.unreadItems.length, 2);
    assert.deepEqual(snap.unreadItems[0].aiCodes, ['738291']);
    assert.equal(snap.unreadItems[0].receivedAtMs, Date.parse('2026-12-09T10:00:00.000Z'));
    assert.equal(snap.unreadItems[1].risk, 'dangerous');
    assert.deepEqual(snap.unreadItems[1].aiCodes, []);
    assert.equal(snap.unreadItems[1].from, '(Unknown sender)');
    assert.equal(snap.unreadItems[1].subject, '(No subject)');
    assert.equal(snap.pendingDrafts[0].toSummary, 'Alice');
    assert.equal(snap.accountStatuses.length, 1);
    assert.equal(snap.accountStatuses[0].status, 'idle');
  });

  it('populates account metadata, failed drafts, due follow-ups, and account error status', () => {
    const snap = buildMailSnapshot({
      serverKey: 'https://mail.example.com',
      accounts: [
        {
          id: 2,
          name: '腾讯企业邮',
          email: 'work@example.com',
          enabled: true,
          status: 'error',
          lastError: 'IMAP authentication failed',
          inboxUnread: 2,
          messageCount: 50,
        },
      ],
      stats: { inboxUnreadTotal: 2, followUpsDue: 1 },
      unreadThreads: [
        {
          threadId: 't-high',
          latestMessageId: 101,
          subject: 'Production Alert',
          snippet: 'Please confirm ASAP',
          from: { name: 'Ops', address: 'ops@example.com' },
          unread: true,
          accountIds: [2],
          copyThreadIds: ['t-copy'],
          insight: { category: 'work', priority: 'high', needsReply: true, hasCode: false },
        },
      ],
      pendingDrafts: [],
      failedDrafts: [
        {
          id: 55,
          accountId: 2,
          accountEmail: 'work@example.com',
          subject: 'Contract',
          status: 'failed',
          source: 'web',
          note: null,
          error: 'SMTP 550 rejected',
          updatedAt: '2026-12-08T10:00:00Z',
          to: [{ name: 'Client', address: 'client@corp.com' }],
        },
      ],
      waitingThreads: [
        {
          threadId: 't-wait-1',
          latestMessageId: 202,
          subject: 'Q4 Quote',
          snippet: 'Waiting reply',
          from: { name: 'Me', address: 'work@example.com' },
          unread: false,
          accountIds: [2],
          insight: null,
          waiting: {
            messageId: 202,
            to: { name: 'Bob', address: 'bob@corp.com' },
            sentAt: '2026-12-06T08:00:00Z',
            baselineHours: 24,
            followUp: { id: 88, status: 'due', dueAt: '2026-12-08T08:00:00Z' },
          },
        },
        {
          threadId: 't-wait-open',
          latestMessageId: 203,
          subject: 'Not yet due',
          snippet: 'Still open',
          from: { name: 'Me', address: 'work@example.com' },
          unread: false,
          accountIds: [2],
          insight: null,
          waiting: {
            messageId: 203,
            to: { name: 'Carol', address: 'carol@corp.com' },
            sentAt: '2026-12-08T08:00:00Z',
            baselineHours: null,
            followUp: { id: 89, status: 'open', dueAt: '2026-12-10T08:00:00Z' },
          },
        },
      ],
      aiCodesByMessageId: new Map(),
    });

    assert.equal(snap.unreadItems[0].accountName, '腾讯企业邮');
    assert.equal(snap.unreadItems[0].accountEmail, 'work@example.com');
    assert.deepEqual(snap.unreadItems[0].accountIds, [2]);
    assert.deepEqual(snap.unreadItems[0].copyThreadIds, ['t-copy']);
    assert.equal(snap.unreadItems[0].priority, 'high');
    assert.equal(snap.unreadItems[0].needsReply, true);
    assert.equal(snap.failedDrafts.length, 1);
    assert.equal(snap.failedDrafts[0].error, 'SMTP 550 rejected');
    assert.equal(snap.dueFollowups.length, 1);
    assert.equal(snap.dueFollowups[0].followupId, 88);
    assert.equal(snap.dueFollowups[0].toSummary, 'Bob');
    assert.equal(snap.accountStatuses[0].status, 'error');
    assert.equal(snap.accountStatuses[0].lastError, 'IMAP authentication failed');
  });

  it('respects v0.6.0 replyDismissed suppression and draft fromAddress sending alias', () => {
    const snap = buildMailSnapshot({
      serverKey: 'https://mail.example.com',
      locale: 'en',
      accounts: [{ id: 2, name: 'Work', email: 'work@example.com', enabled: true, inboxUnread: 1, messageCount: 10 }],
      stats: { inboxUnreadTotal: 1 },
      unreadThreads: [
        {
          threadId: 't-dismissed',
          latestMessageId: 301,
          subject: 'FYI only',
          snippet: 'No reply needed',
          from: { name: 'Team', address: 'team@example.com' },
          unread: true,
          accountIds: [2],
          insight: { category: 'work', priority: 'normal', needsReply: true, replyDismissed: true, hasCode: false },
        },
      ],
      pendingDrafts: [
        {
          id: 91,
          accountId: 2,
          fromAddress: 'support@example.com',
          accountEmail: 'work@example.com',
          subject: 'Reply via alias',
          status: 'pending',
          source: 'mcp',
          note: null,
          to: [{ address: 'user@customer.test' }],
        },
      ],
      failedDrafts: [
        {
          id: 92,
          accountId: 2,
          fromAddress: 'billing@example.com',
          accountEmail: 'work@example.com',
          subject: 'Invoice',
          status: 'failed',
          source: 'web',
          note: null,
          error: 'SMTP 550',
          to: [{ address: 'ap@customer.test' }],
        },
      ],
      aiCodesByMessageId: new Map(),
    });

    assert.equal(snap.unreadItems[0].needsReply, false);
    assert.equal(snap.pendingDrafts[0].accountEmail, 'support@example.com');
    assert.equal(snap.failedDrafts[0].accountEmail, 'billing@example.com');
  });
});
