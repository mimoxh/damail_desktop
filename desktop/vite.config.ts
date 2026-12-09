import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { desktopReleaseInfo } from './scripts/desktop-release-info.mjs';

const release = desktopReleaseInfo();
const WEB_SRC_DIR = path.resolve(import.meta.dirname, '../web/src');
const ABOUT_DESKTOP = path.resolve(import.meta.dirname, 'src/lib/about-desktop.ts');
const UPDATES_DESKTOP = path.resolve(import.meta.dirname, 'src/lib/updates-desktop.ts');

/**
 * Intercept both `@web/...` and relative imports inside `../web/src/**` targeting
 * `lib/about` or `hooks/updates` so the desktop bundle stays 100% isolated from
 * upstream `gopkg-dev/damail` links and Docker server update feeds with zero edits to `web/`.
 */
function desktopModuleOverrides(): Plugin {
  const aboutTarget = path.normalize(path.join(WEB_SRC_DIR, 'lib/about'));
  const updatesTarget = path.normalize(path.join(WEB_SRC_DIR, 'hooks/updates'));

  return {
    name: 'damail-desktop-module-overrides',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === '@web/lib/about' || source === '@web/lib/about.ts') {
        return ABOUT_DESKTOP;
      }
      if (source === '@web/hooks/updates' || source === '@web/hooks/updates.ts') {
        return UPDATES_DESKTOP;
      }
      if (importer && source.startsWith('.')) {
        const resolved = path
          .normalize(path.resolve(path.dirname(importer), source))
          .replace(/\.(ts|tsx|js|mjs)$/, '');
        if (resolved === aboutTarget) return ABOUT_DESKTOP;
        if (resolved === updatesTarget) return UPDATES_DESKTOP;
      }
      return null;
    },
  };
}

export default defineConfig({
  root: '.',
  base: '/',
  plugins: [desktopModuleOverrides(), react()],
  define: {
    __APP_RELEASE__: JSON.stringify(release),
  },
  resolve: {
    alias: {
      '@web/lib/about': ABOUT_DESKTOP,
      '@web/hooks/updates': UPDATES_DESKTOP,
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
    port: 1420,
    strictPort: true,
    fs: {
      allow: [path.resolve(import.meta.dirname, '..')],
    },
  },
});
