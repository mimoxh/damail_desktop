import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { desktopReleaseInfo } from '../scripts/desktop-release-info.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');
const TAURI_DIR = path.resolve(__dirname, '../src-tauri');

const UI_FILES = [
  'standalone-helpers.ts',
  'components/ServerConnectionPage.tsx',
  'components/DesktopSettingsPage.tsx',
  'components/DesktopNotificationsPage.tsx',
  'components/DesktopAuthPage.tsx',
  'components/DesktopAboutPage.tsx',
  'components/DesktopChangelogPage.tsx',
] as const;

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

describe('desktop UI copy & upstream layout alignment', () => {
  const FORBIDDEN_TERMS = [
    'Windows DPAPI',
    'DPAPI',
    'PostgreSQL 17',
    'pg_trgm',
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
  ];

  it('contains zero low-level engineering jargon in user-facing UI code', () => {
    for (const rel of UI_FILES) {
      const code = stripComments(readSrc(rel));
      for (const term of FORBIDDEN_TERMS) {
        assert.equal(
          code.includes(term),
          false,
          `Forbidden jargon "${term}" found in ${rel}`,
        );
      }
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

    // DesktopSettingsPage must not render a permanent blue info Alert, and must use upstream .about-foot
    const settings = stripComments(readSrc('components/DesktopSettingsPage.tsx'));
    assert.equal(/type="info"/.test(settings), false);
    assert.match(settings, /className="about-foot"/);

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

    // Desktop release metadata uses desktop/package.json version, never inherited upstream v0.5.0+N
    const info = desktopReleaseInfo();
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as { version: string };
    assert.ok(
      info.version.startsWith(`v${pkg.version}`),
      `Expected desktop version starting with v${pkg.version}, got ${info.version}`,
    );
    assert.equal(/v0\.5\./.test(info.version), false, `Must not expose upstream tag: ${info.version}`);
  });

  it('unifies URL placeholders across Login and Server Connection pages and guards NSIS hooks', () => {
    const conn = stripComments(readSrc('components/ServerConnectionPage.tsx'));
    const auth = stripComments(readSrc('components/DesktopAuthPage.tsx'));
    assert.ok(conn.includes('placeholder={SERVER_URL_PLACEHOLDER}'));
    assert.ok(auth.includes('placeholder={SERVER_URL_PLACEHOLDER}'));

    const hooks = fs.readFileSync(path.join(TAURI_DIR, 'nsis/hooks.nsh'), 'utf8');
    assert.match(hooks, /!macro NSIS_HOOK_PREINSTALL/);
    assert.match(hooks, /!macro NSIS_HOOK_PREUNINSTALL/);
    assert.ok(hooks.includes('--shutdown-engine'));
    assert.ok(hooks.includes('StartsWith'));
    assert.equal(/taskkill\s+\/IM/i.test(hooks), false, 'NSIS hook must never globally kill by process name');
  });
});
