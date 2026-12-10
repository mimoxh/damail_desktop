import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { mobileReleaseInfo } from '../scripts/mobile-release-info.mjs';
import {
  NETWORK_SECURITY_CONFIG_XML,
  patchAndroidManifestXml,
} from '../scripts/patch-android-project.mjs';
import { patchIosInfoPlistXml } from '../scripts/patch-ios-project.mjs';
import { buildMailSnapshot, evaluateSnapshotFetchResponses } from '../src/bridge-helpers.ts';
import { filterMobileReleases, isCommunityClientTag } from '../src/lib/about-mobile.ts';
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

  it('localizes all structured backend errors cleanly into zh-CN and en-US with zero CJK in English', () => {
    const codes = [
      '[dm:url_empty] empty',
      '[dm:url_scheme_unsupported] bad scheme',
      '[dm:probe_timeout] timeout',
      '[dm:probe_unreachable] unreachable',
      '[dm:probe_cross_origin_redirect|https://mail2.example] redirect',
      '[dm:probe_not_damail|404] not damail',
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
      assert.equal(hasCjk(enText), false, `Unexpected CJK in English message for ${raw}: ${enText}`);
      assert.equal(enText.includes('[dm:'), false, `Raw error tag leaked in en: ${enText}`);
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
    assert.ok(rel.version.startsWith(`v${pkg.version}`));
    assert.equal(/v0\.5\./.test(rel.version), false);

    assert.equal(isCommunityClientTag('mobile-v0.2.0'), true);
    assert.equal(isCommunityClientTag('v0.5.0'), false);
    const filtered = filterMobileReleases([
      { tag_name: 'v0.5.0', html_url: 'https://example.com', assets: [{ name: 'source.tar.gz' }] },
      { tag_name: 'mobile-v0.2.0', html_url: 'https://example.com', assets: [{ name: 'app.apk' }] },
    ]);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.tag_name, 'mobile-v0.2.0');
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
  });

  it('enforces minimal loopback-only Android network_security_config.xml and idempotent manifest patching', () => {
    const templatePath = path.join(TAURI_DIR, 'resources', 'network_security_config.xml');
    assert.ok(fs.existsSync(templatePath));
    const nsc = fs.readFileSync(templatePath, 'utf8');
    assert.equal(nsc.trim(), NETWORK_SECURITY_CONFIG_XML.trim());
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
});
