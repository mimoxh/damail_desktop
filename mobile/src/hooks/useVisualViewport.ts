import { useEffect } from 'react';

/**
 * Syncs `window.visualViewport` metrics into CSS custom properties (`--mobile-vvh` and `--mobile-kb-inset`)
 * so full-screen compose sheets and bottom toolbars stay visible above the mobile soft keyboard.
 */
export function useVisualViewport() {
  useEffect(() => {
    const root = document.documentElement;
    const update = () => {
      const vv = window.visualViewport;
      const height = vv ? Math.round(vv.height) : window.innerHeight;
      const kbInset = vv
        ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))
        : 0;
      root.style.setProperty('--mobile-vvh', `${height}px`);
      root.style.setProperty('--mobile-kb-inset', `${kbInset}px`);
      root.dataset.keyboardOpen = kbInset > 80 ? '1' : '0';
    };

    update();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);

    return () => {
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
    };
  }, []);
}
