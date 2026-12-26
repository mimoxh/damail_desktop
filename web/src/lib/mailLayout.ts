import type { MailLayout, ThreadSummary } from '../api';

export type MailRow = ThreadSummary & { rowId: string };

/** 逐封模式下，同一会话里的每封邮件必须能独立选中、打开和操作。 */
export function mailRowId(row: Pick<ThreadSummary, 'threadId' | 'latestMessageId'>, layout: MailLayout) {
  return layout === 'list' ? String(row.latestMessageId) : row.threadId;
}

/** 从通知、报告打开的会话链接始终看完整会话。返回列表后恢复账号偏好。 */
export function mailSelection(params: URLSearchParams, preferred: MailLayout, threadOnly: boolean) {
  const raw = params.get('message');
  const valid = raw !== null && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw));
  // 损坏的单封链接不能退化为打开整串并自动标为已读。
  const threadId = raw !== null && !valid ? null : params.get('thread') || null;
  const messageId = !threadOnly && threadId && valid ? Number(raw) : undefined;
  const layout: MailLayout = threadOnly ? 'thread' : threadId ? (messageId ? 'list' : 'thread') : preferred;
  return { layout, threadId, messageId, selected: messageId ? String(messageId) : threadId };
}

export function selectMail(params: URLSearchParams, threadId?: string, messageId?: number) {
  const next = new URLSearchParams(params);
  if (threadId) next.set('thread', threadId);
  else next.delete('thread');
  if (threadId && messageId) next.set('message', String(messageId));
  else next.delete('message');
  return next;
}
