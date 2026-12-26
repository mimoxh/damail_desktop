import { EventEmitter } from 'node:events';
import { truncateCodePoints } from './strip-nul.js';
import type { Folder } from '../db/schema.js';

type Preview = { id: number; threadId: string; sender: string; subject: string };
type NewMessages = {
  type: 'messages.new';
  accountId: number;
  folderId: number;
  count: number;
  inbox?: { count: number; messages: Preview[] };
};

export type MailProtocol = 'imap' | 'graph';

/** Graph 通过 well-known 文件夹 ID 标记收件箱，自建文件夹也可能叫 Inbox。 */
export function isInbox(protocol: MailProtocol, folder: Pick<Folder, 'path' | 'specialUse'>) {
  return folder.specialUse === '\\Inbox' || (protocol === 'imap' && !folder.specialUse && folder.path.toUpperCase() === 'INBOX');
}

/** 保留同步批次的原始计数。只有增量入库的收件箱邮件附带摘要，回溯和标记更新只刷新列表。 */
export function newMessagesEvent(
  protocol: MailProtocol,
  folder: Pick<Folder, 'accountId' | 'id' | 'specialUse' | 'path'>,
  count: number,
  incoming: Preview[],
): NewMessages {
  const event: NewMessages = { type: 'messages.new', accountId: folder.accountId, folderId: folder.id, count };
  if (incoming.length && isInbox(protocol, folder)) {
    event.inbox = {
      count: incoming.length,
      messages: incoming.slice(0, 3).map(({ id, threadId, sender, subject }) => ({
        id,
        threadId,
        sender: truncateCodePoints(sender, 100),
        subject: truncateCodePoints(subject, 200),
      })),
    };
  }
  return event;
}

export type HubEvent =
  | { type: 'ai.budget'; period: 'daily' | 'monthly'; reached: boolean; percent: number; spent: number; limit: number }
  | { type: 'account.status'; accountId: number; status: string; error?: string | null }
  | NewMessages
  | { type: 'messages.updated'; accountId: number; folderId: number }
  | { type: 'drafts.updated'; accountId: number; draftId: number; status: string }
  | { type: 'followups.updated'; accountId: number };

class EventBus extends EventEmitter {
  publish(event: HubEvent) {
    this.emit('event', event);
  }
  subscribe(listener: (event: HubEvent) => void): () => void {
    this.on('event', listener);
    return () => this.off('event', listener);
  }
}

export const bus = new EventBus();
bus.setMaxListeners(1000);
