import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildMailSnapshot,
  computeTotalUnread,
  extractOtpPreview,
  isLocalLauncherLocation,
  nextHistoryState,
  selectSendingAccountId,
  validateServerUrlInput,
} from '../src/bridge-helpers.ts';

describe('isLocalLauncherLocation', () => {
  it('detects strict tauri production and dev launcher origins and rejects spoofed ports', () => {
    assert.equal(isLocalLauncherLocation({ protocol: 'http:', hostname: 'tauri.localhost', port: '' }), true);
    assert.equal(isLocalLauncherLocation({ protocol: 'tauri:', hostname: 'localhost', port: '' }), true);
    assert.equal(isLocalLauncherLocation({ protocol: 'http:', hostname: 'localhost', port: '1420' }), true);
    assert.equal(isLocalLauncherLocation({ protocol: 'http:', hostname: 'tauri.localhost', port: '8787' }), false);
    assert.equal(isLocalLauncherLocation({ protocol: 'http:', hostname: 'localhost', port: '8787' }), false);
    assert.equal(isLocalLauncherLocation({ protocol: 'https:', hostname: 'mail.example.com', port: '' }), false);
  });
});

describe('nextHistoryState', () => {
  it('preserves existing state fields and increments react-router idx', () => {
    assert.deepEqual(nextHistoryState({ idx: 2, key: 'abc', usr: { from: '/' } }), {
      idx: 3,
      key: 'abc',
      usr: { from: '/' },
    });
    assert.deepEqual(nextHistoryState(null), { usr: null, idx: 0 });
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
  it('builds structured snapshot and strips AI codes for dangerous phishing mail', () => {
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
          threadId: 't-phish',
          latestMessageId: 44,
          subject: 'Fake Bank OTP',
          snippet: '您的验证码是 112233',
          from: { name: 'Phish', address: 'evil@spoof.test' },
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

    assert.equal(snap.unreadTotal, 4);
    assert.equal(snap.pendingApprovalTotal, 1);
    assert.equal(snap.unreadItems.length, 2);
    assert.deepEqual(snap.unreadItems[0].aiCodes, ['738291']);
    assert.equal(snap.unreadItems[1].risk, 'dangerous');
    assert.deepEqual(snap.unreadItems[1].aiCodes, []);
    assert.equal(snap.pendingDrafts[0].toSummary, 'Alice');
  });

  it('extracts valid OTP codes and rejects all adversarial false positives', () => {
    assert.equal(extractOtpPreview('您的登录验证码为：492817，请勿泄露'), '492817');
    assert.equal(extractOtpPreview('Your verification code is 849102.'), '849102');
    assert.equal(extractOtpPreview('582913 是您的安全码'), '582913');
    assert.equal(extractOtpPreview('验证码 [A9K204]'), 'A9K204');

    for (const falsePositive of [
      '切勿向陌生人透露验证码，客服热线：95588',
      '验证码服务将于 2026-12-08 维护',
      '安全码政策更新（2026）',
      '验证码邮件背景色 #519204',
      'OTP: #FF5500',
      '验证码服务账单编号：88492019',
      'Order #20261208 total $1999',
      '验证码：2026年12月8日生效',
    ]) {
      assert.equal(extractOtpPreview(falsePositive), null, `expected null for: ${falsePositive}`);
    }
  });
});
