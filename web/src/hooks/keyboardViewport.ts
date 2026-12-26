import { useEffect } from 'react';

type VisualViewportSize = Pick<VisualViewport, 'height' | 'offsetTop' | 'scale'>;

/** 可见区域比布局视口矮这么多才算弹出了软键盘（地址栏伸缩、外接键盘的工具条都没这么高） */
const KEYBOARD_MIN_HEIGHT = 150;

/** 软键盘弹出时返回键盘上方的可见区域；没有键盘、或页面被双指放大时返回 null */
export function keyboardViewport(layoutHeight: number, viewport: VisualViewportSize): { top: number; height: number } | null {
  if (Math.abs(viewport.scale - 1) > 0.01 || layoutHeight - viewport.height < KEYBOARD_MIN_HEIGHT) return null;
  return { top: Math.max(0, Math.round(viewport.offsetTop)), height: Math.round(viewport.height) };
}

/** 光标所在位置被滚动区边缘挡住时，把它滚回可见范围 */
function revealCaret(scroller: HTMLElement) {
  const selection = window.getSelection();
  const focus = selection?.focusNode;
  const active = document.activeElement;
  if (!active || !scroller.contains(active)) return;
  let rect = active.getBoundingClientRect();
  if (selection?.rangeCount && focus && active.contains(focus)) {
    const caret = selection.getRangeAt(0).getClientRects()[0];
    // 空行里的光标没有自己的矩形，用所在的段落代替
    rect = caret ?? (focus instanceof Element ? focus : focus.parentElement)?.getBoundingClientRect() ?? rect;
  }
  const box = scroller.getBoundingClientRect();
  const margin = 12;
  if (rect.bottom > box.bottom - margin) scroller.scrollTop += rect.bottom - box.bottom + margin;
}

/**
 * 软键盘只会缩小 visualViewport，100dvh 不变，全屏窗口的下半截（正文光标、底栏）会被键盘盖住。
 * 传了 scrollerSelector 时，键盘弹出后把光标滚到这个滚动区的可见范围内。
 * active 期间把键盘上方的可见区域写到 <html> 的 --kb-top / --kb-height，并标上 data-keyboard="open"，由样式表收缩窗口。
 */
export function useKeyboardViewport(active: boolean, scrollerSelector?: string): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!active || !viewport) return;
    const root = document.documentElement;
    let frame = 0;
    const clear = () => {
      delete root.dataset.keyboard;
      root.style.removeProperty('--kb-top');
      root.style.removeProperty('--kb-height');
    };
    const update = () => {
      const visible = keyboardViewport(root.clientHeight, viewport);
      if (!visible) return clear();
      root.dataset.keyboard = 'open';
      root.style.setProperty('--kb-top', `${visible.top}px`);
      root.style.setProperty('--kb-height', `${visible.height}px`);
    };
    const onResize = () => {
      update();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const scroller = scrollerSelector && root.dataset.keyboard ? document.querySelector<HTMLElement>(scrollerSelector) : null;
        if (scroller) revealCaret(scroller);
      });
    };
    update();
    viewport.addEventListener('resize', onResize);
    viewport.addEventListener('scroll', update);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', onResize);
      viewport.removeEventListener('scroll', update);
      clear();
    };
  }, [active, scrollerSelector]);
}
