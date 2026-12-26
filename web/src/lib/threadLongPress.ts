type Point = Pick<PointerEvent, 'clientX' | 'clientY'>;

/** 一个列表共用一次长按手势。松手可能很晚，也可能根本不会合成 click。 */
export function createThreadLongPress() {
  let pending: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
  let suppressClick = false;

  function cancel() {
    if (pending) clearTimeout(pending.timer);
    pending = null;
  }

  function reset() {
    cancel();
    suppressClick = false;
  }

  return {
    reset,
    cancel,
    start({ clientX, clientY }: Point, select: () => void) {
      const timer = setTimeout(() => {
        pending = null;
        suppressClick = true;
        select();
      }, 500);
      pending = { timer, x: clientX, y: clientY };
    },
    move({ clientX, clientY }: Point) {
      if (pending && Math.hypot(clientX - pending.x, clientY - pending.y) > 8) cancel();
    },
    isTouchMenu(e: MouseEvent) {
      // 部分浏览器的 contextmenu 只提供 MouseEvent。
      if ('pointerType' in e && e.pointerType) return e.pointerType === 'touch';
      return pending !== null || suppressClick;
    },
    // 在标签等子元素处理点击前拦截，保留键盘触发的点击。
    captureClick(e: Pick<MouseEvent, 'detail' | 'preventDefault' | 'stopPropagation'>) {
      if (!suppressClick || e.detail === 0) return;
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}
