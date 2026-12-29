import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { mobileReleaseInfo } from '../../mobile/scripts/mobile-release-info.mjs';
import { desktopReleaseInfo } from '../../desktop/scripts/desktop-release-info.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(ROOT, '../..');
const WEB_SRC_DIR = path.resolve(REPO_ROOT, 'web/src');
const MOBILE_SRC_DIR = path.resolve(REPO_ROOT, 'mobile/src');
const DESKTOP_SRC_DIR = path.resolve(REPO_ROOT, 'desktop/src');
const SHIMS_DIR = path.resolve(ROOT, 'src/shims');
const OVERRIDES_DIR = path.resolve(ROOT, 'src/overrides');

type ShellMode = 'mobile' | 'desktop';

const MOBILE_WEB_OVERRIDES: Record<string, string> = {
  'lib/about': path.join(MOBILE_SRC_DIR, 'lib/about-mobile.ts'),
  'hooks/updates': path.join(MOBILE_SRC_DIR, 'lib/updates-mobile.ts'),
  'lib/desktopNotifications': path.join(MOBILE_SRC_DIR, 'lib/web-notifications-mobile.ts'),
  'lib/budgetFetch': path.join(MOBILE_SRC_DIR, 'lib/budget-fetch-mobile.ts'),
};

const DESKTOP_WEB_OVERRIDES: Record<string, string> = {
  'lib/about': path.join(DESKTOP_SRC_DIR, 'lib/about-desktop.ts'),
  'hooks/updates': path.join(DESKTOP_SRC_DIR, 'lib/updates-desktop.ts'),
  'lib/desktopNotifications': path.join(DESKTOP_SRC_DIR, 'lib/web-notifications-desktop.ts'),
  'lib/budgetFetch': path.join(DESKTOP_SRC_DIR, 'lib/budget-fetch-desktop.ts'),
};

/** Desktop-internal components replaced by HarmonyOS-specific versions (inapplicable UI hidden). */
const DESKTOP_LOCAL_OVERRIDES: Record<string, string> = {
  [path.join(DESKTOP_SRC_DIR, 'components/DesktopSettingsPage.tsx')]: path.join(
    OVERRIDES_DIR,
    'DesktopSettingsPage.tsx',
  ),
};

/** Mobile-internal module overrides: adapt the legacy snapshot builder to the v0.7 server shape. */
const MOBILE_LOCAL_OVERRIDES: Record<string, string> = {
  [path.join(MOBILE_SRC_DIR, 'bridge-helpers.ts')]: path.join(
    OVERRIDES_DIR,
    'mobile-bridge-helpers.ts',
  ),
};

function normalize(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Zero-intrusion module overrides, mirroring upstream mobile/desktop Vite configs:
 * - `@web/<module>` and relative imports inside `web/src` are redirected to the shell-scoped
 *   overrides (`lib/about`, `hooks/updates`, `lib/desktopNotifications`, `lib/budgetFetch`).
 * - On the desktop shell, `desktop/src/components/DesktopSettingsPage.tsx` is replaced by a
 *   HarmonyOS version that hides tray/autostart/global-hotkey controls.
 */
function harmonyOverrides(mode: ShellMode): Plugin {
  const webOverrides = mode === 'mobile' ? MOBILE_WEB_OVERRIDES : DESKTOP_WEB_OVERRIDES;
  const localOverrides = mode === 'desktop' ? DESKTOP_LOCAL_OVERRIDES : MOBILE_LOCAL_OVERRIDES;
  const webPrefix = `${normalize(WEB_SRC_DIR)}/`;
  return {
    name: 'damail-harmony-module-overrides',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer) return null;
      const cleanImporter = importer.split('?')[0];
      let target: string | null = null;
      if (source.startsWith('@web/')) {
        target = path.join(WEB_SRC_DIR, source.slice('@web/'.length));
      } else if (source.startsWith('.')) {
        target = path.resolve(path.dirname(cleanImporter), source);
      }
      if (!target) return null;
      const normalizedTarget = normalize(target);
      if (normalizedTarget.startsWith(webPrefix)) {
        const mod = normalize(path.relative(WEB_SRC_DIR, target)).replace(/\.(ts|tsx|js|mjs)$/, '');
        const hit = webOverrides[mod];
        if (hit) return hit;
      }
      for (const [from, to] of Object.entries(localOverrides)) {
        const key = normalize(from);
        const keyNoExt = key.replace(/\.(tsx?|mjs|js)$/, '');
        if (
          key === normalizedTarget ||
          keyNoExt === normalizedTarget ||
          key === `${normalizedTarget}.ts` ||
          key === `${normalizedTarget}.tsx`
        ) {
          return to;
        }
      }
      return null;
    },
  };
}

