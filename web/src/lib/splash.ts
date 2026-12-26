import { THEME_COLORS } from './theme';

/** 启动画面里图标的边长（CSS 像素），和 index.html 里 #splash 的一致 */
const ICON_SIZE = 88;

/** 应用可以显示了：淡出 index.html 里的启动画面，然后移除 */
export function hideSplash(): void {
  const splash = document.getElementById('splash');
  if (!splash || splash.classList.contains('is-leaving')) return;
  splash.classList.add('is-leaving');
  // 不等 transitionend：关掉动画或页面在后台时它不会触发
  setTimeout(() => splash.remove(), 250);
}

function drawStartupImage(icon: HTMLImageElement, background: string, width: number, height: number): string {
  const scale = window.devicePixelRatio;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d')!;
  const size = ICON_SIZE * scale;
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(icon, (canvas.width - size) / 2, (canvas.height - size) / 2, size, size);
  return canvas.toDataURL('image/png');
}

/**
 * iOS 从主屏幕打开时，网页加载前显示的是 apple-touch-startup-image，没有就是白屏。
 * 它要求图片和屏幕像素完全一致，为每种机型各存一张太多，这里按当前设备现画（还要有 index.html 里的
 * apple-mobile-web-app-capable 才生效）。「添加到主屏幕」时系统存下符合当时屏幕方向的一张，之后不再更新，
 * 所以只在 Safari 里（还没装成应用时）需要，底色用当前实际生效的明暗。
 */
export function addStartupImages(): void {
  // navigator.standalone 只有 iOS / iPadOS 有
  if ((navigator as Navigator & { standalone?: boolean }).standalone !== false) return;
  const icon = new Image();
  icon.onload = () => {
    const background = THEME_COLORS[document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'];
    const short = Math.min(screen.width, screen.height);
    const long = Math.max(screen.width, screen.height);
    for (const orientation of ['portrait', 'landscape'] as const) {
      const link = document.createElement('link');
      link.rel = 'apple-touch-startup-image';
      link.media = `(orientation: ${orientation})`;
      link.href = orientation === 'portrait' ? drawStartupImage(icon, background, short, long) : drawStartupImage(icon, background, long, short);
      document.head.append(link);
    }
  };
  icon.src = '/icons/icon-512.png';
}
