import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { mobileReleaseInfo } from '../scripts/mobile-release-info.mjs';
import {
  NETWORK_SECURITY_CONFIG_XML,
  patchAndroidManifestXml,
} from '../scripts/patch-android-project.mjs';
import { patchIosInfoPlistXml } from '../scripts/patch-ios-project.mjs';
import { buildMailSnapshot, evaluateSnapshotFetchResponses, selectSendingAccountId } from '../src/bridge-helpers.ts';
import {
  extractLocalizedReleaseNotes,
  filterMobileReleases,
  isCommunityClientTag,
  isMobileReleaseTag,
} from '../src/lib/about-mobile.ts';
import { localizeMobileError } from '../src/lib/mobile-errors.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.resolve(__dirname, '../src');
const TAURI_DIR = path.resolve(__dirname, '../src-tauri');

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

describe('mobile UI copy purity & bilingual localization', () => {
  const FORBIDDEN_TERMS = [
    'Keychain',
    'WKWebView',
    'NSApplication',
    'Android Keystore',
    'Loopback',
    'Capacitor',
    'DPAPI',
    'WebView2',
    'PostgreSQL',
    'pg_trgm',
    'pg_ctl',
    'Node.js 22',
    'Tauri v2',
    'Rust',
    '回环网关',
    '基线游标',
    'Toast',
    '免 Docker',
    'Zero-Docker',
    'zero-Docker',
    '本机引擎',
  ];

  it('contains zero low-level engineering jargon or raw __TAURI__ globals in user-facing mobile/src/**', () => {
    const files = listTsFilesRecursive(SRC_DIR);
    assert.ok(files.length >= 12, `Expected >=12 TS/TSX files in mobile/src, found ${files.length}`);

    for (const rel of files) {
      const code = stripComments(readSrc(rel));
      assert.equal(
        code.includes('window.__TAURI__'),
        false,
        `Raw window.__TAURI__ access must not exist in mobile/src/${rel}`,
      );
      if (rel.endsWith('.tsx') || rel === 'lib/mobile-errors.ts' || rel === 'lib/about-mobile.ts') {
        for (const term of FORBIDDEN_TERMS) {
          assert.equal(
            code.includes(term),
            false,
            `Forbidden jargon "${term}" found in user-facing mobile/src/${rel}`,
          );
        }
        // Also ensure bare "Tauri" never appears in user-facing copy
        assert.equal(
          /\bTauri\b/.test(code),
          false,
          `Forbidden jargon "Tauri" found in user-facing mobile/src/${rel}`,
        );
      }
    }
  });

  it('localizes all structured backend errors cleanly into zh-CN and en-US with zero CJK or jargon leaks', () => {
    const codes = [
      '[dm:url_empty] empty',
      '[dm:url_scheme_unsupported] bad scheme',
      '[dm:probe_timeout] timeout',
      '[dm:probe_unreachable] unreachable',
      '[dm:probe_client_init_failed|tls] Failed to initialize HTTP client',
      '[dm:probe_cross_origin_redirect|https://mail2.example] redirect',
      '[dm:probe_not_damail|404] not damail',
      '[dm:gateway_bind_failed|eaddrinuse] Failed to bind local loopback gateway port',
      '[dm:gateway_body_too_large] Request body exceeds 128 MiB limit',
      '[dm:gateway_proxy_failed|reset] Proxy request failed',
      '[dm:cookie_serialize_failed|json] Failed to serialize session data',
      '[dm:cred_invalid_header] Invalid encrypted credential header',
      '[dm:capability_failed|cap] Failed to authorize loopback gateway',
      '[dm:notify_permission_denied] denied',
      '[dm:download_too_large] too large',
      '[dm:update_network_failed|offline] offline',
      '[dm:cred_encrypt_failed|err] enc failed',
    ];
    const hasCjk = (s: string) => /[\u4e00-\u9fff]/.test(s);

    for (const raw of codes) {
      const zhText = localizeMobileError(raw, true);
      const enText = localizeMobileError(raw, false);
      assert.ok(hasCjk(zhText), `Expected Chinese message for ${raw}, got: ${zhText}`);
      assert.equal(zhText.includes('[dm:'), false, `Raw error tag leaked in zh: ${zhText}`);
      assert.equal(zhText, zhText.trim());
      assert.notEqual(zhText, '操作失败，请稍后重试', `Expected explicit zh mapping for ${raw}`);
      assert.equal(hasCjk(enText), false, `Unexpected CJK in English message for ${raw}: ${enText}`);
      assert.equal(enText.includes('[dm:'), false, `Raw error tag leaked in en: ${enText}`);
      assert.notEqual(enText, 'Operation failed. Please try again.', `Expected explicit en mapping for ${raw}`);
      assert.equal(/loopback|keychain|dpapi|tauri|wkwebview/i.test(enText), false, `Jargon leaked in en: ${enText}`);
    }

    // Cross-check EVERY `[dm:<code>]` emitted by crates/damail-core and mobile/src-tauri
    const repoRoot = path.resolve(MOBILE_DIR, '..');
    const rustDirs = [
      path.join(repoRoot, 'crates', 'damail-core', 'src'),
      path.join(TAURI_DIR, 'src'),
    ];
    const discoveredCodes = new Set<string>();
    for (const dir of rustDirs) {
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith('.rs')) continue;
        const src = fs.readFileSync(path.join(dir, entry), 'utf8');
        for (const m of src.matchAll(/\[dm:([a-z0-9_]+)/g)) {
          discoveredCodes.add(m[1]!);
        }
      }
    }
    assert.ok(discoveredCodes.size >= 40, `Expected >=40 backend [dm:*] codes, found ${discoveredCodes.size}`);
    for (const code of discoveredCodes) {
      const probe = `[dm:${code}|detail] Raw backend loopback detail`;
      const zhOut = localizeMobileError(probe, true);
      const enOut = localizeMobileError(probe, false);
      assert.notEqual(zhOut, '操作失败，请稍后重试', `Missing explicit zh mapping for [dm:${code}]`);
      assert.notEqual(enOut, 'Operation failed. Please try again.', `Missing explicit en mapping for [dm:${code}]`);
      assert.equal(/loopback/i.test(enOut), false, `Raw backend detail leaked for [dm:${code}]: ${enOut}`);
    }

    // Fallback for unknown codes or raw exceptions must NEVER leak loopback/engineering jargon
    for (const rawUnknown of [
      '[dm:unknown_internal_err] Failed to bind local loopback port 127.0.0.1',
      new Error('Failed to authorize loopback gateway via Tauri IPC'),
      '   ',
    ]) {
      const zhFallback = localizeMobileError(rawUnknown, true);
      const enFallback = localizeMobileError(rawUnknown, false);
      assert.equal(zhFallback, '操作失败，请稍后重试');
      assert.equal(enFallback, 'Operation failed. Please try again.');
      assert.equal(/loopback|tauri|ipc/i.test(enFallback), false);
    }
  });
});

