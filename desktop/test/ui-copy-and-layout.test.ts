import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { desktopReleaseInfo } from '../scripts/desktop-release-info.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.resolve(__dirname, '../src');
const TAURI_DIR = path.resolve(__dirname, '../src-tauri');

const SETTINGS_PAGES = [
  'components/ServerConnectionPage.tsx',
  'components/DesktopSettingsPage.tsx',
  'components/DesktopNotificationsPage.tsx',
] as const;

/** Strip block and line comments so we inspect strictly user-facing code/strings. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(SRC_DIR, relPath), 'utf8');
}

function listTsFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFilesRecursive(full, base));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(path.relative(base, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

describe('desktop UI copy & upstream layout alignment', () => {
  const FORBIDDEN_TERMS = [
    'Windows DPAPI',
    'DPAPI',
    'PostgreSQL 17',
    'pg_trgm',
    'pg_ctl',
    'Node.js 22',
    'Tauri v2',
    'Rust',
    'Edge WebView2',
    '本地安全回环网关',
    '回环网关',
    '基线游标',
    '原生 Win11 交互式 Toast',
    'Toast',
    '(DND)',
    '（DND）',
    '免 Docker',
    'Zero-Docker',
    'zero-Docker',
    '本机引擎',
    '已存节点',
    '管理节点',
    '当前节点',
    'Keychain',
    'WKWebView',
    'NSApplication',
  ];

  it('contains zero low-level engineering jargon or legacy globals across all of desktop/src/**', () => {
    const allSrcFiles = listTsFilesRecursive(SRC_DIR);
    assert.ok(allSrcFiles.length >= 15, `Expected >=15 TS/TSX files in desktop/src, found ${allSrcFiles.length}`);

    for (const rel of allSrcFiles) {
      const code = stripComments(readSrc(rel));
      for (const term of FORBIDDEN_TERMS) {
        assert.equal(
          code.includes(term),
          false,
          `Forbidden jargon "${term}" found in desktop/src/${rel}`,
        );
      }
      if (rel.endsWith('.tsx') || rel === 'lib/desktop-errors.ts') {
        assert.equal(
          code.includes('Loopback'),
          false,
          `Forbidden jargon "Loopback" found in user-facing file desktop/src/${rel}`,
        );
      }
      assert.equal(
        code.includes('window.__TAURI__'),
        false,
        `Raw window.__TAURI__ access must not exist in desktop/src/${rel} (use @tauri-apps/api)`,
      );
      assert.equal(
        code.includes('clearRecentNotifications'),
        false,
        `Dead command clearRecentNotifications must not exist in desktop/src/${rel}`,
      );
    }
  });

  it('aligns all three new desktop pages 1:1 with upstream SettingsPage / Card / SettingRow', () => {
    const LEGACY_NESTED_CLASSES = [
      'desktop-settings-wrap',
      'desktop-settings-section',
      'desktop-settings-section-title',
      'desktop-profile-row',
      'desktop-account-notify-row',
      'desktop-recent-notif-row',
      'desktop-otp-row',
    ];

    for (const rel of SETTINGS_PAGES) {
      const code = stripComments(readSrc(rel));
      assert.match(code, /<SettingsPage\b/, `${rel} must use upstream <SettingsPage>`);
      assert.match(code, /<Card\b/, `${rel} must use upstream AntD <Card size="small">`);
      assert.match(code, /<SettingRow\b/, `${rel} must use upstream <SettingRow>`);
      assert.match(code, /className="setting-rows"/, `${rel} must use upstream .setting-rows container`);

      for (const cls of LEGACY_NESTED_CLASSES) {
        assert.equal(
          code.includes(cls),
          false,
          `Legacy nested class "${cls}" must not exist in ${rel}`,
        );
      }
    }

    // ServerConnectionPage must not nest .desktop-standalone-card inside a Card
    const conn = stripComments(readSrc('components/ServerConnectionPage.tsx'));
    assert.equal(conn.includes('desktop-standalone-card'), false);

    // ServerConnectionPage buttons must use default AntD size (size="small" only inside Alert action, matching upstream)
    const smallBtnMatches = conn.match(/<Button\b[^>]*size="small"/g) ?? [];
    assert.equal(
      smallBtnMatches.length,
      1,
      `Expected only 1 size="small" Button (inside error Alert action) in ServerConnectionPage.tsx, found ${smallBtnMatches.length}`,
    );
    assert.match(conn, /type="text"[\s\S]*?icon=\{<EditOutlined \/>\}/);
    assert.match(conn, /type="text"[\s\S]*?danger[\s\S]*?icon=\{<DeleteOutlined \/>\}/);

    // DesktopSettingsPage must not render a permanent blue info Alert, must use upstream .about-foot, and keep default button sizes
    const settings = stripComments(readSrc('components/DesktopSettingsPage.tsx'));
    assert.equal(/type="info"/.test(settings), false);
    assert.match(settings, /className="about-foot"/);
    assert.equal((settings.match(/<Button\b[^>]*size="small"/g) ?? []).length, 0);

    // DesktopNotificationsPage must not render Recent Verification Codes or Recent Notifications history sections
    const notify = stripComments(readSrc('components/DesktopNotificationsPage.tsx'));
    for (const removed of [
      '最近验证码',
      'Recent Verification Codes',
      '最近通知',
      'Recent Notifications',
      'recentCodes',
      'recentNotifications',
      'clearRecentNotifications',
    ]) {
      assert.equal(
        notify.includes(removed),
        false,
        `Removed history token "${removed}" must not exist in DesktopNotificationsPage.tsx`,
      );
    }
  });

  it('retains the exact Owner-approved concise zh-CN & en-US copy across all 4 pages', () => {
    const conn = readSrc('components/ServerConnectionPage.tsx');
    assert.ok(conn.includes('MCP 地址'));
    assert.ok(conn.includes('MCP Endpoint'));
    assert.ok(conn.includes('数据与主密钥'));
    assert.ok(conn.includes('Data & Master Key'));
    assert.ok(conn.includes('连接远程服务器，或直接在本机运行。'));
    assert.ok(conn.includes('Connect to a remote server or run locally on this PC.'));
    assert.ok(conn.includes('默认 8787，修改后重启生效。'));
    assert.ok(conn.includes('Default 8787; takes effect after restart.'));
    assert.ok(conn.includes('主密钥用于解密本机保存的邮箱凭证，请妥善保管，勿泄露给他人。'));
    assert.ok(conn.includes('Used to decrypt locally stored mailbox credentials. Keep it safe and never share it.'));

    const settings = readSrc('components/DesktopSettingsPage.tsx');
    assert.ok(settings.includes('开机启动、窗口行为、快捷键与版本更新。'));
    assert.ok(settings.includes('Startup, window behavior, shortcut, and updates.'));
    assert.ok(settings.includes('在任意窗口快速呼出或隐藏 DaMail。'));
    assert.ok(settings.includes('Show or hide DaMail from anywhere.'));
    assert.ok(
      settings.includes(
        '基于 gopkg-dev/damail（MIT）构建的社区桌面版，桌面端问题请反馈至 mimoxh/damail_desktop。',
      ),
    );
    assert.ok(
      settings.includes(
        'Community desktop edition based on gopkg-dev/damail (MIT). Report desktop issues to mimoxh/damail_desktop.',
      ),
    );

    const notify = readSrc('components/DesktopNotificationsPage.tsx');
    assert.ok(notify.includes('当前设备的系统通知、免打扰与提醒范围。'));
    assert.ok(notify.includes('System notifications, quiet hours, and alert filters for this PC.'));
    assert.ok(notify.includes('暂停弹窗、提示音与自动复制验证码。'));
    assert.ok(notify.includes('Pause popups, sounds, and auto-copied codes.'));
    assert.ok(notify.includes('选「仅重要邮件」时，验证码仍会正常提醒。'));
    assert.ok(notify.includes('Verification codes still notify when set to Important Only.'));

    const auth = stripComments(readSrc('components/DesktopAuthPage.tsx'));
    assert.ok(auth.includes('所有邮件与数据均保存在当前电脑。'));
    assert.ok(auth.includes('All mail and data stay on this computer.'));
    assert.ok(auth.includes('连接到你的 DaMail 服务器。'));
    assert.ok(auth.includes('Connect to your DaMail server.'));
    assert.equal(auth.includes('支持局域网 NAS、Docker 或 HTTPS 域名'), false);
  });

  it('detaches About/Changelog from upstream gopkg-dev/damail links and uses desktop version', () => {
    const about = stripComments(readSrc('components/DesktopAboutPage.tsx'));
    const changelog = stripComments(readSrc('components/DesktopChangelogPage.tsx'));
    const aboutLib = stripComments(readSrc('lib/about-desktop.ts'));
    const app = stripComments(readSrc('DesktopApp.tsx'));

    for (const [name, src] of [
      ['DesktopAboutPage.tsx', about],
      ['DesktopChangelogPage.tsx', changelog],
      ['about-desktop.ts', aboutLib],
    ] as const) {
      assert.equal(
        src.includes('https://github.com/gopkg-dev/damail'),
        false,
        `${name} must not contain clickable links to upstream gopkg-dev/damail`,
      );
    }
    assert.ok(about.includes('mimoxh/damail_desktop'));
    assert.ok(changelog.includes('mimoxh/damail_desktop'));
    assert.equal(changelog.includes('docker compose pull'), false);
    assert.match(app, /path="\/settings\/about"[\s\S]*?<DesktopAboutPage\b/);
    assert.match(app, /path="\/settings\/changelog"[\s\S]*?<DesktopChangelogPage\b/);
    assert.equal(app.includes("from '@web/pages/settings/AboutPage'"), false);
    assert.equal(app.includes("from '@web/pages/settings/ChangelogPage'"), false);

    // The desktop version comes from package.json, with the commit appended when available.
    const info = desktopReleaseInfo();
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as { version: string };
    assert.equal(info.version, info.commit ? `v${pkg.version} (${info.commit})` : `v${pkg.version}`);
  });

  it('enforces CSP, withGlobalTauri: false, 127.0.0.1 devUrl, NSIS guards, and strict SHA256 runtime preparation', () => {
    const conn = stripComments(readSrc('components/ServerConnectionPage.tsx'));
    const auth = stripComments(readSrc('components/DesktopAuthPage.tsx'));
    assert.ok(conn.includes('placeholder={SERVER_URL_PLACEHOLDER}'));
    assert.ok(auth.includes('placeholder={SERVER_URL_PLACEHOLDER}'));

    const tauriConf = JSON.parse(fs.readFileSync(path.join(TAURI_DIR, 'tauri.conf.json'), 'utf8')) as {
      build: { devUrl: string };
      app: { withGlobalTauri: boolean; security: { csp: string | null } };
    };
    assert.equal(tauriConf.app.withGlobalTauri, false, 'withGlobalTauri must be disabled (M-12)');
    assert.equal(tauriConf.build.devUrl, 'http://127.0.0.1:1420', 'devUrl must align with Vite 127.0.0.1:1420 (s-4)');
    assert.equal(typeof tauriConf.app.security.csp, 'string', 'CSP must be explicitly configured (M-12)');
    assert.ok(tauriConf.app.security.csp!.includes("default-src 'self'"));
    assert.ok(tauriConf.app.security.csp!.includes('http://ipc.localhost'));

    const indexHtml = fs.readFileSync(path.join(DESKTOP_DIR, 'index.html'), 'utf8');
    assert.equal(/<script>(?!\s*<\/script>)/.test(indexHtml), false, 'index.html must not contain inline scripts under strict CSP');
    assert.ok(indexHtml.includes('src="/theme-boot.js"'));
    assert.ok(fs.existsSync(path.join(DESKTOP_DIR, 'public', 'theme-boot.js')));

    const prepareScript = fs.readFileSync(
      path.join(DESKTOP_DIR, 'scripts', 'prepare-standalone-runtime.mjs'),
      'utf8',
    );
    assert.ok(prepareScript.includes('assertValidSha256'), 'prepare-standalone-runtime must enforce non-empty SHA256 (M-18)');
    assert.ok(prepareScript.includes('serverBundleSha256'));
    assert.ok(prepareScript.includes('nodeSha256'));
    assert.ok(prepareScript.includes('pgSha256'));
    assert.equal(prepareScript.includes("path.join(serverDir, 'dist'"), false, 'must never write into upstream server/dist');
    assert.ok(
      prepareScript.includes("cpSync(drizzleSrc, path.join(outServerDir, 'drizzle'), { recursive: true })"),
      'prepare-standalone-runtime must dynamically copy full server/drizzle directory without hardcoded migration lists',
    );
    assert.ok(
      prepareScript.includes('__DAMAIL_BUILD__'),
      'standalone server bundle must embed __DAMAIL_BUILD__ (same define as server/scripts/build.mjs)',
    );

    const drizzleDir = path.resolve(DESKTOP_DIR, '..', 'server', 'drizzle');
    assert.ok(fs.existsSync(path.join(drizzleDir, '0028_sender_aliases.sql')));
    assert.ok(fs.existsSync(path.join(drizzleDir, '0029_insight_reply_dismissed.sql')));
    const journal = JSON.parse(
      fs.readFileSync(path.join(drizzleDir, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: Array<{ tag: string }> };
    const tags = new Set(journal.entries.map((e) => e.tag));
    assert.ok(tags.has('0028_sender_aliases'));
    assert.ok(tags.has('0029_insight_reply_dismissed'));
    assert.ok(tags.has('0030_mail_threads'));
    assert.ok(tags.has('0033_removed_messages'));
    assert.ok(tags.has('0034_unsubscribe_draft'));
    assert.ok(tags.has('0035_message_grams'));

    const hooks = fs.readFileSync(path.join(TAURI_DIR, 'nsis/hooks.nsh'), 'utf8');
    assert.match(hooks, /!macro NSIS_HOOK_PREINSTALL/);
    assert.match(hooks, /!macro NSIS_HOOK_PREUNINSTALL/);
    assert.ok(hooks.includes('IfFileExists "$INSTDIR\\damail-desktop.exe"'));
    assert.ok(hooks.includes('/TIMEOUT=30000'));
    assert.ok(hooks.includes('--shutdown-engine'));
    assert.equal(
      /powershell/i.test(hooks),
      false,
      'NSIS hook must NEVER invoke PowerShell (blocked/hung by Kaspersky/EDR on Windows 11)',
    );
    assert.equal(/taskkill\s+\/IM/i.test(hooks), false, 'NSIS hook must never globally kill by process name');
  });

  it('provides valid macOS bundle overlay config, Info.plist mailto scheme, and remote-only macOS UI guards', () => {
    const macConfPath = path.join(TAURI_DIR, 'tauri.macos.conf.json');
    assert.ok(fs.existsSync(macConfPath), 'tauri.macos.conf.json must exist');
    const macConf = JSON.parse(fs.readFileSync(macConfPath, 'utf8')) as {
      bundle: {
        targets: string[];
        icon: string[];
        resources: unknown;
        macOS: { minimumSystemVersion: string; infoPlist: string };
      };
    };
    assert.deepEqual(macConf.bundle.targets, ['app', 'dmg']);
    assert.ok(macConf.bundle.icon.includes('icons/icon.icns'));
    assert.deepEqual(macConf.bundle.resources, [], 'macOS bundle must exclude Windows standalone resources');
    assert.equal(macConf.bundle.macOS.minimumSystemVersion, '13.0');
    assert.equal(macConf.bundle.macOS.infoPlist, 'Info.plist');

    const plistPath = path.join(TAURI_DIR, 'Info.plist');
    assert.ok(fs.existsSync(plistPath), 'Info.plist must exist');
    const plist = fs.readFileSync(plistPath, 'utf8');
    assert.ok(plist.includes('<key>CFBundleURLTypes</key>'));
    assert.ok(plist.includes('<string>mailto</string>'));
    assert.ok(fs.existsSync(path.join(TAURI_DIR, 'icons', 'icon.icns')), 'icon.icns must be generated');

    const titlebar = stripComments(readSrc('components/DesktopTitleBar.tsx'));
    assert.ok(titlebar.includes('!isMac'));
    assert.ok(titlebar.includes('is-macos'));
    assert.ok(titlebar.includes('is-fullscreen'));

    const settings = stripComments(readSrc('components/DesktopSettingsPage.tsx'));
    assert.ok(settings.includes('隐藏到菜单栏'));
    assert.ok(settings.includes('Hide to Menu Bar'));

    const notify = stripComments(readSrc('components/DesktopNotificationsPage.tsx'));
    assert.ok(notify.includes('程序坞未读角标'));
    assert.ok(notify.includes('Dock Unread Badge'));
    assert.ok(notify.includes('System notifications, quiet hours, and alert filters for this Mac.'));

    const auth = stripComments(readSrc('components/DesktopAuthPage.tsx'));
    assert.ok(auth.includes('standaloneSupported'));

    const conn = stripComments(readSrc('components/ServerConnectionPage.tsx'));
    assert.ok(conn.includes('standaloneSupported'));
    assert.ok(conn.includes('管理已保存的远程 DaMail 服务器连接。'));
    assert.ok(conn.includes('Manage your saved remote DaMail server connections.'));

    const about = stripComments(readSrc('components/DesktopAboutPage.tsx'));
    assert.ok(about.includes('Copyright (c) 2026 Karen'));
  });

  it('loads upstream responsive styles before desktop.css and replaces browser-only web modules', async () => {
    const main = readSrc('main.tsx');
    for (const sheet of ['foundation', 'mail', 'compose', 'core-pages', 'settings']) {
      // SettingsPage takes all of its padding from mobile-foundation.css, also in wide windows
      assert.ok(main.includes(`'@web/styles/mobile-${sheet}.css'`), `main.tsx must load mobile-${sheet}.css`);
    }
    assert.ok(main.indexOf('mobile-settings.css') < main.indexOf("'./desktop.css'"));

    const css = readSrc('desktop.css');
    assert.match(css, /\.auth-compact-logo\s*\{\s*display:\s*none/);
    assert.ok(css.includes('.ant-drawer:not(.tablet-nav-drawer) .ant-drawer-mask'));

    const config = fs.readFileSync(path.join(DESKTOP_DIR, 'vite.config.ts'), 'utf8');
    for (const [module, file] of [
      ['lib/about', 'about-desktop.ts'],
      ['hooks/updates', 'updates-desktop.ts'],
      ['lib/desktopNotifications', 'web-notifications-desktop.ts'],
      ['lib/budgetFetch', 'budget-fetch-desktop.ts'],
    ] as const) {
      assert.ok(config.includes(`'${module}': '${file}'`));
      assert.ok(fs.existsSync(path.join(SRC_DIR, 'lib', file)));
      const web = path.join(DESKTOP_DIR, '../web/src', module);
      assert.ok(fs.existsSync(`${web}.ts`) || fs.existsSync(`${web}.tsx`), `upstream moved ${module}`);
    }

    // The native notification center already alerts; the webview must never raise a second one
    const notifications = await import('../src/lib/web-notifications-desktop.ts');
    assert.equal(notifications.desktopPermission(), 'unsupported');
  });

  it('confirms an exhausted AI budget through the in-app dialog and resends only that request', async () => {
    const { budgetFetch, setBudgetConfirm } = await import('../src/lib/budget-fetch-desktop.ts');
    const original = globalThis.fetch;
    const sent: Array<string | null> = [];
    globalThis.fetch = (async (_input: unknown, init: RequestInit) => {
      const confirmed = new Headers(init.headers).get('X-DaMail-AI-Budget');
      sent.push(confirmed);
      return confirmed
        ? new Response('{}')
        : new Response('{}', { status: 409, headers: { 'X-DaMail-AI-Budget': 'exhausted' } });
    }) as typeof fetch;
    const silentWebview = () => false;
    try {
      assert.equal((await budgetFetch('/x', {}, silentWebview)).status, 409);
      setBudgetConfirm(async () => false);
      assert.equal((await budgetFetch('/x', {}, silentWebview)).status, 409);
      assert.deepEqual(sent, [null, null]);
      setBudgetConfirm(async () => true);
      assert.equal((await budgetFetch('/x', {}, silentWebview)).status, 200);
      assert.deepEqual(sent, [null, null, null, 'confirm']);
    } finally {
      setBudgetConfirm(null);
      globalThis.fetch = original;
    }
  });
});
