/**
 * 视口断点与媒体查询 Hook 纯逻辑测试（web/src/hooks/viewport.ts）
 * 用 Node 原生测试运行：pnpm --filter web test
 */
import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BREAKPOINTS,
  MEDIA_QUERIES,
  classifyWidth,
  matchMediaQuery,
  subscribeMediaQuery,
  useIsCoarsePointer,
  useIsCompact,
  useIsMobile,
  useIsTablet,
  useViewport,
} from '../src/hooks/viewport.ts';

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

function setMockWindow(win: unknown) {
  Object.defineProperty(globalThis, 'window', {
    value: win,
    configurable: true,
    writable: true,
  });
}

function restoreWindow() {
  if (originalWindow) {
    Object.defineProperty(globalThis, 'window', originalWindow);
  } else {
    delete (globalThis as Record<string, unknown>).window;
  }
}

afterEach(() => {
  restoreWindow();
});

describe('BREAKPOINTS & MEDIA_QUERIES', () => {
  test('断点边界连续无空隙、无重叠', () => {
    assert.deepEqual(BREAKPOINTS, {
      mobileMax: 767,
      tabletMax: 1023,
      desktopMin: 1024,
    });
    assert.equal(BREAKPOINTS.tabletMax + 1, BREAKPOINTS.desktopMin);
    assert.equal(MEDIA_QUERIES.mobile, '(max-width: 767px)');
    assert.equal(MEDIA_QUERIES.tablet, '(min-width: 768px) and (max-width: 1023px)');
    assert.equal(MEDIA_QUERIES.compact, '(max-width: 1023px)');
    assert.equal(MEDIA_QUERIES.coarsePointer, '(hover: none) and (pointer: coarse)');
  });

  test('classifyWidth 准确划分 mobile / tablet / compact / desktop', () => {
    assert.deepEqual(classifyWidth(375), { isMobile: true, isTablet: false, isCompact: true, isDesktop: false });
    assert.deepEqual(classifyWidth(390), { isMobile: true, isTablet: false, isCompact: true, isDesktop: false });
    assert.deepEqual(classifyWidth(767), { isMobile: true, isTablet: false, isCompact: true, isDesktop: false });

    assert.deepEqual(classifyWidth(768), { isMobile: false, isTablet: true, isCompact: true, isDesktop: false });
    assert.deepEqual(classifyWidth(1023), { isMobile: false, isTablet: true, isCompact: true, isDesktop: false });

    assert.deepEqual(classifyWidth(1024), { isMobile: false, isTablet: false, isCompact: false, isDesktop: true });
    assert.deepEqual(classifyWidth(1440), { isMobile: false, isTablet: false, isCompact: false, isDesktop: true });
  });
});

describe('matchMediaQuery & subscribeMediaQuery', () => {
  test('无 window 或无 matchMedia 时安全回退为 false', () => {
    setMockWindow(undefined);
    assert.equal(matchMediaQuery(MEDIA_QUERIES.mobile), false);
    const unsub1 = subscribeMediaQuery(MEDIA_QUERIES.mobile, () => {
      assert.fail('should not trigger without window');
    });
    unsub1();

    setMockWindow({});
    assert.equal(matchMediaQuery(MEDIA_QUERIES.compact), false);
    const unsub2 = subscribeMediaQuery(MEDIA_QUERIES.compact, () => {
      assert.fail('should not trigger without matchMedia');
    });
    unsub2();
  });

  test('现代 matchMedia（addEventListener / removeEventListener）同步匹配并响应变更', () => {
    const state = new Map<string, boolean>([
      [MEDIA_QUERIES.mobile, true],
      [MEDIA_QUERIES.tablet, false],
      [MEDIA_QUERIES.compact, true],
      [MEDIA_QUERIES.coarsePointer, true],
    ]);
    const listeners = new Map<string, Set<() => void>>();

    setMockWindow({
      matchMedia: (query: string) => ({
        media: query,
        get matches() {
          return state.get(query) ?? false;
        },
        addEventListener: (type: string, cb: () => void) => {
          if (type !== 'change') return;
          if (!listeners.has(query)) listeners.set(query, new Set());
          listeners.get(query)!.add(cb);
        },
        removeEventListener: (type: string, cb: () => void) => {
          if (type !== 'change') return;
          listeners.get(query)?.delete(cb);
        },
      }),
    });

    assert.equal(matchMediaQuery(MEDIA_QUERIES.mobile), true);
    assert.equal(matchMediaQuery(MEDIA_QUERIES.tablet), false);
    assert.equal(matchMediaQuery(MEDIA_QUERIES.compact), true);
    assert.equal(matchMediaQuery(MEDIA_QUERIES.coarsePointer), true);

    let hits = 0;
    const unsub = subscribeMediaQuery(MEDIA_QUERIES.mobile, () => {
      hits += 1;
    });

    state.set(MEDIA_QUERIES.mobile, false);
    for (const cb of listeners.get(MEDIA_QUERIES.mobile) ?? []) cb();
    assert.equal(hits, 1);
    assert.equal(matchMediaQuery(MEDIA_QUERIES.mobile), false);

    unsub();
    state.set(MEDIA_QUERIES.mobile, true);
    for (const cb of listeners.get(MEDIA_QUERIES.mobile) ?? []) cb();
    assert.equal(hits, 1);
  });

  test('旧版 matchMedia（addListener / removeListener）也能正常订阅与退订', () => {
    const cbs = new Set<() => void>();
    let matched = false;

    setMockWindow({
      matchMedia: (query: string) => ({
        media: query,
        get matches() {
          return matched;
        },
        addListener: (cb: () => void) => cbs.add(cb),
        removeListener: (cb: () => void) => cbs.delete(cb),
      }),
    });

    let hits = 0;
    const unsub = subscribeMediaQuery(MEDIA_QUERIES.tablet, () => {
      hits += 1;
    });

    matched = true;
    for (const cb of cbs) cb();
    assert.equal(hits, 1);
    assert.equal(matchMediaQuery(MEDIA_QUERIES.tablet), true);

    unsub();
    assert.equal(cbs.size, 0);
  });
});

describe('viewport hooks SSR 渲染安全性', () => {
  test('在无 window 环境下 renderToStaticMarkup 返回桌面默认状态不报错', () => {
    setMockWindow(undefined);

    function Probe() {
      const mobile = useIsMobile();
      const tablet = useIsTablet();
      const compact = useIsCompact();
      const coarse = useIsCoarsePointer();
      const vp = useViewport();
      return createElement('div', null, JSON.stringify({ mobile, tablet, compact, coarse, vp }));
    }

    const html = renderToStaticMarkup(createElement(Probe));
    const json = html.replace(/^<div>|<\/div>$/g, '').replaceAll('&quot;', '"');
    const parsed = JSON.parse(json) as {
      mobile: boolean;
      tablet: boolean;
      compact: boolean;
      coarse: boolean;
      vp: ReturnType<typeof useViewport>;
    };

    assert.equal(parsed.mobile, false);
    assert.equal(parsed.tablet, false);
    assert.equal(parsed.compact, false);
    assert.equal(parsed.coarse, false);
    assert.deepEqual(parsed.vp, {
      isMobile: false,
      isTablet: false,
      isDesktop: true,
      isCompact: false,
      isCoarsePointer: false,
    });
  });
});
