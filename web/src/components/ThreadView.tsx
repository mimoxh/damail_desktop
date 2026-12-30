import {
  ArrowLeftOutlined,
  BellOutlined,
  CheckOutlined,
  ColumnHeightOutlined,
  ContainerOutlined,
  CopyOutlined,
  InboxOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  MoreOutlined,
  PaperClipOutlined,
  RollbackOutlined,
  SearchOutlined,
  ShareAltOutlined,
  SortAscendingOutlined,
  SortDescendingOutlined,
  StarFilled,
  StarOutlined,
  TeamOutlined,
  TranslationOutlined,
  UndoOutlined,
  VerticalAlignMiddleOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Card, Dropdown, Empty, Flex, Spin, Tag, Typography, theme, type MenuProps } from 'antd';
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useNavigate } from 'react-router';
import {
  api,
  attachmentUrl,
  batchAction,
  threadBatchAction,
  type BatchAction,
  type ComposeMode,
  type DraftSummary,
  type MessageDetail,
  type Thread,
  type ThreadBatchAction,
} from '../api';
import { t } from '../i18n';
import { folderLabel, formatAddress, formatSize, fromNow, fullDate, shortDate } from '../lib/format';
import { FileIcon } from '../lib/fileIcon';
import { createPref } from '../lib/pref';
import { cacheResolvedThread, readerKey } from '../lib/readerCache';
import { readerQuery } from '../lib/readerQuery';
import { keepUnread, newThreadOpen, stepThreadOpen } from '../lib/threadOpen';
import { orderMessages, type ThreadOrder } from '../lib/threadOrder';
import { useFolders } from '../hooks/data';
import { useIsCoarsePointer, useIsCompact, useIsMobile } from '../hooks/viewport';
import { AddressPopover, PlaceLink } from './AddressPopover';
import { SenderAvatar } from './SenderAvatar';
import { useCompose } from './Compose';
import { EmailBody } from './EmailBody';
import { FollowUpControl, isOwnMessage } from './FollowUp';
import { UnsubscribeButton } from './Unsubscribe';
import { InsightCard, useReanalyze } from './Insight';
import { SecurityBanner } from './SecurityBanner';
import { MessageLabels } from './Labels';
import { MessageContextMenu, type MessageMenuTarget } from './MessageContextMenu';
import { TranslationView, useMessageTranslation } from './Translation';
import { Tooltip } from './Tooltip';

const DRAFT_STATUS_COLOR: Record<string, string> = {
  draft: 'default',
  pending: 'gold',
  queued: 'blue',
  failed: 'red',
  rejected: 'orange',
};

/** 收件人、抄送：每个地址都能悬停查看、点击搜索 */
const addressList = (list: MessageDetail['to']) =>
  list.map((a, i) => {
    const sep = i < list.length - 1 ? '，' : '';
    return (
      <span key={`${a.address}-${i}`} className="message-recipient-item">
        {a.name && a.address ? (
          <>
            {a.name}{' '}
            <span className="message-recipient-addr">
              &lt;
              <AddressPopover address={a.address} name={a.name}>
                {a.address}
              </AddressPopover>
              {'\u2060'}&gt;{sep ? `\u2060${sep}` : ''}
            </span>
          </>
        ) : (
          <span className="message-recipient-addr">
            <AddressPopover address={a.address} name={a.name}>
              {formatAddress(a)}
            </AddressPopover>
            {sep ? `\u2060${sep}` : ''}
          </span>
        )}
      </span>
    );
  });

const isInbox = (m: MessageDetail) => m.folderSpecialUse === '\\Inbox' || m.folder.toUpperCase() === 'INBOX';

function downloadRawMessage(messageId: number) {
  const a = document.createElement('a');
  a.href = `/api/v1/messages/${messageId}/raw`;
  a.download = '';
  a.click();
}

