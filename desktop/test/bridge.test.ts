import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildMailSnapshot,
  computeTotalUnread,
  extractOtpPreview,
  isLocalLauncherLocation,
  selectSendingAccountId,
  validateServerUrlInput,
} from '../src/bridge-helpers.ts';

describe('isLocalLauncherLocation', () => {
  it('detects tauri production and dev launcher origins', () => {
    assert.equal(isLocalLauncherLocation({ protocol: 'http:', hostname: 'tauri.localhost' }), true);
    assert.equal(isLocalLauncherLocation({ protocol: 'tauri:', hostname: 'localhost' }), true);
    assert.equal(isLocalLauncherLocation({ protocol: 'http:', hostname: 'localhost', port: '1420' }), true);
    assert.equal(isLocalLauncherLocation({ protocol: 'http:', hostname: 'localhost', port: '8787' }), false);
    assert.equal(isLocalLauncherLocation({ protocol: 'https:', hostname: 'mail.example.com' }), false);
  });
});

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

  it('rejects dangerous schemes and credentials', () => {
    for (const bad of [
      '',
      'javascript:alert(1)',
      'file:///C:/Windows/win.ini',
      'data:text/html,hi',
      'http://user:pass@mail.example.com',
      'https://mail.example.com/bad path',
    ]) {
      const res = validateServerUrlInput(bad);
      assert.equal(res.ok, false, `expected failure for ${bad}`);
    }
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

describe('buildMailSnapshot & extractOtpPreview', () => {
  it('builds structured snapshot for unread threads and pending drafts', () => {
    const snap = buildMailSnapshot({
      serverKey: 'https://mail.example.com',
      accounts: [{ id: 2, name: 'Work', email: 'work@example.com', enabled: true, inboxUnread: 4, messageCount: 50 }],
      stats: { inboxUnreadTotal: 4 },
      unreadThreads: [
        {
          threadId: 't-1',
          latestMessageId: 42,
          subject: 'GitHub login code',
          snippet: 'Your verification code is 738291',
          from: { name: 'GitHub', address: 'noreply@github.com' },
          unread: true,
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
      aiCodesByMessageId: new Map([[42, ['738291']]]),
    });

    assert.equal(snap.unreadTotal, 4);
    assert.equal(snap.pendingApprovalTotal, 1);
    assert.equal(snap.unreadItems.length, 1);
    assert.deepEqual(snap.unreadItems[0].aiCodes, ['738291']);
    assert.equal(snap.pendingDrafts[0].toSummary, 'Alice');
  });

  it('extracts high-confidence bilingual OTP codes and ignores regular numbers', () => {
    assert.equal(extractOtpPreview('您的登录验证码为：492817，请勿泄露'), '492817');
    assert.equal(extractOtpPreview('Your verification code is 849102'), '849102');
    assert.equal(extractOtpPreview('Order #20261208 total $1999'), null);
  });
});
