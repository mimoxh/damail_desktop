import { useCallback, useMemo, useSyncExternalStore } from 'react';

/**
 * 统一响应式断点（Desktop >= 1024px 保持不变）：
 * - Mobile: < 768px (<= 767px)
 * - Tablet: 768px – 1023px
 * - Compact: < 1024px (<= 1023px，单栏主从视图阈值)
 * - Desktop: >= 1024px
 */
export const BREAKPOINTS = {
  mobileMax: 767,
  tabletMax: 1023,
  desktopMin: 1024,
} as const;

export const MEDIA_QUERIES = {
  mobile: `(max-width: ${BREAKPOINTS.mobileMax}px)`,
  tablet: `(min-width: ${BREAKPOINTS.mobileMax + 1}px) and (max-width: ${BREAKPOINTS.tabletMax}px)`,
  compact: `(max-width: ${BREAKPOINTS.tabletMax}px)`,
  coarsePointer: '(hover: none) and (pointer: coarse)',
} as const;

export type ViewportState = {
  isMobile: boolean;
  isTablet: boolean;
  isDesktop: boolean;
  isCompact: boolean;
  isCoarsePointer: boolean;
};

type LegacyMediaQueryList = MediaQueryList & {
  addListener?: (listener: (event: MediaQueryListEvent) => void) => void;
  removeListener?: (listener: (event: MediaQueryListEvent) => void) => void;
};

function getMatchMedia(query: string): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  return window.matchMedia(query);
}

/** 同步读取当前媒体查询结果（SSR / jsdom 无 matchMedia 时回退 false） */
export function matchMediaQuery(query: string): boolean {
  return getMatchMedia(query)?.matches ?? false;
}

/** 订阅媒体查询变化，兼容现代 addEventListener 与旧版 addListener */
export function subscribeMediaQuery(query: string, onChange: () => void): () => void {
  const mql = getMatchMedia(query);
  if (!mql) return () => {};
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }
  const legacy = mql as LegacyMediaQueryList;
  if (typeof legacy.addListener === 'function') {
    legacy.addListener(onChange);
    return () => legacy.removeListener?.(onChange);
  }
  return () => {};
}

/** 按像素宽度分类视口状态（便于单测与非 DOM 场景） */
export function classifyWidth(width: number): Pick<ViewportState, 'isMobile' | 'isTablet' | 'isDesktop' | 'isCompact'> {
  const isMobile = width <= BREAKPOINTS.mobileMax;
  const isTablet = width > BREAKPOINTS.mobileMax && width <= BREAKPOINTS.tabletMax;
  const isCompact = width <= BREAKPOINTS.tabletMax;
  const isDesktop = width >= BREAKPOINTS.desktopMin;
  return { isMobile, isTablet, isDesktop, isCompact };
}

/**
 * 基于 useSyncExternalStore + matchMedia 的零首屏闪烁媒体查询 Hook。
 * 首帧同步读取 matchMedia，避免 Grid.useBreakpoint() 初次渲染返回 {} 导致的闪动。
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((cb: () => void) => subscribeMediaQuery(query, cb), [query]);
  const getSnapshot = useCallback(() => matchMediaQuery(query), [query]);
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/** Mobile: (max-width: 767px) */
export function useIsMobile(): boolean {
  return useMediaQuery(MEDIA_QUERIES.mobile);
}

/** Tablet: (min-width: 768px) and (max-width: 1023px) */
export function useIsTablet(): boolean {
  return useMediaQuery(MEDIA_QUERIES.tablet);
}

/** Compact (mobile + tablet): (max-width: 1023px) */
export function useIsCompact(): boolean {
  return useMediaQuery(MEDIA_QUERIES.compact);
}

/** Coarse touch pointer: (hover: none) and (pointer: coarse) */
export function useIsCoarsePointer(): boolean {
  return useMediaQuery(MEDIA_QUERIES.coarsePointer);
}

/** 聚合视口信息 */
export function useViewport(): ViewportState {
  const isMobile = useIsMobile();
  const isTablet = useIsTablet();
  const isCompact = useIsCompact();
  const isCoarsePointer = useIsCoarsePointer();
  return useMemo(
    () => ({
      isMobile,
      isTablet,
      isDesktop: !isCompact,
      isCompact,
      isCoarsePointer,
    }),
    [isMobile, isTablet, isCompact, isCoarsePointer],
  );
}
