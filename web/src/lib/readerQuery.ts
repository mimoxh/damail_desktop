import { api, type MessageDetail, type Thread } from '../api';
import { readerKey } from './readerCache';

/** 阅读区的数据。打开和预取用同一份定义，预取的结果才能直接用上 */
export function readerQuery(threadId: string, messageId?: number) {
  return {
    queryKey: readerKey(threadId, messageId),
    queryFn: async (): Promise<Thread> => {
      if (!messageId) return api<Thread>(`/api/v1/threads/${encodeURIComponent(threadId)}`);
      // 逐封阅读只请求所选邮件，自动已读、删除、星标都只作用于这一封。
      const m = await api<MessageDetail>(`/api/v1/messages/${messageId}`);
      return { threadId: m.threadId, subject: m.subject, messages: [m] };
    },
  };
}
