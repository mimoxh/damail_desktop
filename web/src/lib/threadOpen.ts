/**
 * 打开会话时只做一次的两件事：展开最后一封和未读、把未读标为已读。
 *
 * 重新打开看过的会话时先拿到的是缓存，里面没有刚到的回复，所以要等重新拉取结束才算做完：
 * 缓存先用来展开，拉取结束后补上新到的；标记已读只在没有正在拉取时进行。
 * 拉取失败（回到 idle）或离线（paused）时照样按缓存处理；离线的不算做完，恢复后还会补一次。
 */
export type ThreadOpenState = {
  /** 已经自动展开过的邮件：之后用户收起了也不再展开 */
  expanded: ReadonlySet<number>;
  /** 已经自动标过已读，或用户手动标了未读的邮件：不再自动标 */
  handled: ReadonlySet<number>;
  /** 自动标已读至少进行过一次（其他邮箱的副本只在第一次一起标） */
  readOnce: boolean;
  done: boolean;
};

export const newThreadOpen = (): ThreadOpenState => ({ expanded: new Set(), handled: new Set(), readOnce: false, done: false });

/** read 为 null 表示这次不标已读；first 表示这是第一次标 */
export function stepThreadOpen(
  state: ThreadOpenState,
  messages: readonly { id: number; seen: boolean }[],
  fetchStatus: 'fetching' | 'paused' | 'idle',
): { state: ThreadOpenState; expand: number[]; read: number[] | null; first: boolean } {
  if (state.done || !messages.length) return { state, expand: [], read: null, first: false };
  const unread = messages.filter((m) => !m.seen).map((m) => m.id);
  const expand = [...new Set([messages[messages.length - 1]!.id, ...unread])].filter((id) => !state.expanded.has(id));
  const read = fetchStatus === 'fetching' ? null : unread.filter((id) => !state.handled.has(id));
  return {
    state: {
      expanded: new Set([...state.expanded, ...expand]),
      handled: new Set([...state.handled, ...(read ?? [])]),
      readOnce: state.readOnce || read !== null,
      done: fetchStatus === 'idle',
    },
    expand,
    read,
    first: read !== null && !state.readOnce,
  };
}

/** 用户手动标了未读：打开时的自动标已读不能再改回来，包括其他邮箱的副本 */
export const keepUnread = (state: ThreadOpenState, ids: readonly number[]): ThreadOpenState => ({
  ...state,
  handled: new Set([...state.handled, ...ids]),
  readOnce: true,
});
