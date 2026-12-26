import { PaperClipOutlined, StarFilled } from '@ant-design/icons';
import { Typography } from 'antd';
import type { ThreadSummary } from '../api';
import { t } from '../i18n';
import { colorFor, listDate } from '../lib/format';
import type { ThreadAccount } from '../lib/threadAccounts';
import { WaitingLine } from './FollowUp';
import { InsightTags } from './Insight';
import { LabelTags } from './Labels';
import { ThreadInfoButton } from './ThreadInfoButton';

type Props = { thread: ThreadSummary; accounts: ThreadAccount[] };

function ThreadHeader({ thread }: { thread: ThreadSummary }) {
  const date = listDate(thread.lastDate);
  const sender = thread.participants.length
    ? thread.participants.join(t.threads.participantSep)
    : thread.from.name || thread.from.address || t.threads.unknownSender;
  return (
    <div className="line thread-header">
      {thread.unread && <span className="unread-dot" />}
      <Typography.Text strong={thread.unread} className="ellipsis thread-sender">
        {sender}
      </Typography.Text>
      {thread.messageCount > 1 && <Typography.Text type="secondary" className="thread-count">{thread.messageCount}</Typography.Text>}
      {thread.hasAttachments && <PaperClipOutlined style={{ color: 'var(--ant-color-text-secondary)' }} />}
      {thread.flagged && <StarFilled style={{ color: 'var(--ant-color-warning)' }} />}
      <time dateTime={thread.lastDate} title={date.label}>
        {date.compact ? (
          <>
            <span className="thread-date-full">{date.label}</span>
            <span className="thread-date-compact">{date.compact}</span>
          </>
        ) : date.label}
      </time>
    </div>
  );
}

function ThreadSubject({ thread }: { thread: ThreadSummary }) {
  return (
    <div className="line thread-line-subject">
      <Typography.Text strong={thread.unread} className="ellipsis thread-subject">
        {thread.subject || t.threads.noSubject}
      </Typography.Text>
      <span className="thread-tags">
        <InsightTags insight={thread.insight} risk={thread.risk} />
        <LabelTags labels={thread.labels} />
      </span>
    </div>
  );
}

function ThreadSource({ accounts }: { accounts: ThreadAccount[] }) {
  const first = accounts[0];
  if (!first) return null;
  const details = accounts.map((a) => (a.name && a.name !== a.email ? `${a.name} · ${a.email}` : a.email)).join('\n');
  return (
    <ThreadInfoButton className="thread-source" details={details}>
      <i style={{ background: first.color ?? colorFor(first.id) }} />
      <span className="ellipsis">{first.name || first.email}</span>
      {accounts.length > 1 && <span className="thread-source-more">+{accounts.length - 1}</span>}
    </ThreadInfoButton>
  );
}

function ThreadPreview({ thread, accounts }: Props) {
  return (
    <div className="line thread-preview">
      {thread.waiting ? (
        <WaitingLine waiting={thread.waiting} />
      ) : (
        <Typography.Text type="secondary" className="ellipsis thread-snippet">
          {thread.snippet || '\u00a0'}
        </Typography.Text>
      )}
      <ThreadSource accounts={accounts} />
    </div>
  );
}

export function ThreadRowContent({ thread, accounts }: Props) {
  return (
    <div className="thread-body thread-content">
      <ThreadHeader thread={thread} />
      <ThreadSubject thread={thread} />
      <ThreadPreview thread={thread} accounts={accounts} />
    </div>
  );
}
