import type { QueryClient } from '@tanstack/react-query';
import type { MessageDetail, Thread, Translation } from '../api';

export function readerKey(threadId: string, messageId?: number) {
  return messageId ? ['thread', threadId, messageId] : ['thread', threadId];
}

/** 旧链接跳转前复用已加载的详情。再次打开旧链接时，不能覆盖之后更新的译文或标签。 */
export function cacheResolvedThread(qc: QueryClient, thread: Thread, messageId: number | undefined, updatedAt: number) {
  const key = readerKey(thread.threadId, messageId);
  if ((qc.getQueryState(key)?.dataUpdatedAt ?? 0) < updatedAt) {
    qc.setQueryData(key, thread, { updatedAt });
  }
}

export function cacheTranslation(qc: QueryClient, message: MessageDetail, translation: Translation) {
  for (const key of [readerKey(message.threadId), readerKey(message.threadId, message.id)]) {
    qc.setQueryData<Thread>(key, (old) =>
      old ? { ...old, messages: old.messages.map((m) => (m.id === message.id ? { ...m, translation } : m)) } : old,
    );
  }
}
