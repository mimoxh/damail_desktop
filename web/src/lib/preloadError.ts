const KEY = 'damail.preloadReloadAt';
const MIN_GAP_MS = 60_000;

/**
 * 部署新版本后，已经打开的页面去取旧的分包会 404：刷新一次拿到新版本。
 * 一分钟内只自动刷新一次，免得服务器本身有问题时反复刷新；离线时不刷新。
 */
export function reloadOnPreloadError(): void {
  window.addEventListener('vite:preloadError', () => {
    if (navigator.onLine === false) return;
    try {
      if (Date.now() - Number(sessionStorage.getItem(KEY)) < MIN_GAP_MS) return;
      sessionStorage.setItem(KEY, String(Date.now()));
    } catch {
      return; // 记不住刷新过就不自动刷新
    }
    location.reload();
  });
}