describe('mobile derivative compliance & upstream zero-intrusion', () => {
  it('points all repository, issue, and release links to mimoxh/damail_desktop while keeping Karen MIT attribution', () => {
    const about = stripComments(readSrc('components/MobileAboutPage.tsx'));
    const changelog = stripComments(readSrc('components/MobileChangelogPage.tsx'));
    const aboutLib = stripComments(readSrc('lib/about-mobile.ts'));
    const app = stripComments(readSrc('MobileApp.tsx'));

    for (const [name, src] of [
      ['MobileAboutPage.tsx', about],
      ['MobileChangelogPage.tsx', changelog],
      ['about-mobile.ts', aboutLib],
      ['MobileApp.tsx', app],
    ] as const) {
      assert.equal(
        src.includes('https://github.com/gopkg-dev/damail'),
        false,
        `${name} must not contain clickable links to upstream gopkg-dev/damail`,
      );
    }

    assert.ok(about.includes('Copyright (c) 2026 Karen'), 'Must retain upstream MIT copyright');
    assert.ok(about.includes('mimoxh/damail_desktop'));
    assert.ok(changelog.includes('mimoxh/damail_desktop'));
    assert.equal(app.includes("from '@web/pages/settings/AboutPage'"), false);
    assert.equal(app.includes("from '@web/pages/settings/ChangelogPage'"), false);
    assert.equal(app.includes("from '@web/components/AppLayout'"), false);

    const rel = mobileReleaseInfo();
    const pkg = JSON.parse(fs.readFileSync(path.join(MOBILE_DIR, 'package.json'), 'utf8')) as {
      version: string;
    };
    assert.equal(rel.version, `v${pkg.version}`);

    assert.equal(isMobileReleaseTag('mobile-v0.2.0'), true);
    assert.equal(isMobileReleaseTag('desktop-v0.1.0'), false);
    assert.equal(isMobileReleaseTag('v0.5.0'), false);
    assert.equal(isMobileReleaseTag('v0.6.0'), false);
    assert.equal(isMobileReleaseTag('v0.7.0'), false);
    assert.equal(isCommunityClientTag('mobile-v0.2.0'), true);
    assert.equal(isCommunityClientTag('desktop-v0.1.0'), false);
    assert.equal(isCommunityClientTag('v0.5.0'), false);

    // filterMobileReleases must exclude Windows-only desktop-v0.1.0 and upstream server tags,
    // while keeping mobile-v* tags and unified releases containing .apk/.aab/.ipa assets.
    const filtered = filterMobileReleases([
      { tag_name: 'v0.5.0', html_url: 'https://example.com', assets: [{ name: 'source.tar.gz' }] },
      {
        tag_name: 'desktop-v0.1.0',
        html_url: 'https://example.com',
        body: '中文桌面版发布说明，使用 Windows DPAPI 加密。',
        assets: [{ name: 'DaMail-Desktop-0.1.0-setup.exe' }],
      },
      {
        tag_name: 'mobile-v0.2.0',
        html_url: 'https://example.com',
        assets: [{ name: 'app.apk' }],
      },
      {
        tag_name: 'desktop-v0.7.0',
        html_url: 'https://example.com',
        assets: [{ name: 'DaMail.dmg' }, { name: 'DaMail-iOS.ipa' }],
      },
      {
        tag_name: 'mobile-v0.4.0-rc1',
        html_url: 'https://example.com',
        prerelease: true,
        assets: [{ name: 'rc.apk' }],
      },
    ]);
    assert.deepEqual(
      filtered.map((r) => r.tag_name),
      ['mobile-v0.2.0', 'desktop-v0.7.0'],
    );

    // Bilingual release note extraction: English mode gets pure English, never leaks Chinese
    const bilingualBody = [
      'DaMail mobile-v0.2.0',
      '',
      '### 新特性',
      '- 新增窄屏收件箱优化',
      '',
      '### Features',
      '- Improved narrow-screen inbox layout',
      '',
      '---',
      'Footer ignored',
    ].join('\n');
    const zhNotes = extractLocalizedReleaseNotes('mobile-v0.2.0', bilingualBody, true);
    const enNotes = extractLocalizedReleaseNotes('mobile-v0.2.0', bilingualBody, false);
    assert.ok(zhNotes);
    assert.ok(enNotes);
    assert.equal(zhNotes.sections[0]?.items[0], '新增窄屏收件箱优化');
    assert.equal(enNotes.sections[0]?.items[0], 'Improved narrow-screen inbox layout');
    assert.equal(/[\u3400-\u9fff]/.test(JSON.stringify(enNotes)), false);

    // Chinese-only release notes must return null in English mode (zero CJK leak)
    const zhOnlyBody = '### 更新说明\n- 修复已知问题';
    assert.ok(extractLocalizedReleaseNotes('mobile-v0.2.1', zhOnlyBody, true));
    assert.equal(extractLocalizedReleaseNotes('mobile-v0.2.1', zhOnlyBody, false), null);
  });
});