function MessageCard({
  message,
  expanded,
  onToggle,
  onCompose,
  onContextMenu,
  needsReplyAction,
  inTrash,
  count,
  allExpanded,
  onExpandAll,
  act,
  onPurge,
}: {
  message: MessageDetail;
  expanded: boolean;
  onToggle: () => void;
  onCompose: (mode: ComposeMode) => void;
  onContextMenu: (e: ReactMouseEvent) => void;
  needsReplyAction?: { loading: boolean; setDismissed: (dismissed: boolean) => void };
  inTrash?: boolean;
  count: number;
  allExpanded: boolean;
  onExpandAll: (open: boolean) => void;
  act: (action: BatchAction, ids: number[], done?: string) => Promise<boolean>;
  onPurge: (m: MessageDetail) => void;
}) {
  const { token } = theme.useToken();
  const { message: toast } = App.useApp();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const isCompact = useIsCompact();
  const isCoarsePointer = useIsCoarsePointer();
  const showTouchMenu = isCompact || isCoarsePointer;
  const name = message.from.name || message.from.address || t.reader.unknownSender;
  const files = message.attachments.filter((a) => !a.inline);
  const folder = folderLabel({ name: message.folder, path: message.folder, specialUse: message.folderSpecialUse });
  const tr = useMessageTranslation(message);
  const reanalyze = useReanalyze(message.id, message.insight?.createdAt);
  const folders = useFolders();
  const folderId = folders.data?.find((f) => f.accountId === message.accountId && f.path === message.folder)?.id;

  const address = message.from.address;
  const trashed = message.folderSpecialUse === '\\Trash';

  const quietAct = async (action: BatchAction, done: string) => {
    if (await act(action, [message.id])) toast.success(done);
  };
  const removeAct = async (action: 'archive' | 'inbox' | 'trash', done: string) => {
    if (count === 1) await act(action, [message.id], done);
    else await quietAct(action, done);
  };

  const msgMoreItems: MenuProps['items'] =
    expanded && showTouchMenu
      ? [
          { key: 'reply', label: t.reader.reply, icon: <RollbackOutlined /> },
          { key: 'replyAll', label: t.reader.replyAll, icon: <TeamOutlined /> },
          { key: 'forward', label: t.reader.forward, icon: <ShareAltOutlined /> },
          { type: 'divider' },
          message.seen
            ? { key: 'unread', label: t.threads.markUnread, icon: <EyeInvisibleOutlined /> }
            : { key: 'read', label: t.threads.markRead, icon: <EyeOutlined /> },
          message.flagged
            ? { key: 'unstar', label: t.threads.unstar, icon: <StarFilled style={{ color: token.colorWarning }} /> }
            : { key: 'star', label: t.threads.star, icon: <StarOutlined /> },
          ...(message.insight?.needsReply
            ? [{ key: 'dismiss_needs_reply', label: t.threads.ctx.dismissNeedsReply, icon: <CheckOutlined /> }]
            : message.insight?.replyDismissed
              ? [{ key: 'restore_needs_reply', label: t.threads.ctx.restoreNeedsReply, icon: <UndoOutlined /> }]
              : []),
          ...(count > 1
            ? [
                allExpanded
                  ? { key: 'collapseAll', label: t.reader.ctx.collapseAll, icon: <VerticalAlignMiddleOutlined /> }
                  : { key: 'expandAll', label: t.reader.ctx.expandAll, icon: <ColumnHeightOutlined /> },
              ]
            : []),
          ...(address
            ? [
                { type: 'divider' as const },
                { key: 'sender', label: t.threads.ctx.fromSender, icon: <SearchOutlined /> },
                { key: 'copy', label: t.threads.ctx.copyAddress, icon: <CopyOutlined /> },
              ]
            : []),
          { key: 'raw', label: t.reader.downloadEml, icon: <DownloadOutlined /> },
          { type: 'divider' },
          ...(isInbox(message) ? [{ key: 'archive', label: t.reader.archive, icon: <ContainerOutlined /> }] : []),
          ...(message.folderSpecialUse === '\\Junk' ? [{ key: 'inbox', label: t.reader.moveToInbox, icon: <InboxOutlined /> }] : []),
          trashed || inTrash
            ? { key: 'delete', label: t.reader.deleteForever, icon: <DeleteOutlined />, danger: true }
            : { key: 'trash', label: t.threads.ctx.trashOne, icon: <DeleteOutlined /> },
        ]
      : [];

  const onMsgMoreClick: MenuProps['onClick'] = ({ key, domEvent }) => {
    domEvent.stopPropagation();
    if (key === 'reply' || key === 'replyAll' || key === 'forward') return onCompose(key);
    if (key === 'read') return void quietAct('read', t.reader.ctx.markedRead);
    if (key === 'unread') return void quietAct('unread', t.reader.markedUnread);
    if (key === 'star') return void quietAct('star', t.reader.ctx.starred);
    if (key === 'unstar') return void quietAct('unstar', t.reader.ctx.unstarred);
    if (key === 'dismiss_needs_reply') return void quietAct('dismiss_needs_reply', t.insight.markedNoReplyNeeded);
    if (key === 'restore_needs_reply') return void quietAct('restore_needs_reply', t.insight.restoredNeedsReply);
    if (key === 'expandAll' || key === 'collapseAll') return onExpandAll(key === 'expandAll');
    if (key === 'archive') return void removeAct('archive', t.reader.archived);
    if (key === 'inbox') return void removeAct('inbox', t.reader.movedToInbox);
    if (key === 'trash') return void removeAct('trash', t.reader.trashed);
    if (key === 'delete') return onPurge(message);
    if (key === 'raw') return downloadRawMessage(message.id);
    if (!address) return;
    if (key === 'sender') return navigate(`/mail?view=all&q=${encodeURIComponent(`from:${address}`)}`);
    if (key === 'copy') {
      void navigator.clipboard.writeText(address).then(
        () => toast.success(t.threads.ctx.copied(address)),
        (e: Error) => toast.error(e.message),
      );
    }
  };

  return (
    <section className={`message-card${expanded ? ' expanded' : ''}`}>
      <Flex gap={isMobile ? 10 : 12} align="flex-start" className="message-head" onClick={onToggle} onContextMenu={onContextMenu}>
        <SenderAvatar address={message.from.address} name={name} size={36} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <Flex align="center" gap={isMobile ? 6 : 8} className="message-head-row1">
            {isMobile ? (
              message.from.name ? (
                <Typography.Text strong ellipsis style={{ flex: 1, minWidth: 0 }}>
                  {name}
                </Typography.Text>
              ) : (
                <span style={{ flex: 1, minWidth: 0, display: 'flex' }}>
                  <AddressPopover address={message.from.address}>
                    <Typography.Text strong ellipsis style={{ minWidth: 0 }}>
                      {name}
                    </Typography.Text>
                  </AddressPopover>
                </span>
              )
            ) : message.from.name ? (
              <>
                <Typography.Text strong ellipsis style={{ minWidth: 0 }}>
                  {name}
                </Typography.Text>
                <AddressPopover address={message.from.address} name={message.from.name}>
                  <Typography.Text type="secondary" ellipsis style={{ fontSize: 12, minWidth: 0 }}>
                    {message.from.address}
                  </Typography.Text>
                </AddressPopover>
              </>
            ) : (
              // 没有显示名时第一行就是邮箱地址本身
              <AddressPopover address={message.from.address}>
                <Typography.Text strong ellipsis style={{ minWidth: 0 }}>
                  {name}
                </Typography.Text>
              </AddressPopover>
            )}
            <Flex gap={6} align="center" style={{ marginLeft: 'auto', flex: 'none' }}>
              {message.flagged && <StarFilled style={{ color: token.colorWarning }} />}
              {(message.followUp?.status === 'open' || message.followUp?.status === 'due') && (
                <Tooltip title={message.followUp.status === 'due' ? t.reader.followUpDue : t.reader.followUpSet}>
                  <BellOutlined style={{ color: message.followUp.status === 'due' ? token.colorError : token.colorTextSecondary }} />
                </Tooltip>
              )}
              {files.length > 0 && <PaperClipOutlined style={{ color: token.colorTextSecondary }} />}
              <Tooltip title={fullDate(message.date)}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {shortDate(message.date)}
                </Typography.Text>
              </Tooltip>
              {expanded && showTouchMenu && (
                <Dropdown trigger={['click']} placement="bottomRight" menu={{ items: msgMoreItems, onClick: onMsgMoreClick }}>
                  <Button
                    type="text"
                    size="small"
                    className="message-head-more"
                    icon={<MoreOutlined />}
                    aria-label={t.reader.moreActions}
                    onClick={(e) => e.stopPropagation()}
                  />
                </Dropdown>
              )}
            </Flex>
          </Flex>
          {expanded && isMobile && message.from.name && message.from.address && (
            <div className="message-from-address" onClick={(e) => e.stopPropagation()}>
              <AddressPopover address={message.from.address} name={message.from.name}>
                <Typography.Text type="secondary" ellipsis style={{ fontSize: 12, minWidth: 0 }}>
                  {message.from.address}
                </Typography.Text>
              </AddressPopover>
            </div>
          )}
          {expanded ? (
            <Typography.Text type="secondary" className="message-recipients" style={{ fontSize: 12, display: 'block' }}>
              {t.reader.to}
              {message.to.length ? addressList(message.to) : '—'}
              {message.cc.length > 0 && (
                <>
                  {' · '}
                  {t.reader.cc}
                  {addressList(message.cc)}
                </>
              )}
              <Flex align="center" gap={8} wrap style={{ marginTop: 4 }}>
                <span className="message-where">
                  <PlaceLink to={`/mail?account=${message.accountId}`} title={t.reader.viewAccount}>
                    {message.accountEmail}
                  </PlaceLink>
                  {' · '}
                  <PlaceLink to={folderId ? `/mail?folder=${folderId}` : null} title={t.reader.openFolder(folder)}>
                    {folder}
                  </PlaceLink>
                </span>
                <span onClick={(e) => e.stopPropagation()}>
                  <Button
                    size="small"
                    type="text"
                    icon={<TranslationOutlined />}
                    loading={tr.loading && !tr.translation}
                    onClick={() => (tr.translation ? tr.setShowOriginal(!tr.showOriginal) : tr.translate())}
                    style={{ fontSize: 12 }}
                  >
                    {tr.loading && !tr.translation
                      ? t.reader.translating
                      : !tr.translation
                        ? t.reader.translate
                        : tr.showOriginal
                          ? t.reader.showTranslation
                          : t.reader.showOriginal}
                  </Button>
                </span>
                {isOwnMessage(message) && message.messageId && <FollowUpControl message={message} />}
                {!isOwnMessage(message) && message.unsubscribe && (
                  <UnsubscribeButton
                    target={{
                      messageId: message.id,
                      method: message.unsubscribe.method,
                      url: message.unsubscribe.url,
                      fromBody: message.unsubscribe.fromBody,
                      sender: name,
                    }}
                    unsubscribed={message.unsubscribe.unsubscribed}
                  />
                )}
              </Flex>
            </Typography.Text>
          ) : (
            <Typography.Text type="secondary" ellipsis style={{ fontSize: 13, display: 'block' }}>
              {(message.text ?? '').replace(/\s+/g, ' ').slice(0, 160)}
            </Typography.Text>
          )}
        </div>
      </Flex>
      {expanded && (
        <div className="message-content">
          {message.truncated && <Alert type="warning" showIcon icon={<WarningOutlined />} title={t.reader.truncated} style={{ marginBottom: 8 }} />}
          <MessageLabels messageId={message.id} threadId={message.threadId} labels={message.labels ?? []} />
          {message.security && <SecurityBanner security={message.security} />}
          {message.insight && <InsightCard insight={message.insight} linkable reanalyze={reanalyze} needsReplyAction={needsReplyAction} />}
          {tr.showing ? (
            <TranslationView
              message={message}
              translation={tr.translation!}
              loading={tr.loading}
              onOriginal={() => tr.setShowOriginal(true)}
              onRetranslate={() => tr.translate(true)}
            />
          ) : (
            <EmailBody message={message} />
          )}
          {files.length > 0 && (
            <Flex wrap gap={8} style={{ marginTop: 12 }}>
              {files.map((a) => (
                <Button
                  key={a.index}
                  className="message-attachment-btn"
                  icon={<FileIcon filename={a.filename} contentType={a.contentType} />}
                  href={attachmentUrl(message.id, a.index)}
                  target="_blank"
                  style={{ maxWidth: isMobile ? '100%' : 280 }}
                >
                  <Typography.Text ellipsis style={{ maxWidth: isMobile ? undefined : 180, minWidth: 0 }}>
                    {a.filename ?? t.reader.attachment(a.index + 1)}
                  </Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12, flex: 'none' }}>
                    {formatSize(a.size)}
                  </Typography.Text>
                </Button>
              ))}
            </Flex>
          )}
          <Flex gap={8} wrap style={{ marginTop: 16 }}>
            <Button icon={<RollbackOutlined />} onClick={() => onCompose('reply')}>
              {t.reader.reply}
            </Button>
            {message.to.length + message.cc.length > 1 && (
              <Button icon={<TeamOutlined />} onClick={() => onCompose('replyAll')}>
                {t.reader.replyAll}
              </Button>
            )}
            <Button icon={<ShareAltOutlined />} onClick={() => onCompose('forward')}>
              {t.reader.forward}
            </Button>
          </Flex>
        </div>
      )}
    </section>
  );
}

