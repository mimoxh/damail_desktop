import {
  BellOutlined,
  CheckOutlined,
  CloseOutlined,
  ContainerOutlined,
  CopyOutlined,
  InboxOutlined,
  DeleteOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  FolderOpenOutlined,
  MoreOutlined,
  RollbackOutlined,
  SearchOutlined,
  ShareAltOutlined,
  StarFilled,
  StarOutlined,
  SyncOutlined,
  TagOutlined,
  TeamOutlined,
  UndoOutlined,
} from '@ant-design/icons';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Checkbox, Dropdown, Empty, Flex, Listy, Segmented, Spin, Typography, theme, type ListyRef, type MenuProps } from 'antd';
import dayjs from 'dayjs';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, batchAction, threadBatchAction, withCopies, type MailLayout, type ThreadBatchAction, type ThreadSummary } from '../api';
import { t } from '../i18n';
import { useAccounts, useFolders, useLabels } from '../hooks/data';
import { useIsCoarsePointer, useIsCompact, useIsMobile } from '../hooks/viewport';
import { formatSendAt } from '../lib/format';
import { mailRowId, type MailRow } from '../lib/mailLayout';
import { SUBMENU_PLACEMENTS } from '../lib/submenuPlacements';
import { archiveSources, archiveSyncPatch } from '../lib/folderTree';
import { readerQuery } from '../lib/readerQuery';
import { olderMailOnly } from '../lib/syncRange';
import { threadAccounts } from '../lib/threadAccounts';
import { createThreadLongPress } from '../lib/threadLongPress';
import { useCompose } from './Compose';
import { labelName } from './Labels';
import { SenderAvatar } from './SenderAvatar';
import { ThreadContextMenu, type ThreadMenuTarget } from './ThreadContextMenu';
import { ThreadRowContent } from './ThreadRowContent';
import { Tooltip } from './Tooltip';

const FOLLOW_UP_PRESETS = ['1', '3', '7'] as const;

type Props = {
  layout: MailLayout;
  view: string;
  accountId: string | null;
  folderId: string | null;
  /** 当前是「已删除」文件夹，删除按钮改为彻底删除 */
  inTrash?: boolean;
  /** 垃圾邮件或归档（文件夹，或所有邮箱的视图）：归档换成「移回收件箱」 */
  toInbox?: boolean;
  q: string;
  selected: string | null;
  onSelect: (row: MailRow) => void;
  /** 批量归档 / 删除后，当前打开的会话可能已经不在列表里 */
  onRemoved?: (rowIds: string[]) => void;
  /** 只看未读（顶栏的「全部 / 未读」切换） */
  unreadOnly?: boolean;
  onUnreadOnly?: (on: boolean) => void;
};

/** 这些列表本来就只有未读或只有自己发的邮件，不需要「只看未读」 */
function canFilterUnread(view: string, accountId: string | null, folderId: string | null, q: string) {
  if (/(^|\s)is:unread\b/.test(q)) return false;
  if (accountId || folderId) return true;
  return !['unread', 'sent', 'waiting'].includes(view);
}

type Page = { items: ThreadSummary[]; nextCursor: string | null };

function useElementHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = (next: number) => {
      const h = Math.floor(next);
      if (h > 0) setHeight((prev) => (prev === h ? prev : h));
    };
    update(el.getBoundingClientRect().height);
    const ro = new ResizeObserver(([entry]) => {
      const h = entry ? entry.contentRect.height : el.getBoundingClientRect().height;
      update(h || el.getBoundingClientRect().height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, height] as const;
}

export function ThreadList({ layout, view, accountId, folderId, inTrash, toInbox, q, selected, onSelect, onRemoved, unreadOnly, onUnreadOnly }: Props) {
  const { token } = theme.useToken();
  const single = layout === 'list';
  const wording = single ? t.threads.individual : t.threads;
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const compose = useCompose();
  const accounts = useAccounts();
  const folders = useFolders();
  const labels = useLabels();
  const isMobile = useIsMobile();
  const isCompact = useIsCompact();
  const isCoarsePointer = useIsCoarsePointer();
  const showTouchMenu = isCompact || isCoarsePointer;
  const [boxRef, height] = useElementHeight<HTMLDivElement>();
  const accountById = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, a])), [accounts.data]);

  // 同步目标：单个邮箱或文件夹视图只同步该邮箱；全部邮箱视图同步所有已启用邮箱
  const scopedToSingle = Boolean(accountId || folderId);
  const targetAccount = useMemo(() => {
    if (accountId) return accountById.get(Number(accountId)) ?? null;
    if (folderId) {
      const folderAccountId = folders.data?.find((f) => String(f.id) === folderId)?.accountId;
      return folderAccountId !== undefined ? (accountById.get(folderAccountId) ?? null) : null;
    }
    return null;
  }, [accountId, folderId, accountById, folders.data]);
  const enabledAccounts = useMemo(() => (accounts.data ?? []).filter((a) => a.enabled), [accounts.data]);
  const targetAccounts = scopedToSingle ? (targetAccount?.enabled ? [targetAccount] : []) : enabledAccounts;
  const canSync = targetAccounts.length > 0;
  const [syncRequesting, setSyncRequesting] = useState(false);
  const syncing = syncRequesting || targetAccounts.some((a) => a.status === 'syncing');
  const syncTitle = !scopedToSingle && enabledAccounts.length > 1 ? t.threads.syncAll : t.threads.syncNow;

  const triggerSync = async () => {
    if (!canSync || syncRequesting) return;
    setSyncRequesting(true);
    try {
      if (scopedToSingle && targetAccount) {
        await api(`/api/admin/accounts/${targetAccount.id}/sync`, { method: 'POST' });
      } else {
        await api('/api/admin/accounts/sync', { method: 'POST' });
      }
      message.success(t.threads.syncStarted);
      void qc.invalidateQueries({ queryKey: ['accounts'] });
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSyncRequesting(false);
    }
  };

  // 邮箱视图显示的是收件箱
  const emptyFolder = folders.data?.find((f) =>
    folderId ? String(f.id) === folderId : String(f.accountId) === accountId && (f.specialUse === '\\Inbox' || f.path.toUpperCase() === 'INBOX'),
  );
  // 已归档视图：有的邮箱没有同步归档邮件，提示并可以直接开启
  const inArchive = view === 'archive' && !accountId && !folderId;
  const archiveOff = inArchive ? archiveSources(accounts.data ?? [], folders.data ?? []).filter((s) => !s.synced) : [];
  const [archiveEnabling, setArchiveEnabling] = useState(false);
  const enableArchive = async () => {
    setArchiveEnabling(true);
    try {
      await Promise.all(archiveOff.map((s) => api(`/api/admin/folders/${s.folder.id}`, { method: 'PATCH', body: archiveSyncPatch(s) })));
      message.success(t.threads.archiveEnabled);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      await qc.invalidateQueries({ queryKey: ['folders'] });
      setArchiveEnabling(false);
    }
  };

  const olderOnly = q ? 0 : olderMailOnly(emptyFolder, targetAccount);

  const filterable = canFilterUnread(view, accountId, folderId, q) && Boolean(onUnreadOnly);
  const unread = filterable && Boolean(unreadOnly);
  // 只看未读用搜索语法 is:unread 实现，和分类、文件夹等条件叠加
  const apiQ = unread ? `${q} is:unread`.trim() : q;

  const query = useInfiniteQuery({
    queryKey: ['threads', { layout, view, accountId, folderId, q: apiQ }],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams();
      if (!folderId && !accountId) p.set('view', view);
      if (single) p.set('group', 'message');
      if (accountId) p.set('account', accountId);
      if (folderId) p.set('folder', folderId);
      if (apiQ) p.set('q', apiQ);
      if (pageParam) p.set('cursor', pageParam);
      p.set('limit', '50');
      return api<Page>(`/api/v1/threads?${p}`);
    },
    getNextPageParam: (last) => last.nextCursor,
  });

  const loaded = useMemo(
    () => query.data?.pages.flatMap((p) => p.items.map((row) => ({ ...row, rowId: mailRowId(row, layout) }))) ?? [],
    [query.data, layout],
  );

  // 只看未读时，打开的会话会被标为已读、从结果里消失；在原来的位置留着它，直到打开别的会话或切换列表
  const kept = useRef<{ item: MailRow; index: number } | null>(null);
  const items = useMemo(() => {
    const k = kept.current;
    if (!unread || !selected || !k || k.item.rowId !== selected || loaded.some((x) => x.rowId === selected)) return loaded;
    const next = [...loaded];
    next.splice(Math.min(k.index, next.length), 0, { ...k.item, unread: false });
    return next;
  }, [loaded, unread, selected]);
  useEffect(() => {
    const index = selected ? loaded.findIndex((x) => x.rowId === selected) : -1;
    if (unread && index >= 0) kept.current = { item: loaded[index]!, index };
  }, [loaded, unread, selected]);

  // 切换视图时重建列表，滚动位置回到顶部，并清空多选
  const listKey = `${layout}|${view}|${accountId}|${folderId}|${apiQ}`;
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const [acting, setActing] = useState<ThreadBatchAction | null>(null);
  useEffect(() => {
    setChecked(new Set());
    anchor.current = null;
  }, [listKey]);

  // 列表刷新后去掉已经不在列表里的会话
  useEffect(() => {
    setChecked((prev) => {
      if (!prev.size) return prev;
      const present = new Set(items.map((x) => x.rowId));
      const next = new Set([...prev].filter((id) => present.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  useEffect(() => {
    if (!checked.size) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setChecked(new Set());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [checked.size]);

  /** 勾选单个会话；按住 Shift 时选中上次勾选位置到这里之间的全部会话 */
  const toggle = (rowId: string, shift: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev);
      const on = !prev.has(rowId);
      const from = anchor.current ? items.findIndex((t) => t.rowId === anchor.current) : -1;
      const to = items.findIndex((t) => t.rowId === rowId);
      if (shift && from >= 0 && to >= 0) {
        const [a, b] = from < to ? [from, to] : [to, from];
        for (const t of items.slice(a, b + 1)) {
          if (on) next.add(t.rowId);
          else next.delete(t.rowId);
        }
      } else if (on) next.add(rowId);
      else next.delete(rowId);
      return next;
    });
    anchor.current = rowId;
  };

  const allChecked = items.length > 0 && items.every((t) => checked.has(t.rowId));
  const checkedItems = items.filter((t) => checked.has(t.rowId));
  const anyUnread = checkedItems.some((t) => t.unread);
  const anyUnstarred = checkedItems.some((t) => !t.flagged);
  const anyNeedsReply = checkedItems.some((t) => t.hasNeedsReply || t.insight?.needsReply);
  const anyReplyDismissed = !anyNeedsReply && checkedItems.some((t) => t.hasReplyDismissed || t.insight?.replyDismissed);

  const refreshThreads = () => Promise.all(['threads', 'thread', 'stats', 'labels'].map((k) => qc.invalidateQueries({ queryKey: [k] })));

  const toggleBatchLabel = async (id: number) => {
    const l = labels.data?.find((x) => x.id === id);
    if (!l || !checkedItems.length) return;
    const has = checkedItems.every((x) => x.labels.some((b) => b.id === id));
    try {
      const change = has ? { remove: [id] } : { add: [id] };
      // 逐封列表只改勾选的邮件，不影响同一会话里的其他邮件
      if (single) await api('/api/v1/messages/labels', { method: 'POST', body: { ids: checkedItems.map((x) => x.latestMessageId), ...change } });
      else await api('/api/v1/threads/labels', { method: 'POST', body: { threadIds: withCopies(checkedItems), ...change } });
      message.success(has ? wording.ctx.labelRemoved(labelName(l), checkedItems.length) : wording.ctx.labelAdded(labelName(l), checkedItems.length));
      await refreshThreads();
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  const runBatchFollowUp = async (waitingMessageId: number, key: string) => {
    const url = `/api/v1/messages/${waitingMessageId}/follow-up`;
    try {
      if (key === 'clear') {
        await api(url, { method: 'DELETE' });
        message.success(t.followUp.cancelled);
      } else if (key === 'done') {
        await api(url, { method: 'PUT', body: { done: true } });
        message.success(t.followUp.markedDone);
      } else {
        const at = dayjs().add(Number(key), 'day');
        await api(url, { method: 'PUT', body: { dueAt: at.toISOString() } });
        message.success(t.followUp.willRemind(formatSendAt(at.toDate())));
      }
      await refreshThreads();
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  /** 批量操作：默认对已勾选的会话，右键菜单传入要操作的会话 */
  const runBatch = async (action: ThreadBatchAction, targets = checkedItems) => {
    const ids = targets.map((row) => row.rowId);
    if (!ids.length) return;
    if (action === 'delete') {
      const ok = await modal.confirm({
        title: wording.deleteForeverTitle(ids.length),
        content: t.threads.deleteForeverContent,
        okText: t.threads.deleteForever,
        okButtonProps: { danger: true },
      });
      if (!ok) return;
    }
    setActing(action);
    try {
      const res = single
        ? await batchAction(targets.map((row) => row.latestMessageId), action)
        : await threadBatchAction(withCopies(targets), action);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: ['thread'] }),
        qc.invalidateQueries({ queryKey: ['stats'] }),
        qc.invalidateQueries({ queryKey: ['folders'] }),
        ...(action === 'dismiss_needs_reply' || action === 'restore_needs_reply' ? [qc.invalidateQueries({ queryKey: ['analytics'] })] : []),
      ]);
      const n = res.updated ?? res.moved ?? res.deleted ?? 0;
      message.success(t.threads.batchResult(t.threads.batchDone[action], res.destination, n));
      if (action === 'archive' || action === 'inbox' || action === 'trash' || action === 'delete') {
        onRemoved?.(ids);
        setChecked((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
      }
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setActing(null);
    }
  };

  const [longPress] = useState(createThreadLongPress);
  useEffect(() => longPress.reset, [listKey, longPress]);

  // ---- 右键菜单：右键已勾选的会话时对全部勾选的操作，否则只对这一个（不改变勾选） ----
  const [menu, setMenu] = useState<ThreadMenuTarget | null>(null);
  const openMenu = (e: React.MouseEvent, th: MailRow) => {
    // 按住 Shift 右键仍然是浏览器自己的菜单（复制文字等）
    if (e.shiftKey) return;
    e.preventDefault();
    // 触屏长按只切换选择，不同时弹出鼠标右键菜单。
    if (longPress.isTouchMenu(e.nativeEvent)) return;
    const multi = checked.has(th.rowId) && checked.size > 1;
    setMenu({ x: e.clientX, y: e.clientY, multi, threads: multi ? items.filter((x) => checked.has(x.rowId)) : [th] });
  };
  const menuTarget = menu && !menu.multi ? menu.threads[0]!.rowId : null;

  // ---- 鼠标拖选：按住一行上下拖动，经过的会话都勾上；从已勾选的行开始拖则取消勾选 ----
  const listRef = useRef<ListyRef>(null);
  const scrollTop = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const indexById = useMemo(() => new Map(items.map((t, i) => [t.rowId, i])), [items]);
  const drag = useRef<{ start: number; base: Set<string>; on: boolean; x: number; y: number; active: boolean } | null>(null);
  // 鼠标拖选结束时不再打开或勾选会话
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState(false);

  /** 按当前指针位置更新拖选范围（指针拖出列表上下边缘时按边缘那一行算） */
  const applyDrag = () => {
    const d = drag.current;
    const box = boxRef.current?.getBoundingClientRect();
    if (!d?.active || !box) return;
    const y = Math.min(Math.max(d.y, box.top + 2), box.bottom - 2);
    const row = document.elementFromPoint(box.left + box.width / 2, y)?.closest<HTMLElement>('.thread-item[data-index]');
    if (!row) return;
    const end = Number(row.dataset.index);
    const list = itemsRef.current;
    const [a, b] = end < d.start ? [end, d.start] : [d.start, end];
    const next = new Set(d.base);
    for (const t of list.slice(a, b + 1)) {
      if (d.on) next.add(t.rowId);
      else next.delete(t.rowId);
    }
    setChecked(next);
    anchor.current = list[end]?.rowId ?? anchor.current;
  };

  const startDrag = (e: React.PointerEvent, rowId: string) => {
    if (e.button !== 0 || e.pointerType !== 'mouse' || e.shiftKey || e.metaKey || e.ctrlKey) return;
    const start = indexById.get(rowId);
    if (start === undefined) return;
    drag.current = { start, base: new Set(checked), on: !checked.has(rowId), x: e.clientX, y: e.clientY, active: false };
    const move = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      d.x = ev.clientX;
      d.y = ev.clientY;
      // 移动超过 6px 才算拖选，普通点击不受影响
      if (!d.active && Math.abs(ev.clientY - e.clientY) < 6) return;
      if (!d.active) {
        d.active = true;
        setDragging(true);
      }
      window.getSelection()?.removeAllRanges();
      applyDrag();
    };
    const up = () => {
      if (drag.current?.active) {
        suppressClick.current = true;
        setTimeout(() => (suppressClick.current = false), 0);
      }
      drag.current = null;
      setDragging(false);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // 拖到列表上下边缘附近时自动滚动，越靠近边缘越快
  useEffect(() => {
    if (!dragging) return;
    let raf = 0;
    const tick = () => {
      const d = drag.current;
      const box = boxRef.current?.getBoundingClientRect();
      if (d?.active && box) {
        const edge = 48;
        const up = box.top + edge - d.y;
        const down = d.y - (box.bottom - edge);
        const step = up > 0 ? -Math.min(24, 2 + up / 3) : down > 0 ? Math.min(24, 2 + down / 3) : 0;
        if (step) {
          listRef.current?.scrollTo({ top: Math.max(0, scrollTop.current + step) });
          applyDrag();
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // applyDrag 只读 ref，不需要随渲染重建
  }, [dragging]);

  const onScroll = (e: React.UIEvent<HTMLElement>) => {
    const el = e.currentTarget;
    longPress.cancel();
    if (menu) setMenu(null);
    scrollTop.current = el.scrollTop;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 300 && query.hasNextPage && !query.isFetchingNextPage) {
      void query.fetchNextPage();
    }
  };

  // 鼠标按下时就开始取会话，松开打开时少等一会儿。触屏按下多半是要滚动，不预取；多选时点击是勾选，也不预取
  const prefetch = (e: React.PointerEvent, th: MailRow) => {
    if (e.button !== 0 || e.pointerType !== 'mouse' || e.shiftKey || e.metaKey || e.ctrlKey || checked.size) return;
    void qc.prefetchQuery(readerQuery(th.threadId, single ? th.latestMessageId : undefined));
  };

  const renderItem = (th: MailRow) => {
    const isChecked = checked.has(th.rowId);
    return (
      <div
        className={`thread-item${th.rowId === selected ? ' active' : ''}${isChecked ? ' checked' : ''}${th.rowId === menuTarget ? ' context' : ''}${th === items[0] ? ' first' : ''}${th === items.at(-1) ? ' last' : ''}`}
        data-index={indexById.get(th.rowId)}
        onPointerDownCapture={longPress.reset}
        onPointerDown={(e) => {
          startDrag(e, th.rowId);
          prefetch(e, th);
          if (e.pointerType === 'touch' && e.isPrimary) longPress.start(e, () => toggle(th.rowId, false));
        }}
        onPointerMove={longPress.move}
        onPointerUp={longPress.cancel}
        onPointerCancel={longPress.cancel}
        onContextMenu={(e) => openMenu(e, th)}
        onClickCapture={longPress.captureClick}
        onClick={(e) => {
          if (suppressClick.current) return;
          // 已经在多选时，点击整行等于勾选，避免误打开
          if (checked.size && !e.metaKey && !e.ctrlKey) return toggle(th.rowId, e.shiftKey);
          if (e.metaKey || e.ctrlKey || e.shiftKey) return toggle(th.rowId, e.shiftKey);
          onSelect(th);
        }}
      >
        {/* 点头像选中，选中后头像换成对勾 */}
        <button
          type="button"
          className="thread-lead"
          aria-pressed={isChecked}
          aria-label={isChecked ? t.threads.deselect : wording.select}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            if (!suppressClick.current) toggle(th.rowId, e.shiftKey);
          }}
        >
          {isChecked ? (
            <span className="thread-lead-checked">
              <CheckOutlined />
            </span>
          ) : (
            <SenderAvatar address={th.from.address} name={th.from.name || th.from.address || '?'} />
          )}
        </button>
        <ThreadRowContent thread={th} accounts={threadAccounts(th.accountIds, accountById, scopedToSingle)} />
      </div>
    );
  };

  const singleChecked = checkedItems.length === 1 ? checkedItems[0]! : null;
  const singleWaiting = singleChecked?.waiting;
  const singleFollowUpActive = singleWaiting?.followUp?.status === 'open' || singleWaiting?.followUp?.status === 'due';
  const batchMoreItems: MenuProps['items'] = (() => {
    if (!checkedItems.length || !showTouchMenu) return [];
    const labelItems: NonNullable<MenuProps['items']> = labels.data?.length
      ? labels.data.map((l) => {
          const all = checkedItems.every((x) => x.labels.some((b) => b.id === l.id));
          return {
            key: `label:${l.id}`,
            label: labelName(l),
            icon: (
              <span className="ctx-label-icon">
                {all ? <CheckOutlined /> : <i style={{ background: (token as unknown as Record<string, string>)[l.color] ?? token.colorPrimary }} />}
              </span>
            ),
          };
        })
      : [{ key: 'labels:manage', label: t.threads.ctx.noLabels }];

    return [
      ...(singleChecked
        ? [
            { key: 'open', label: t.threads.ctx.open, icon: <FolderOpenOutlined /> },
            { key: 'reply', label: t.reader.reply, icon: <RollbackOutlined /> },
            { key: 'replyAll', label: t.reader.replyAll, icon: <TeamOutlined /> },
            { key: 'forward', label: t.reader.forward, icon: <ShareAltOutlined /> },
            { type: 'divider' as const },
          ]
        : []),
      ...(anyNeedsReply
        ? [{ key: 'dismiss_needs_reply', label: t.threads.ctx.dismissNeedsReply, icon: <CheckOutlined /> }]
        : anyReplyDismissed
          ? [{ key: 'restore_needs_reply', label: t.threads.ctx.restoreNeedsReply, icon: <UndoOutlined /> }]
          : []),
      { key: 'labels', label: t.threads.ctx.labels, icon: <TagOutlined />, children: labelItems },
      ...(singleWaiting
        ? [
            {
              key: 'followUp',
              label: t.threads.ctx.followUp,
              icon: <BellOutlined />,
              children: [
                ...FOLLOW_UP_PRESETS.map((d) => ({ key: `fu:${d}`, label: t.followUp.presets[d] })),
                { type: 'divider' as const },
                singleFollowUpActive ? { key: 'fu:clear', label: t.followUp.cancel } : { key: 'fu:done', label: t.followUp.noNeed },
              ],
            },
          ]
        : []),
      ...(singleChecked?.from.address
        ? [
            { type: 'divider' as const },
            { key: 'sender', label: t.threads.ctx.fromSender, icon: <SearchOutlined /> },
            { key: 'copy', label: t.threads.ctx.copyAddress, icon: <CopyOutlined /> },
          ]
        : []),
    ];
  })();

  const onBatchMoreClick = (key: string) => {
    if (key === 'open' && singleChecked) {
      setChecked(new Set());
      onSelect(singleChecked);
      return;
    }
    if ((key === 'reply' || key === 'replyAll' || key === 'forward') && singleChecked) {
      compose({ mode: key, sourceMessageId: singleChecked.latestMessageId });
      return;
    }
    if (key === 'dismiss_needs_reply' || key === 'restore_needs_reply') {
      void runBatch(key);
      return;
    }
    if (key === 'labels:manage') {
      navigate('/ai/labels');
      return;
    }
    if (key.startsWith('label:')) {
      void toggleBatchLabel(Number(key.slice(6)));
      return;
    }
    if (key.startsWith('fu:') && singleWaiting) {
      void runBatchFollowUp(singleWaiting.messageId, key.slice(3));
      return;
    }
    const address = singleChecked?.from.address;
    if (!address) return;
    if (key === 'sender') {
      navigate(`/mail?view=all&q=${encodeURIComponent(`from:${address}`)}`);
      return;
    }
    if (key === 'copy') {
      void navigator.clipboard.writeText(address).then(
        () => message.success(t.threads.ctx.copied(address)),
        (e: Error) => message.error(e.message),
      );
    }
  };

  const batchButton = (action: ThreadBatchAction, title: string, icon: React.ReactNode, danger?: boolean) => (
    <Tooltip title={title}>
      <Button
        type="text"
        size="small"
        danger={danger}
        icon={icon}
        aria-label={title}
        loading={acting === action}
        disabled={!!acting && acting !== action}
        onClick={() => void runBatch(action)}
      />
    </Tooltip>
  );

  // 只看未读时即使没有结果也要显示顶栏，否则切不回「全部」
  const toolbar = (items.length > 0 || unread) && (
    <Flex
      align="center"
      gap={8}
      className={`thread-toolbar${checked.size ? ' is-batch' : ''}`}
      style={{
        height: 40,
        padding: '0 10px 0 13px',
        borderBottom: `1px solid ${token.colorSplit}`,
        background: checked.size ? token.colorPrimaryBg : undefined,
        flex: 'none',
      }}
    >
      <Checkbox
        checked={allChecked}
        disabled={!items.length}
        indeterminate={checked.size > 0 && !allChecked}
        aria-label={wording.selectAll}
        onChange={(e) => setChecked(e.target.checked ? new Set(items.map((x) => x.rowId)) : new Set())}
      />
      {checked.size ? (
        <>
          <Typography.Text strong ellipsis aria-label={wording.selected(checked.size)} style={{ minWidth: 0, flex: '0 1 auto', whiteSpace: 'nowrap' }}>
            <span className="thread-selected-label">{wording.selected(checked.size)}</span>
            <span className="thread-selected-count">{checked.size}</span>
          </Typography.Text>
          <Flex gap={isMobile ? 0 : 2} align="center" style={{ marginLeft: 'auto', flex: 'none' }}>
            {toInbox ? batchButton('inbox', t.threads.moveToInbox, <InboxOutlined />) : batchButton('archive', t.threads.archive, <ContainerOutlined />)}
            {inTrash ? batchButton('delete', t.threads.deleteForever, <DeleteOutlined />, true) : batchButton('trash', t.threads.trash, <DeleteOutlined />)}
            {anyUnread ? batchButton('read', t.threads.markRead, <EyeOutlined />) : batchButton('unread', t.threads.markUnread, <EyeInvisibleOutlined />)}
            {anyUnstarred
              ? batchButton('star', t.threads.star, <StarOutlined />)
              : batchButton('unstar', t.threads.unstar, <StarFilled style={{ color: token.colorWarning }} />)}
            {showTouchMenu && (
              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: batchMoreItems,
                  onClick: ({ key }) => onBatchMoreClick(key),
                  triggerSubMenuAction: 'click',
                  builtinPlacements: SUBMENU_PLACEMENTS,
                }}
              >
                <Button type="text" size="small" icon={<MoreOutlined />} aria-label={t.threads.moreActions} disabled={!!acting} />
              </Dropdown>
            )}
            <Tooltip title={t.threads.deselectEsc}>
              <Button type="text" size="small" icon={<CloseOutlined />} aria-label={t.threads.deselect} onClick={() => setChecked(new Set())} />
            </Tooltip>
          </Flex>
        </>
      ) : (
        <>
          <Typography.Text type="secondary" ellipsis style={{ fontSize: 12, flex: 1, minWidth: 0 }}>
            {query.hasNextPage ? wording.loaded(items.length) : wording.total(items.length)}
            {items.length > 0 && !isMobile && !isCoarsePointer && <span className="thread-drag-hint"> · {t.threads.dragHint}</span>}
          </Typography.Text>
          {filterable && (
            <Segmented
              size="small"
              value={unread ? 'unread' : 'all'}
              options={[
                { value: 'all', label: t.threads.filterAll },
                { value: 'unread', label: t.threads.filterUnread },
              ]}
              onChange={(v) => onUnreadOnly?.(v === 'unread')}
              style={{ flex: 'none' }}
            />
          )}
          <Tooltip title={syncTitle}>
            <Button
              type="text"
              size="small"
              icon={<SyncOutlined spin={syncing} />}
              aria-label={syncTitle}
              disabled={!canSync || syncRequesting}
              onClick={() => void triggerSync()}
              style={{ flex: 'none' }}
            />
          </Tooltip>
        </>
      )}
    </Flex>
  );

  return (
    <Flex vertical className="thread-panel" style={{ height: '100%', flex: 1, minHeight: 0 }}>
      {toolbar}
      {archiveOff.length > 0 && (
        <Alert
          banner
          type="info"
          title={t.threads.archiveOff(archiveOff.map((s) => s.account.name))}
          action={
            <Button size="small" loading={archiveEnabling} onClick={() => void enableArchive()}>
              {t.threads.archiveEnable}
            </Button>
          }
        />
      )}
      <ThreadContextMenu single={single} target={menu} inTrash={inTrash} toInbox={toInbox} onClose={() => setMenu(null)} onOpen={onSelect} runBatch={runBatch} />
      <div ref={boxRef} className={`thread-list${dragging ? ' dragging' : ''}`} style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {query.isPending ? (
          <Flex align="center" justify="center" style={{ height: '100%' }}>
            <Spin />
          </Flex>
        ) : query.isError ? (
          <Flex align="center" justify="center" style={{ height: '100%' }}>
            <Empty description={(query.error as Error).message} />
          </Flex>
        ) : items.length === 0 ? (
          <Flex align="center" justify="center" style={{ height: '100%' }}>
            <Empty
              description={
                unread ? (
                  wording.noUnread
                ) : q ? (
                  t.threads.noMatches
                ) : view === 'waiting' && !accountId && !folderId ? (
                  <>
                    {t.threads.noWaiting}
                    <Typography.Paragraph type="secondary" style={{ fontSize: 12, maxWidth: 320, margin: '8px auto 0' }}>
                      {t.threads.waitingHelp}
                    </Typography.Paragraph>
                  </>
                ) : olderOnly > 0 && targetAccount ? (
                  <>
                    {t.threads.empty}
                    <Typography.Paragraph type="secondary" style={{ fontSize: 12, maxWidth: 320, margin: '8px auto 0' }}>
                      {t.threads.olderOnly(olderOnly, targetAccount.syncSinceDays)}
                    </Typography.Paragraph>
                  </>
                ) : inArchive && !archiveOff.length ? (
                  t.threads.noArchived
                ) : (
                  t.threads.empty
                )
              }
            >
              {!unread && canSync && (
                <Flex justify="center" gap={8} wrap>
                  <Button icon={<SyncOutlined spin={syncing} />} disabled={syncRequesting} onClick={() => void triggerSync()}>
                    {syncTitle}
                  </Button>
                  {olderOnly > 0 && targetAccount && (
                    <Button onClick={() => navigate(`/settings/accounts?history=${targetAccount.id}`)}>{t.threads.adjustRange}</Button>
                  )}
                </Flex>
              )}
            </Empty>
          </Flex>
        ) : (
          height > 0 && (
            <Listy<MailRow>
              ref={listRef}
              key={listKey}
              virtual
              height={height}
              items={items}
              rowKey="rowId"
              classNames={{ item: 'thread-row' }}
              itemRender={renderItem}
              onScroll={onScroll}
            />
          )
        )}
      </div>
    </Flex>
  );
}
