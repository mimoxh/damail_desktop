import type { Messages } from '../i18n';

type Permission = NotificationPermission | 'insecure' | 'unsupported';

export function desktopPermission(): Permission {
  if (!window.isSecureContext) return 'insecure';
  if (typeof Notification !== 'function' || typeof Notification.requestPermission !== 'function') return 'unsupported';
  return Notification.permission;
}

type InboxBatch = {
  count: number;
  messages: { id: number; threadId: string; sender: string; subject: string }[];
};

type Labels = Pick<Messages, 'appearance' | 'reader'>;

export function desktopContent(batch: InboxBatch, t: Labels) {
  const { count, messages } = batch;
  const first = messages[0];
  if (!first || !Number.isSafeInteger(count) || count < 1) return;
  const sender = (message: InboxBatch['messages'][number]) => message.sender.trim() || t.reader.unknownSender;
  const inbox = '/mail?view=inbox';
  return count === 1
    ? { title: sender(first), body: first.subject.trim() || t.reader.noSubject, url: `${inbox}&thread=${encodeURIComponent(first.threadId)}` }
    : { title: t.appearance.newMessages(count), body: [...new Set(messages.map(sender))].join(t.appearance.senderSeparator), url: inbox };
}

export const desktopKey = (userId: number) => `damail.desktopNotifications:${userId}`;
const focusKey = (userId: number) => `damail.foreground:${userId}`;
const focused = () => document.visibilityState === 'visible' && document.hasFocus();

/** 前台窗口持有共享锁，后台标签页收到 SSE 时也能判断是否需要静默。窗口关闭时浏览器自动释放锁。 */
export function trackForeground(userId: number) {
  if (!navigator.locks) return;
  let release: (() => void) | undefined;
  const update = () => {
    release?.();
    if (!focused()) return;
    const blurred = new Promise<void>((resolve) => (release = resolve));
    void navigator.locks.request(focusKey(userId), { mode: 'shared' }, () => blurred).catch(() => {});
  };
  update();
  window.addEventListener('focus', update);
  window.addEventListener('blur', update);
  document.addEventListener('visibilitychange', update);
  return () => {
    release?.();
    window.removeEventListener('focus', update);
    window.removeEventListener('blur', update);
    document.removeEventListener('visibilitychange', update);
  };
}

/** 同一批可能先后到达多个窗口，只记最近的邮件 ID，不保存邮件内容。 */
export async function notifyInbox(userId: number, signal: AbortSignal, data: string, t: Labels, navigate: (url: string) => void) {
  try {
    if (signal.aborted || desktopPermission() !== 'granted') return;
    const { inbox } = JSON.parse(data) as { inbox?: InboxBatch };
    if (!inbox) return;
    const content = desktopContent(inbox, t);
    if (!content) return;
    const id = inbox.messages[0].id;
    const recentKey = `${desktopKey(userId)}.recent`;
    const foreground = focused();
    const show = async () => {
      if (signal.aborted) return;
      const recent: number[] = JSON.parse(localStorage.getItem(recentKey) ?? '[]');
      if (recent.includes(id)) return;
      localStorage.setItem(recentKey, JSON.stringify([id, ...recent.slice(0, 63)]));
      if (foreground || focused() || (await navigator.locks?.query())?.held?.some((lock) => lock.name === focusKey(userId))) return;
      if (signal.aborted) return;
      const options = { body: content.body, tag: `damail-inbox:${userId}`, renotify: true, icon: '/icons/icon-192.png' };
      const notification = new Notification(content.title, options);
      const close = () => notification.close();
      signal.addEventListener('abort', close, { once: true });
      notification.onclose = () => signal.removeEventListener('abort', close);
      notification.onclick = () => {
        if (signal.aborted) return;
        window.focus();
        navigate(content.url);
        notification.close();
      };
    };
    if (navigator.locks) await navigator.locks.request(recentKey, show);
    else {
      // 旧浏览器优先让前台标签页登记，后台错开读写；相同 tag 也会替换已有通知。
      if (!foreground) await new Promise((resolve) => setTimeout(resolve, 200 + Math.random() * 200));
      await show();
    }
  } catch {
    // 部分浏览器只支持后台推送，或禁用了本地存储。通知失败不影响邮件列表刷新。
  }
}