/** 会话里尚未发出的草稿 / 待审批邮件 */
function ThreadDrafts({ threadId, messageId }: { threadId: string; messageId?: number }) {
  const compose = useCompose();
  const isMobile = useIsMobile();
  const drafts = useQuery({
    queryKey: ['drafts', 'thread', threadId],
    queryFn: () => api<DraftSummary[]>(`/api/v1/drafts?thread=${encodeURIComponent(threadId)}&status=draft,pending,queued,failed,rejected`),
  });
  if (!drafts.data?.length) return null;
  return (
    <>
      {drafts.data.filter((d) => !messageId || d.sourceMessageId === messageId).map((d) => (
        <Card key={d.id} size="small" className="thread-draft-card" style={{ marginBottom: 12, borderStyle: 'dashed' }}>
          <Flex align="center" gap={8} wrap={isMobile} className="thread-draft-row">
            <Tag color={DRAFT_STATUS_COLOR[d.status]} style={{ marginInlineEnd: 0 }}>
              {t.reader.draftStatus[d.status] ?? d.status}
            </Tag>
            {d.source !== 'web' && <Tag style={{ marginInlineEnd: 0 }}>{d.source.toUpperCase()}</Tag>}
            <Typography.Text ellipsis style={{ flex: isMobile ? '1 1 160px' : 1, minWidth: 0 }} type="secondary">
              {d.snippet || t.reader.empty}
            </Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12, flex: 'none' }}>
              {fromNow(d.updatedAt)}
            </Typography.Text>
            <Button size="small" icon={<EditOutlined />} onClick={() => compose({ draftId: d.id })} style={{ flex: 'none' }}>
              {d.status === 'pending' ? t.reader.approve : t.reader.continueEditing}
            </Button>
          </Flex>
        </Card>
      ))}
    </>
  );
}