/**
 * Resolve bare package imports from `web/src`, `mobile/src` and `desktop/src` against this
 * shell's own `node_modules` so the single bundle shares exactly one copy of React / antd / etc.
 */
function harmonySharedNodeModules(): Plugin {
  const sourceDirs = [WEB_SRC_DIR, MOBILE_SRC_DIR, DESKTOP_SRC_DIR].map(normalize);
  const virtualImporter = path.join(ROOT, 'src/__harmony_virtual_importer__.ts');
  return {
    name: 'damail-harmony-shared-node-modules',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer) return null;
      if (
        source.startsWith('.') ||
        source.startsWith('/') ||
        source.startsWith('\0') ||
        source.startsWith('@web') ||
        source.startsWith('@tauri-apps') ||
        source.startsWith('node:')
      ) {
        return null;
      }
      const cleanImporter = normalize(importer.split('?')[0]);
      if (!sourceDirs.some((dir) => cleanImporter.startsWith(`${dir}/`))) return null;
      return this.resolve(source, virtualImporter, { ...options, skipSelf: true });
    },
  };
}

/** Vite names the emitted HTML after the source file; normalize to `index.html` per shell. */
function renameEmittedHtml(shell: ShellMode): Plugin {
  return {
    name: 'damail-harmony-rename-html',
    closeBundle() {
      const outDir = path.join(REPO_ROOT, 'harmony/entry/src/main/resources/rawfile/web', shell);
      const from = path.join(outDir, `index.${shell}.html`);
      const to = path.join(outDir, 'index.html');
      if (fs.existsSync(from)) {
        fs.renameSync(from, to);
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const shell: ShellMode = mode === 'desktop' ? 'desktop' : 'mobile';
  const release = shell === 'mobile' ? mobileReleaseInfo() : desktopReleaseInfo();
  const outDir = path.join(REPO_ROOT, 'harmony/entry/src/main/resources/rawfile/web', shell);
  return {
    root: ROOT,
    base: '/',
    publicDir: path.join(REPO_ROOT, shell === 'mobile' ? 'mobile/public' : 'desktop/public'),
    plugins: [harmonyOverrides(shell), harmonySharedNodeModules(), react(), renameEmittedHtml(shell)],
    define: {
      __APP_RELEASE__: JSON.stringify(release),
      __DAMAIL_HARMONY_SHELL__: JSON.stringify(shell),
    },
    resolve: {
      alias: [
        { find: '@web', replacement: WEB_SRC_DIR },
        { find: '@mobile', replacement: MOBILE_SRC_DIR },
        { find: '@desktop', replacement: DESKTOP_SRC_DIR },
        { find: '@tauri-apps/api/core', replacement: path.join(SHIMS_DIR, 'tauri-core.ts') },
        { find: '@tauri-apps/api/event', replacement: path.join(SHIMS_DIR, 'tauri-event.ts') },
        { find: /^@tauri-apps\/.*$/, replacement: path.join(SHIMS_DIR, 'tauri-noop.ts') },
      ],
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
      outDir,
      emptyOutDir: true,
      target: 'es2022',
      assetsDir: 'assets',
      cssCodeSplit: false,
      sourcemap: false,
      rollupOptions: {
        input: path.join(ROOT, shell === 'mobile' ? 'index.mobile.html' : 'index.desktop.html'),
      },
    },
    server: {
      fs: {
        allow: [REPO_ROOT],
      },
    },
  };
});
