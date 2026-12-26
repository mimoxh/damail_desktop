import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { mobileReleaseInfo } from './scripts/mobile-release-info.mjs';

const release = mobileReleaseInfo();
const WEB_SRC_DIR = path.resolve(import.meta.dirname, '../web/src');

/** Upstream web modules replaced by mobile-scoped versions, keyed by path inside `web/src` without extension. */
const WEB_OVERRIDES: Record<string, string> = Object.fromEntries(
  Object.entries({
    'lib/about': 'about-mobile.ts',
    'hooks/updates': 'updates-mobile.ts',
    'lib/desktopNotifications': 'web-notifications-mobile.ts',
    'lib/budgetFetch': 'budget-fetch-mobile.ts',
  }).map(([module, file]) => [module, path.resolve(import.meta.dirname, 'src/lib', file)]),
);

/**
 * Intercept both `@web/...` and relative imports inside `../web/src/**` targeting an overridden module so
 * the mobile bundle stays 100% isolated from upstream `gopkg-dev/damail` links, Docker server update feeds,
 * browser notifications, and native `confirm()` dialogs with zero edits to `web/`.
 */
function mobileModuleOverrides(): Plugin {
  return {
    name: 'damail-mobile-module-overrides',
    enforce: 'pre',
    resolveId(source, importer) {
      const target = source.startsWith('@web/')
        ? path.join(WEB_SRC_DIR, source.slice('@web/'.length))
        : importer && source.startsWith('.')
          ? path.resolve(path.dirname(importer), source)
          : null;
      if (!target) return null;
      const module = path.relative(WEB_SRC_DIR, target).replace(/\\/g, '/').replace(/\.(ts|tsx|js|mjs)$/, '');
      return WEB_OVERRIDES[module] ?? null;
    },
  };
}

export default defineConfig({
  root: '.',
  base: '/',
  plugins: [mobileModuleOverrides(), react()],
  define: {
    __APP_RELEASE__: JSON.stringify(release),
  },
  resolve: {
    alias: {
      '@web': WEB_SRC_DIR,
    },
    dedupe: [
      'react',
      'react-dom',
      'react-router',
      'antd',
      '@ant-design/icons',
      '@ant-design/x',
      '@ant-design/x-markdown',
      '@ant-design/x-sdk',
      '@tanstack/react-query',
      'dayjs',
      'dompurify',
    ],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    host: '127.0.0.1',
    port: 1422,
    strictPort: true,
    fs: {
      allow: [path.resolve(import.meta.dirname, '..')],
    },
  },
});