/** 会话内邮件的展示顺序，对所有会话生效 */
const orderPref = createPref<ThreadOrder>('damail.threadOrder', ['asc', 'desc'], 'desc');

/** 阅读区的整会话操作，在全部邮箱视图里同样作用到其他邮箱里同一封邮件的会话 */
const COPY_ACTIONS = new Set<BatchAction>(['read', 'unread', 'star', 'unstar', 'archive', 'inbox', 'trash', 'delete']);

export function ThreadView({
  threadId,
  messageId,
  onResolveThread,
  inTrash,
  merged,
  onBack,
  onDone,
}: {
  threadId: string;
  messageId?: number;
  onResolveThread: (id: string) => void;
  inTrash?: boolean;
  // 全部邮箱视图：列表里同一封邮件的几个邮箱副本合成了一条
  merged?: boolean;
  onBack?: () => void;
  onDone?: () => void;
}) {
  const { token } = theme.useToken();
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const compose = useCompose();
  const isMobile = useIsMobile();
  const query = useQuery(readerQuery(threadId, messageId));
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [acting, setActing] = useState<string | null>(null);
  const order = orderPref.use();
  // 邮件头部的右键菜单（正文保留浏览器自己的菜单，方便复制文字）
  const [msgMenu, setMsgMenu] = useState<MessageMenuTarget | null>(null);
  const closeMsgMenu = useCallback(() => setMsgMenu(null), []);

  // 合并前的链接可能仍在通知和报告里。切到真实会话后再展示和标记已读。
  const aliasTarget = query.data && query.data.threadId !== threadId ? query.data : undefined;
  useEffect(() => {
    if (!aliasTarget || query.isFetching) return;
    cacheResolvedThread(qc, aliasTarget, messageId, query.dataUpdatedAt);
    onResolveThread(aliasTarget.threadId);
  }, [aliasTarget, query.isFetching, query.dataUpdatedAt, qc, messageId, onResolveThread]);

  // 打开会话时展开最后一封和未读，并把未读标为已读（只做一次，之后收起、手动标未读都不会被改回；见 threadOpen.ts）
  const opening = useRef(newThreadOpen());
  useEffect(() => {
    if (!query.data || aliasTarget) return;
    const { state, expand, read, first } = stepThreadOpen(opening.current, query.data.messages, query.fetchStatus);
    opening.current = state;
    if (expand.length) setExpanded((prev) => new Set([...prev, ...expand]));
    const copies = merged && first ? (query.data.copyThreadIds ?? []) : [];
    if (!read?.length && !copies.length) return;
    Promise.all([read?.length && batchAction(read, 'read'), copies.length && threadBatchAction(copies, 'read')])
      .then(() => qc.invalidateQueries({ queryKey: ['threads'] }))
      .catch((e: Error) => message.warning(t.reader.markReadFailed(e.message)));
  }, [query.data, query.fetchStatus, qc, message, merged, aliasTarget]);

  // done：成功后提示并离开这个会话（onDone）；返回是否成功
  const act = async (action: BatchAction, ids: number[], done?: string) => {
    const copies = merged && COPY_ACTIONS.has(action) ? (query.data?.copyThreadIds ?? []) : [];
    // 合并视图里本会话可能没有要改的邮件（比如只有另一个邮箱的副本带星标），这时只作用到副本
    if (!ids.length && !copies.length) return false;
    if (action === 'unread') opening.current = keepUnread(opening.current, ids);
    setActing(action);
    try {
      const [res] = await Promise.all([ids.length ? batchAction(ids, action) : null, copies.length && threadBatchAction(copies, action as ThreadBatchAction)]);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: readerKey(threadId) }),
        ...(action === 'dismiss_needs_reply' || action === 'restore_needs_reply' ? [qc.invalidateQueries({ queryKey: ['analytics'] })] : []),
      ]);
      if (done) {
        message.success(res?.destination ? `${done}（${res.destination}）` : done);
        onDone?.();
      }
      return true;
    } catch (e) {
      message.error((e as Error).message);
      return false;
    } finally {
      setActing(null);
    }
  };

  const setReplyDismissed = async (messageId: number, dismissed: boolean) => {
    const action: BatchAction = dismissed ? 'dismiss_needs_reply' : 'restore_needs_reply';
    const key = `reply:${messageId}`;
    setActing(key);
    try {
      await batchAction([messageId], action);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: readerKey(threadId) }),
        qc.invalidateQueries({ queryKey: ['analytics'] }),
      ]);
      message.success(dismissed ? t.insight.markedNoReplyNeeded : t.insight.restoredNeedsReply);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setActing(null);
    }
  };

  // 展开着的邮件都不在了（删除、移走）时，改为展开剩下的最后一封和未读
  useEffect(() => {
    const msgs = query.data?.messages ?? [];
    if (!msgs.length) return;
    setExpanded((prev) => {
      if (!prev.size || msgs.some((m) => prev.has(m.id))) return prev;
      return new Set([msgs[msgs.length - 1]!.id, ...msgs.filter((m) => !m.seen).map((m) => m.id)]);
    });
  }, [query.data]);

  if (query.isPending || aliasTarget) {
    return (
      <Flex vertical style={{ height: '100%', flex: 1, minHeight: 0, background: token.colorBgContainer }}>
        {isMobile && onBack && (
          <Flex align="center" className="thread-topbar is-mobile">
            <Button type="text" className="thread-topbar-back" icon={<ArrowLeftOutlined />} onClick={onBack} aria-label={t.reader.backToList} />
          </Flex>
        )}
        <Flex align="center" justify="center" style={{ flex: 1 }}>
          <Spin />
        </Flex>
      </Flex>
    );
  }
  if (!query.data) {
    return (
      <Flex vertical style={{ height: '100%', flex: 1, minHeight: 0, background: token.colorBgContainer }}>
        {isMobile && onBack && (
          <Flex align="center" className="thread-topbar is-mobile">
            <Button type="text" className="thread-topbar-back" icon={<ArrowLeftOutlined />} onClick={onBack} aria-label={t.reader.backToList} />
          </Flex>
        )}
        <Flex align="center" justify="center" style={{ flex: 1 }}>
          <Empty description={t.reader.notFound} />
        </Flex>
      </Flex>
    );
  }

  const { messages, subject } = query.data;
  const ordered = orderMessages(messages, order);
  // 点击后切换到的顺序
  const orderLabel = order === 'desc' ? t.reader.showOldestFirst : t.reader.showNewestFirst;
  const orderIcon = order === 'desc' ? <SortDescendingOutlined /> : <SortAscendingOutlined />;
  const toggleOrder = () => orderPref.set(order === 'desc' ? 'asc' : 'desc');
  // 草稿和待审批邮件始终紧挨最新一封
  const draftsFirst = messages.length > 1 && order === 'desc';
  const drafts = <ThreadDrafts threadId={query.data.threadId} messageId={messageId} />;
  const last = messages[messages.length - 1]!;
  const allExpanded = messages.every((m) => expanded.has(m.id));
  const onExpandAll = (open: boolean) => setExpanded(new Set(open ? messages.map((m) => m.id) : []));
  const starred = messages.some((m) => m.flagged) || (merged && !!query.data?.copiesFlagged);
  const inboxIds = messages.filter(isInbox).map((m) => m.id);
  const junkIds = messages.filter((m) => m.folderSpecialUse === '\\Junk').map((m) => m.id);
  const trashIds = messages.filter((m) => m.folderSpecialUse !== '\\Trash').map((m) => m.id);
  const purgeIds = messages.filter((m) => m.folderSpecialUse === '\\Trash').map((m) => m.id);
  // 在「已删除」里打开，或整个会话都已在「已删除」里时，删除就是彻底删除
  const purge = purgeIds.length > 0 && (inTrash || !trashIds.length);
  const purgeThread = async () => {
    const ok = await modal.confirm({
      title: t.reader.purgeTitle(purgeIds.length),
      content: t.reader.purgeContent,
      okText: t.reader.deleteForever,
      okButtonProps: { danger: true },
    });
    if (ok) await act('delete', purgeIds, t.reader.deletedForever);
  };
  const purgeOne = async (m: MessageDetail) => {
    const ok = await modal.confirm({
      title: t.reader.purgeTitle(1),
      content: t.reader.purgeContent,
      okText: t.reader.deleteForever,
      okButtonProps: { danger: true },
    });
    if (!ok) return;
    // 会话只剩这一封时离开会话，否则留在这里
    if (messages.length === 1) await act('delete', [m.id], t.reader.deletedForever);
    else if (await act('delete', [m.id])) message.success(t.reader.deletedForever);
  };
  const starredIds = messages.filter((m) => m.flagged).map((m) => m.id);

  const mobileMoreItems: MenuProps['items'] = isMobile
    ? [
        ...(junkIds.length > 0 && inboxIds.length > 0 ? [{ key: 'archive', label: t.reader.archive, icon: <ContainerOutlined /> }] : []),
        { key: 'unread', label: t.reader.markUnread, icon: <EyeInvisibleOutlined /> },
        { key: 'raw', label: t.reader.downloadEml, icon: <DownloadOutlined /> },
        ...(messages.length > 1
          ? [
              { type: 'divider' as const },
              { key: 'order', label: orderLabel, icon: orderIcon },
              allExpanded
                ? { key: 'collapseAll', label: t.reader.ctx.collapseAll, icon: <VerticalAlignMiddleOutlined /> }
                : { key: 'expandAll', label: t.reader.ctx.expandAll, icon: <ColumnHeightOutlined /> },
            ]
          : []),
      ]
    : [];

  const onMobileMoreClick: MenuProps['onClick'] = ({ key }) => {
    if (key === 'archive') return void act('archive', inboxIds, t.reader.archived);
    if (key === 'unread') return void act('unread', [last.id], t.reader.markedUnread);
    if (key === 'raw') return downloadRawMessage(last.id);
    if (key === 'order') return toggleOrder();
    if (key === 'expandAll' || key === 'collapseAll') return onExpandAll(key === 'expandAll');
  };

  return (
    <div className="thread-view" style={{ height: '100%', flex: 1, minHeight: 0, overflow: 'auto', background: token.colorBgContainer }}>
      {isMobile ? (
        <Flex align="center" gap={6} className="thread-topbar is-mobile">
          {onBack && (
            <Button type="text" className="thread-topbar-back" icon={<ArrowLeftOutlined />} onClick={onBack} aria-label={t.reader.backToList} />
          )}
          <Flex align="center" gap={2} className="reader-actions" style={{ marginLeft: 'auto' }}>
            {junkIds.length > 0 ? (
              <Tooltip title={t.reader.moveToInbox}>
                <Button
                  type="text"
                  icon={<InboxOutlined />}
                  aria-label={t.reader.moveToInbox}
                  loading={acting === 'inbox'}
                  onClick={() => act('inbox', junkIds, t.reader.movedToInbox)}
                />
              </Tooltip>
            ) : inboxIds.length > 0 ? (
              <Tooltip title={t.reader.archive}>
                <Button
                  type="text"
                  icon={<ContainerOutlined />}
                  aria-label={t.reader.archive}
                  loading={acting === 'archive'}
                  onClick={() => act('archive', inboxIds, t.reader.archived)}
                />
              </Tooltip>
            ) : null}
            {purge ? (
              <Tooltip title={t.reader.deleteForever}>
                <Button type="text" danger icon={<DeleteOutlined />} aria-label={t.reader.deleteForever} loading={acting === 'delete'} onClick={purgeThread} />
              </Tooltip>
            ) : (
              <Tooltip title={t.reader.trash}>
                <Button
                  type="text"
                  icon={<DeleteOutlined />}
                  aria-label={t.reader.trash}
                  loading={acting === 'trash'}
                  onClick={() => act('trash', trashIds, t.reader.trashed)}
                />
              </Tooltip>
            )}
            <Tooltip title={starred ? t.reader.unstar : t.reader.star}>
              <Button
                type="text"
                aria-label={starred ? t.reader.unstar : t.reader.star}
                icon={starred ? <StarFilled style={{ color: token.colorWarning }} /> : <StarOutlined />}
                loading={acting === 'star' || acting === 'unstar'}
                onClick={() => (starred ? act('unstar', starredIds) : act('star', [last.id]))}
              />
            </Tooltip>
            <Dropdown trigger={['click']} placement="bottomRight" menu={{ items: mobileMoreItems, onClick: onMobileMoreClick }}>
              <Button type="text" icon={<MoreOutlined />} aria-label={t.reader.moreActions} disabled={!!acting} />
            </Dropdown>
          </Flex>
        </Flex>
      ) : (
        <Flex
          align="center"
          gap={12}
          className="thread-topbar"
          style={{
            padding: onBack ? '10px 12px' : '14px 20px',
            position: 'sticky',
            top: 0,
            zIndex: 1,
            background: token.colorBgContainer,
            borderBottom: `1px solid ${token.colorSplit}`,
          }}
        >
          {onBack && <Button type="text" icon={<ArrowLeftOutlined />} onClick={onBack} aria-label={t.reader.backToList} />}
          <Typography.Title level={4} style={{ margin: 0, flex: 1, minWidth: 0 }} ellipsis={{ tooltip: subject }}>
            {subject || t.reader.noSubject}
          </Typography.Title>
          <Flex align="center" gap={2} className="reader-actions">
            {messages.length > 1 && (
              <Typography.Text type="secondary" style={{ marginRight: 4 }}>
                {t.reader.messageCount(messages.length)}
              </Typography.Text>
            )}
            {messages.length > 1 && (
              <Tooltip title={orderLabel}>
                <Button type="text" aria-label={orderLabel} icon={orderIcon} onClick={toggleOrder} />
              </Tooltip>
            )}
            {junkIds.length > 0 && (
              <Tooltip title={t.reader.moveToInbox}>
                <Button type="text" icon={<InboxOutlined />} loading={acting === 'inbox'} onClick={() => act('inbox', junkIds, t.reader.movedToInbox)} />
              </Tooltip>
            )}
            {inboxIds.length > 0 && (
              <Tooltip title={t.reader.archive}>
                <Button type="text" icon={<ContainerOutlined />} loading={acting === 'archive'} onClick={() => act('archive', inboxIds, t.reader.archived)} />
              </Tooltip>
            )}
            {purge ? (
              <Tooltip title={t.reader.deleteForever}>
                <Button type="text" danger icon={<DeleteOutlined />} loading={acting === 'delete'} onClick={purgeThread} />
              </Tooltip>
            ) : (
              <Tooltip title={t.reader.trash}>
                <Button type="text" icon={<DeleteOutlined />} loading={acting === 'trash'} onClick={() => act('trash', trashIds, t.reader.trashed)} />
              </Tooltip>
            )}
            <Tooltip title={t.reader.markUnread}>
              <Button type="text" icon={<EyeInvisibleOutlined />} loading={acting === 'unread'} onClick={() => act('unread', [last.id], t.reader.markedUnread)} />
            </Tooltip>
            <Tooltip title={starred ? t.reader.unstar : t.reader.star}>
              <Button
                type="text"
                icon={starred ? <StarFilled style={{ color: token.colorWarning }} /> : <StarOutlined />}
                loading={acting === 'star' || acting === 'unstar'}
                onClick={() => (starred ? act('unstar', starredIds) : act('star', [last.id]))}
              />
            </Tooltip>
            <Tooltip title={t.reader.downloadEml}>
              <Button type="text" icon={<DownloadOutlined />} href={`/api/v1/messages/${last.id}/raw`} />
            </Tooltip>
          </Flex>
        </Flex>
      )}
      <div className="thread-scroll-body" style={{ padding: onBack ? '4px 8px 16px' : '8px 20px 24px', maxWidth: 960, margin: '0 auto' }}>
        {isMobile && (
          <div className="thread-subject-header">
            <Typography.Title level={4} className="thread-subject-title">
              {subject || t.reader.noSubject}
            </Typography.Title>
            {messages.length > 1 && <Tag className="thread-subject-count">{t.reader.messageCount(messages.length)}</Tag>}
          </div>
        )}
        {draftsFirst && drafts}
        {ordered.map((m) => (
          <MessageCard
            key={m.id}
            message={m}
            inTrash={inTrash}
            count={messages.length}
            allExpanded={allExpanded}
            onExpandAll={onExpandAll}
            act={act}
            onPurge={purgeOne}
            onCompose={(mode) => compose({ mode, sourceMessageId: m.id })}
            needsReplyAction={{ loading: acting === `reply:${m.id}`, setDismissed: (d) => void setReplyDismissed(m.id, d) }}
            onContextMenu={(e) => {
              if (e.shiftKey) return;
              e.preventDefault();
              setMsgMenu({ x: e.clientX, y: e.clientY, message: m });
            }}
            expanded={expanded.has(m.id)}
            onToggle={() =>
              setExpanded((prev) => {
                const next = new Set(prev);
                if (next.has(m.id)) next.delete(m.id);
                else next.add(m.id);
                return next;
              })
            }
          />
        ))}
        {!draftsFirst && drafts}
      </div>
      <MessageContextMenu
        target={msgMenu}
        onClose={closeMsgMenu}
        inTrash={inTrash}
        count={messages.length}
        allExpanded={allExpanded}
        onExpandAll={onExpandAll}
        act={act}
        onPurge={purgeOne}
      />
    </div>
  );
}
