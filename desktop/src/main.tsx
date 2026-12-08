import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { XProvider } from '@ant-design/x';
import enUSX from '@ant-design/x/locale/en_US';
import zhCNX from '@ant-design/x/locale/zh_CN';
import { App as AntApp, theme } from 'antd';
import enUS from 'antd/locale/en_US';
import zhCN from 'antd/locale/zh_CN';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { useLocale } from '@web/i18n';
import {
  BORDER_TOKENS,
  RADIUS,
  useAccent,
  useBorder,
  useComponentSize,
  useDarkMode,
  useMotion,
  useRadius,
} from '@web/lib/theme';
import '@web/styles.css';
import './desktop.css';
import { clearNonAuthQueries, isUnauthorizedError } from './cache-helpers';
import { desktopApi, hasTauri } from './desktop-api';
import { DesktopApp } from './DesktopApp';

let handlingUnauthorized = false;

function handleSessionUnauthorized(error: unknown, skip = false) {
  if (skip || !isUnauthorizedError(error) || handlingUnauthorized) return;
  const authData = queryClient.getQueryData<{ user?: unknown | null }>(['auth']);
  // Only fall back when currently inside an authenticated session (never interfere with login form 401)
  if (!authData?.user) return;
  handlingUnauthorized = true;
  void (async () => {
    try {
      if (hasTauri()) {
        await desktopApi.clearActiveSession().catch(() => {});
      }
      await clearNonAuthQueries(queryClient);
      queryClient.setQueryData(['auth'], { needsSetup: false, user: null });
      await queryClient.invalidateQueries({ queryKey: ['auth'] });
    } finally {
      handlingUnauthorized = false;
    }
  })();
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      handleSessionUnauthorized(error, query.queryKey[0] === 'auth');
    },
  }),
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      const mKey = mutation.options.mutationKey?.[0];
      const isAuthLogin = mKey === 'auth-login' || mKey === 'auth-setup';
      handleSessionUnauthorized(error, isAuthLogin);
    },
  }),
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => !isUnauthorizedError(error) && failureCount < 1,
      refetchOnWindowFocus: false,
      staleTime: 10_000,
    },
  },
});

function Root() {
  const dark = useDarkMode();
  const accent = useAccent();
  const componentSize = useComponentSize();
  const r = RADIUS[useRadius()].scale;
  const border = BORDER_TOKENS[dark ? 'dark' : 'light'][useBorder()];
  const locale = useLocale();
  const motion = useMotion();

  return (
    <XProvider
      locale={locale === 'zh-CN' ? { ...zhCN, ...zhCNX } : { ...enUS, ...enUSX }}
      tag={{ variant: 'outlined' }}
      componentSize={componentSize}
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: { colorPrimary: accent, borderRadius: Math.round(6 * r), motion, ...border },
        components: {
          Segmented: {
            trackBg: 'var(--mh-nav-hover)',
            trackPadding: 3,
            itemColor: 'var(--mh-nav-text)',
            itemHoverColor: 'var(--mh-nav-text-strong)',
            itemHoverBg: 'var(--mh-nav-hover)',
            itemActiveBg: 'var(--mh-nav-hover)',
            itemSelectedBg: 'var(--mh-nav-active)',
            itemSelectedColor: 'var(--mh-nav-text-strong)',
            borderRadius: Math.round(9 * r),
            borderRadiusSM: Math.round(7 * r),
            borderRadiusXS: Math.round(6 * r),
          },
          Pagination: {
            itemSizeSM: 30,
            itemBg: 'transparent',
            itemActiveBg: 'transparent',
            itemLinkBg: 'transparent',
          },
          Table: {
            cellPaddingBlock: 12,
            cellPaddingBlockMD: 10,
            headerColor: dark ? 'rgba(255, 255, 255, 0.65)' : 'rgba(0, 0, 0, 0.65)',
            headerSplitColor: 'transparent',
          },
        },
      }}
    >
      <AntApp style={{ height: '100%' }}>
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <DesktopApp key={locale} />
          </BrowserRouter>
        </QueryClientProvider>
      </AntApp>
    </XProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
