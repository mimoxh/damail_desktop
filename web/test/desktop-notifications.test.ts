import assert from 'node:assert/strict';
import { test } from 'node:test';
import appearance from '../src/i18n/messages/appearance.ts';
import reader from '../src/i18n/messages/reader.ts';
import { desktopKey, desktopContent, desktopPermission, notifyInbox } from '../src/lib/desktopNotifications.ts';

const en = { appearance: appearance.en, reader: reader.en };
const zh = { appearance: appearance.zh, reader: reader.zh };
const mail = { id: 1, threadId: 'gm:1:a&b', sender: 'Alice', subject: 'Hello' };

test('单封显示发件人和主题，跳转会话时编码参数，缺失字段用当前语言补齐', () => {
  const url = '/mail?view=inbox&thread=gm%3A1%3Aa%26b';
  assert.deepEqual(desktopContent({ count: 1, messages: [mail] }, en), { title: 'Alice', body: 'Hello', url });
  assert.deepEqual(desktopContent({ count: 1, messages: [{ ...mail, sender: '', subject: '  ' }] }, zh), {
    title: zh.reader.unknownSender, body: zh.reader.noSubject, url,
  });
});

test('批量提醒按总数显示，去重发件人，跳转收件箱', () => {
  const batch = { count: 12, messages: [mail, { ...mail, id: 2 }, { ...mail, id: 3, sender: 'Bob' }] };
  assert.deepEqual(desktopContent(batch, en), { title: '12 new messages', body: 'Alice, Bob', url: '/mail?view=inbox' });
  assert.deepEqual(desktopContent(batch, zh), { title: '收到 12 封新邮件', body: 'Alice、Bob', url: '/mail?view=inbox' });
  assert.equal(desktopContent({ count: 0, messages: [] }, en), undefined);
});

test('不安全上下文和缺少 Notification 时安全退出', async () => {
  globalThis.window = { isSecureContext: false };
  assert.equal(desktopPermission(), 'insecure');
  window.isSecureContext = true;
  assert.equal(desktopPermission(), 'unsupported');
  await notifyInbox(1, new AbortController().signal, '{}', en, assert.fail);
});

test('前台和重复事件静默，后台单击通知聚焦并打开会话', async () => {
  let active = true;
  let otherTabActive = false;
  let url = '';
  const shown = [];
  const storage = new Map();
  globalThis.window = { isSecureContext: true, focus: () => (active = true) };
  globalThis.document = { visibilityState: 'visible', hasFocus: () => active };
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) }, configurable: true });
  Object.defineProperty(navigator, 'locks', {
    value: {
      request: (_, fn) => fn(),
      query: async () => ({ held: otherTabActive ? [{ name: 'damail.foreground:1' }] : [] }),
    },
    configurable: true,
  });
  globalThis.Notification = class {
    static permission = 'granted';
    static requestPermission() {}
    constructor(title, options) {
      this.tag = options.tag;
      this.renotify = options.renotify;
      shown.push(this);
    }
    close() { this.closed = true; }
  };
  const session = new AbortController();
  const receive = (id, user = 1) => notifyInbox(user, session.signal, JSON.stringify({ inbox: { count: 1, messages: [{ ...mail, id }] } }), en, (to) => (url = to));
  await receive(1);
  active = false;
  await receive(1);
  otherTabActive = true;
  await receive(3);
  otherTabActive = false;
  Notification.permission = 'denied';
  await receive(4);
  Notification.permission = 'granted';
  await notifyInbox(1, new AbortController().signal, '{}', en, assert.fail);
  assert.equal(shown.length, 0);
  await Promise.all([receive(2), receive(2)]);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].tag, 'damail-inbox:1');
  assert.equal(shown[0].renotify, true);
  assert.notEqual(desktopKey(1), desktopKey(2));
  otherTabActive = true;
  await receive(2, 2);
  assert.equal(shown[1].tag, 'damail-inbox:2');
  otherTabActive = false;
  shown[0].onclick();
  assert.equal(active, true);
  assert.equal(shown[0].closed, true);
  assert.equal(url, '/mail?view=inbox&thread=gm%3A1%3Aa%26b');
  active = false;
  const pending = receive(5);
  session.abort();
  await pending;
  assert.equal(shown.length, 2);
  assert.equal(shown[1].closed, true);
});
