import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { mobileReleaseInfo } from './scripts/mobile-release-info.mjs';

const release = mobileReleaseInfo();
const WEB_SRC_DIR = path.resolve(import.meta.dirname, '../web/src');
const ABOUT_MOBILE = path.resolve(import.meta.dirname, 'src/lib/about-mobile.ts');
const UPDATES_MOBILE = path.resolve(import.meta.dirname, 'src/lib/updates-mobile.ts');

/**
 * Intercept both `@web/...` and relative imports inside `../web/src/**` targeting
 * `lib/about` or `hooks/updates` so the mobile bundle stays 100% isolated from
 * upstream `gopkg-dev/damail` links and Docker server update feeds with zero edits to `web/`.
 */
function mobileModuleOverrides(): Plugin {
  const aboutTarget = path.normalize(path.join(WEB_SRC_DIR, 'lib/about'));
  const updatesTarget = path.normalize(path.join(WEB_SRC_DIR, 'hooks/updates'));

  return {
    name: 'damail-mobile-module-overrides',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === '@web/lib/about' || source === '@web/lib/about.ts') {
        return ABOUT_MOBILE;
      }
      if (source === '@web/hooks/updates' || source === '@web/hooks/updates.ts') {
        return UPDATES_MOBILE;
      }
      if (importer && source.startsWith('.')) {
        const resolved = path
          .normalize(path.resolve(path.dirname(importer), source))
          .replace(/\.(ts|tsx|js|mjs)$/, '');
        if (resolved === aboutTarget) return ABOUT_MOBILE;
        if (resolved === updatesTarget) return UPDATES_MOBILE;
      }
      return null;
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
      '@web/lib/about': ABOUT_MOBILE,
      '@web/hooks/updates': UPDATES_MOBILE,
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