describe('mobile security config, CSP, Android & iOS project patchers', () => {
  it('enforces withGlobalTauri: false, strict CSP, viewport-fit=cover, and zero inline scripts', () => {
    const conf = JSON.parse(fs.readFileSync(path.join(TAURI_DIR, 'tauri.conf.json'), 'utf8')) as {
      app: { withGlobalTauri: boolean; security: { csp: string | null } };
    };
    assert.equal(conf.app.withGlobalTauri, false);
    assert.equal(typeof conf.app.security.csp, 'string');
    assert.ok(conf.app.security.csp!.includes("default-src 'self'"));
    assert.ok(conf.app.security.csp!.includes("script-src 'self'"));
    assert.equal(conf.app.security.csp!.includes("script-src 'self' 'unsafe-inline'"), false);

    const html = fs.readFileSync(path.join(MOBILE_DIR, 'index.html'), 'utf8');
    assert.ok(html.includes('viewport-fit=cover'));
    assert.ok(html.includes('src="/theme-boot.js"'));
    assert.equal(/<script>(?!\s*<\/script>)/.test(html), false);
    assert.ok(fs.existsSync(path.join(MOBILE_DIR, 'public', 'theme-boot.js')));

    const css = fs.readFileSync(path.join(SRC_DIR, 'mobile.css'), 'utf8');
    assert.ok(css.includes('env(safe-area-inset-top'));
    assert.ok(css.includes('env(safe-area-inset-bottom'));
    assert.ok(css.includes('--mobile-vvh'));
    // B-1 regression guard: .mobile-page-inner must define definite height: 100% (not only min-height: 100%)
    assert.match(css, /\.mobile-page-inner\s*\{[^}]*\bheight:\s*100%;/);
    assert.doesNotMatch(css, /\.mobile-page-inner\s*\{[^}]*\boverflow:\s*hidden/);
    // v0.7.0: upstream lays out pages, the compose window and email bodies for phones itself. Overriding the same
    // boxes here again would double the safe-area insets and fight its keyboard and scaling logic.
    for (const superseded of [
      '.compose-modal.is-narrow',
      'iframe.email-frame',
      '.mobile-canvas .settings-page',
      '.mobile-canvas .overview-page',
      ':has(> .thread-list)',
      '.account-form',
    ]) {
      assert.equal(css.includes(superseded), false, `${superseded} is handled by web/src/styles/mobile-*.css`);
    }
    assert.match(css, /\.mobile-canvas,\s*\.mobile-shell \.assistant-dock\s*\{\s*--sab:\s*0px;/);
    assert.match(css, /\.mobile-shell:not\(\.is-reading-thread\) \.mobile-canvas,[^}]*--sat:\s*0px;/);
    // Upstream styles `.mobile-topbar` globally now; our own bar must not inherit it
    assert.doesNotMatch(css, /\.mobile-topbar/);
    // auth.css no longer styles this row, but both client login pages still render it
    assert.match(css, /\.auth-compact-logo\s*\{[^}]*display:\s*flex/);
    // 4. Compose sender alias selector & portaled AntD 6 dropdown:
    //    - XProvider keeps default Select virtualization enabled globally (2,000+ model lists stay virtualized)
    //    - MobileAppLayout scopes virtual={false} only while .compose-modal is open
    //    - Email suffix wraps cleanly (no ellipsis truncation) and dropdown uses unified min(100dvh, --mobile-vvh) math
    const mainTsx = readSrc('main.tsx');
    assert.equal(
      mainTsx.includes('virtual={false}'),
      false,
      'XProvider must not globally disable Select virtualization',
    );
    for (const sheet of ['foundation', 'mail', 'compose', 'core-pages', 'settings']) {
      assert.ok(mainTsx.includes(`'@web/styles/mobile-${sheet}.css'`), `main.tsx must load mobile-${sheet}.css`);
    }
    assert.ok(mainTsx.indexOf('mobile-settings.css') < mainTsx.indexOf("'./mobile.css'"));
    const layoutTsx = readSrc('components/MobileAppLayout.tsx');
    assert.ok(layoutTsx.includes('/mail?view=archive'));
    assert.ok(layoutTsx.includes('publishIdentity(null)'));
    assert.ok(layoutTsx.includes('MobileComposeVirtualGuard'));
    assert.ok(layoutTsx.includes('<ConfigProvider virtual={!composeOpen}>'));
    assert.match(css, /(?:^|\n)\.compose-from-option\s*\{[^}]*display:\s*block\s*!important/);
    assert.match(css, /(?:^|\n)\.compose-from-option\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(
      css,
      /\.compose-from-option\s+\.compose-from-email\s*\{[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere[^}]*text-overflow:\s*clip/,
    );
    assert.equal(
      css.includes('.compose-modal.is-narrow .compose-from-option'),
      false,
      '.compose-from-option must not be restricted to .compose-modal.is-narrow because AntD Select portals options to body',
    );
    assert.match(
      css,
      /\.ant-select-dropdown:not\(\.ant-select-dropdown-hidden\):has\(\.compose-from-option\)\s*\{[^}]*--dm-avail-h:\s*min\(100dvh,\s*var\(--mobile-vvh,\s*100dvh\)\)[^}]*--dm-dd-top:[^}]*--dm-dd-max-h:[^}]*left:\s*8px\s*!important[^}]*right:\s*8px\s*!important[^}]*display:\s*flex\s*!important/,
    );
    assert.equal(
      /\.ant-select-dropdown:has\(\.compose-from-option\)\s*\{[^}]*display:\s*flex/.test(css),
      false,
      'Must guard display: flex !important with :not(.ant-select-dropdown-hidden) so closing the Select hides the popup',
    );
    assert.match(
      css,
      /\.ant-select-dropdown:not\(\.ant-select-dropdown-hidden\):has\(\.compose-from-option\)\s+\.ant-select-dropdown-list-holder[\s\S]*?overflow-y:\s*auto\s*!important/,
    );
    assert.match(
      css,
      /\.ant-select-dropdown:not\(\.ant-select-dropdown-hidden\):has\(\.compose-from-option\)\s+\.ant-select-dropdown-list-holder[\s\S]*?max-height:\s*min\(256px,\s*max\(40px,\s*calc\(var\(--dm-dd-max-h\)\s*-\s*8px\)\)\)\s*!important/,
    );
    assert.match(css, /(?:^|\n)\.ant-select-dropdown\s*\{[^}]*max-width:\s*calc\(100vw - 16px\)\s*!important/);
    assert.doesNotMatch(
      css,
      /(?:^|\n)\.ant-select-dropdown\s*\{[^}]*max-height:/,
      'Global .ant-select-dropdown must not clip scrolled list holders with outer max-height',
    );
  });

  it('replaces upstream browser notifications, budget confirm, about and update modules in the bundle', async () => {
    const config = fs.readFileSync(path.join(MOBILE_DIR, 'vite.config.ts'), 'utf8');
    for (const [module, file] of [
      ['lib/about', 'about-mobile.ts'],
      ['hooks/updates', 'updates-mobile.ts'],
      ['lib/desktopNotifications', 'web-notifications-mobile.ts'],
      ['lib/budgetFetch', 'budget-fetch-mobile.ts'],
    ] as const) {
      assert.ok(config.includes(`'${module}': '${file}'`));
      assert.ok(fs.existsSync(path.join(SRC_DIR, 'lib', file)));
      const web = path.join(MOBILE_DIR, '../web/src', module);
      assert.ok(fs.existsSync(`${web}.ts`) || fs.existsSync(`${web}.tsx`), `upstream moved ${module}`);
    }
    const notifications = await import('../src/lib/web-notifications-mobile.ts');
    assert.equal(notifications.desktopPermission(), 'unsupported');
  });

  it('enforces minimal loopback-only Android network_security_config.xml and idempotent manifest patching', () => {
    const templatePath = path.join(TAURI_DIR, 'resources', 'network_security_config.xml');
    assert.ok(fs.existsSync(templatePath));
    const nsc = fs.readFileSync(templatePath, 'utf8');
    assert.equal(nsc.replace(/\r\n/g, '\n').trim(), NETWORK_SECURITY_CONFIG_XML.trim());
    assert.ok(nsc.includes('<base-config cleartextTrafficPermitted="false" />'));
    assert.ok(nsc.includes('<domain includeSubdomains="false">127.0.0.1</domain>'));
    assert.ok(nsc.includes('<domain includeSubdomains="false">localhost</domain>'));

    const sampleManifest = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application
        android:label="@string/app_name"
        android:usesCleartextTraffic="true">
        <activity
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;

    const patchedOnce = patchAndroidManifestXml(sampleManifest);
    assert.equal(patchedOnce.includes('usesCleartextTraffic'), false, 'must remove blanket cleartext flag');
    assert.ok(patchedOnce.includes('android:networkSecurityConfig="@xml/network_security_config"'));
    assert.ok(patchedOnce.includes('android.permission.INTERNET'));
    assert.ok(patchedOnce.includes('android.permission.POST_NOTIFICATIONS'));
    assert.ok(patchedOnce.includes('android:windowSoftInputMode="adjustResize"'));
    assert.ok(patchedOnce.includes('android:scheme="mailto"'));

    // Idempotency: patching twice produces identical output
    const patchedTwice = patchAndroidManifestXml(patchedOnce);
    assert.equal(patchedTwice, patchedOnce);
  });

  it('patches iOS Info.plist idempotently with NSAllowsLocalNetworking=true, NSAllowsArbitraryLoads=false, and mailto scheme', () => {
    const samplePlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>app.damail.mobile.community</string>
\t<key>NSAppTransportSecurity</key>
\t<dict>
\t\t<key>NSAllowsArbitraryLoads</key>
\t\t<true/>
\t</dict>
</dict>
</plist>
`;
    const patchedOnce = patchIosInfoPlistXml(samplePlist);
    assert.ok(patchedOnce.includes('<key>NSAppTransportSecurity</key>'));
    assert.ok(patchedOnce.includes('<key>NSAllowsArbitraryLoads</key>\n\t\t<false/>'));
    assert.ok(patchedOnce.includes('<key>NSAllowsLocalNetworking</key>\n\t\t<true/>'));
    assert.equal(patchedOnce.includes('<key>NSAllowsArbitraryLoads</key>\n\t\t<true/>'), false);
    assert.ok(patchedOnce.includes('<key>CFBundleURLTypes</key>'));
    assert.ok(patchedOnce.includes('<string>mailto</string>'));
    assert.ok(patchedOnce.includes('<string>app.damail.mobile.community.mailto</string>'));

    // Idempotency check
    const patchedTwice = patchIosInfoPlistXml(patchedOnce);
    assert.equal(patchedTwice, patchedOnce);

    // Nested <dict> (NSExceptionDomains + self-closing <dict/>) & existing CFBundleURLTypes with nested <array>
    const nestedPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>app.damail.mobile.community</string>
\t<key>NSAppTransportSecurity</key>
\t<dict>
\t\t<key>NSAllowsArbitraryLoads</key>
\t\t<true/>
\t\t<key>NSExceptionDomains</key>
\t\t<dict>
\t\t\t<key>legacy.example.com</key>
\t\t\t<dict>
\t\t\t\t<key>NSIncludesSubdomains</key>
\t\t\t\t<true/>
\t\t\t\t<key>NSExceptionAllowsInsecureHTTPLoads</key>
\t\t\t\t<true/>
\t\t\t</dict>
\t\t\t<key>empty.example.com</key>
\t\t\t<dict/>
\t\t</dict>
\t</dict>
\t<key>CFBundleURLTypes</key>
\t<array>
\t\t<dict>
\t\t\t<key>CFBundleURLName</key>
\t\t\t<string>app.damail.mobile.community.custom</string>
\t\t\t<key>CFBundleURLSchemes</key>
\t\t\t<array>
\t\t\t\t<string>damail</string>
\t\t\t</array>
\t\t</dict>
\t</array>
\t<key>UILaunchStoryboardName</key>
\t<string>LaunchScreen</string>
</dict>
</plist>
`;
    const nestedPatchedOnce = patchIosInfoPlistXml(nestedPlist);
    assert.equal(nestedPatchedOnce.includes('NSExceptionDomains'), false, 'nested ATS dict must be replaced cleanly');
    assert.equal(nestedPatchedOnce.includes('legacy.example.com'), false, 'inner exception domain must not dangle');
    assert.ok(nestedPatchedOnce.includes('<key>NSAllowsArbitraryLoads</key>\n\t\t<false/>'));
    assert.ok(nestedPatchedOnce.includes('<key>NSAllowsLocalNetworking</key>\n\t\t<true/>'));
    assert.ok(nestedPatchedOnce.includes('<string>damail</string>'), 'existing custom URL scheme must be preserved');
    assert.ok(nestedPatchedOnce.includes('<string>mailto</string>'), 'mailto scheme must be appended');
    assert.ok(nestedPatchedOnce.includes('<key>UILaunchStoryboardName</key>'), 'following keys must stay intact');

    // Idempotency on nested plist
    const nestedPatchedTwice = patchIosInfoPlistXml(nestedPatchedOnce);
    assert.equal(nestedPatchedTwice, nestedPatchedOnce);

    // Real macOS plutil -lint validation when running on macOS
    if (process.platform === 'darwin') {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'damail-ios-plist-test-'));
      try {
        for (const [name, content] of [
          ['simple.plist', patchedTwice],
          ['nested.plist', nestedPatchedTwice],
        ] as const) {
          const filePath = path.join(tmpDir, name);
          fs.writeFileSync(filePath, content, 'utf8');
          const out = execFileSync('plutil', ['-lint', filePath], { encoding: 'utf8' });
          assert.ok(out.includes('OK'), `plutil -lint failed for ${name}: ${out}`);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('routes mobile attachment opens through the loopback bootstrap URL and surfaces failures', () => {
    const rustSrc = fs.readFileSync(path.join(TAURI_DIR, 'src', 'mobile_download.rs'), 'utf8');
    const mobileStart = rustSrc.indexOf('#[cfg(mobile)]');
    const desktopStart = rustSrc.indexOf('#[cfg(not(mobile))]', mobileStart);
    assert.ok(
      mobileStart >= 0 && desktopStart > mobileStart,
      'mobile_download.rs must keep explicit mobile and desktop open branches',
    );
    const mobileBranch = rustSrc.slice(mobileStart, desktopStart);
    const desktopBranch = rustSrc.slice(desktopStart);

    // tauri-plugin-opener 2.7.3 mobile `open_path` serializes a bare JSON string while both the
    // iOS `OpenArgs { url, with }` and Android `OpenArgs { url, with }` native plugins decode an
    // object; `Opener::open_url` is the API that sends `{ "url", "with" }` on both platforms.
    assert.ok(mobileBranch.includes('open_url('), 'mobile open must use the opener open_url API');
    assert.ok(
      mobileBranch.includes('Some(MOBILE_IN_APP_BROWSER)'),
      'mobile open must request the in-app browser',
    );
    assert.equal(
      mobileBranch.includes('open_path('),
      false,
      'mobile must not call the broken open_path bridge',
    );
    assert.ok(rustSrc.includes('pub const MOBILE_IN_APP_BROWSER: &str = "inAppBrowser";'));
    assert.ok(
      rustSrc.includes('gateway.mobile_bootstrap_url('),
      'mobile open must use the one-time loopback bootstrap URL',
    );
    assert.ok(rustSrc.includes('fn mobile_attachment_bootstrap_url('));
    assert.ok(desktopBranch.includes('.open_path('), 'desktop branch keeps opening the downloaded path');

    const links = readSrc('hooks/useMobileLinks.ts');
    assert.ok(links.includes('App.useApp()'), 'useMobileLinks must use the app message API');
    assert.ok(links.includes('localizeMobileError('), 'attachment failures must be localized');
    assert.ok(
      links.includes('message.error('),
      'attachment failures must surface a user-visible message',
    );
    assert.match(
      links,
      /downloadAttachment\(rawHref\)\.catch\(/,
      'downloadAttachment rejection must not be swallowed',
    );
    assert.match(
      links,
      /dispatchMailto\(rawHref\)\.catch\(/,
      'dispatchMailto rejection must not be swallowed',
    );
    assert.equal(
      links.includes('void mobileApi.downloadAttachment(rawHref);'),
      false,
      'bare fire-and-forget attachment open must not remain',
    );
  });

  it('strips AI verification codes from dangerous phishing emails in mobile snapshot builder', () => {
    const snap = buildMailSnapshot({
      serverKey: 'https://mail.example',
      locale: 'en',
      accounts: [{ id: 1, name: 'Work', email: 'a@example.com', enabled: true, status: 'idle' }],
      stats: { unreadTotal: 1 },
      unreadThreads: [
        {
          id: 'th-1',
          latestMessageId: 10,
          subject: 'Verify now',
          snippet: 'Code: 123456',
          from: [{ address: 'phish@evil.test' }],
          unreadCount: 1,
          accountIds: [1],
          risk: 'dangerous',
          insight: { priority: 'high', needsReply: true, hasCode: true },
        },
      ],
      pendingDrafts: [],
      aiCodesByMessageId: new Map([[10, ['123456']]]),
    });
    assert.equal(snap.unreadItems.length, 1);
    assert.deepEqual(snap.unreadItems[0]!.aiCodes, []);
    assert.equal(snap.unreadItems[0]!.priority, null);
    assert.equal(snap.unreadItems[0]!.needsReply, false);

    assert.equal(evaluateSnapshotFetchResponses([{ ok: false, status: 401 }]), 'unauthorized');
    assert.equal(evaluateSnapshotFetchResponses([{ ok: false, status: 502 }]), 'network_error');
    assert.equal(evaluateSnapshotFetchResponses([{ ok: true, status: 200 }]), 'ok');
  });

  it('keeps the earliest added enabled mailbox as default sender after the list is reordered', () => {
    const account = (id: number, enabled = true) => ({
      id, name: String(id), email: `${id}@example.com`, enabled, status: 'idle', inboxUnread: 0, messageCount: 0,
    });
    const reordered = [account(5), account(2), account(1, false), account(3)];
    assert.equal(selectSendingAccountId(reordered, new URLSearchParams()), 2);
    assert.equal(selectSendingAccountId(reordered, new URLSearchParams('account=5')), 5);
    assert.equal(selectSendingAccountId([account(4, false), account(1, false)], new URLSearchParams()), 1);
    assert.equal(selectSendingAccountId([], new URLSearchParams()), null);
  });

  it('respects v0.6.0 replyDismissed suppression and draft fromAddress sending alias in mobile snapshot builder', () => {
    const snap = buildMailSnapshot({
      serverKey: 'https://mail.example',
      locale: 'zh-CN',
      accounts: [{ id: 1, name: 'Work', email: 'a@example.com', enabled: true, status: 'idle' }],
      stats: { unreadTotal: 1 },
      unreadThreads: [
        {
          id: 'th-2',
          latestMessageId: 20,
          subject: 'Notice',
          snippet: 'FYI',
          from: [{ address: 'ops@example.com' }],
          unreadCount: 1,
          accountIds: [1],
          insight: { priority: 'normal', needsReply: true, replyDismissed: true, hasCode: false },
        },
      ],
      pendingDrafts: [
        {
          id: 12,
          accountId: 1,
          fromAddress: 'alias@example.com',
          subject: 'Alias reply',
          to: [{ address: 'to@example.com' }],
          source: 'mcp',
          status: 'pending',
        },
      ],
      failedDrafts: [
        {
          id: 13,
          accountId: 1,
          fromAddress: 'billing@example.com',
          subject: 'Failed alias mail',
          to: [{ address: 'to@example.com' }],
          source: 'web',
          status: 'failed',
          error: 'SMTP 550',
        },
      ],
      aiCodesByMessageId: new Map(),
    });
    assert.equal(snap.unreadItems[0]!.needsReply, false);
    assert.equal(snap.pendingDrafts[0]!.accountEmail, 'alias@example.com');
    assert.equal(snap.failedDrafts[0]!.accountEmail, 'billing@example.com');
  });
});
