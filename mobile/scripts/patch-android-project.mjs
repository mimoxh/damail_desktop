#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_DIR = path.resolve(__dirname, '..');
const DEFAULT_ANDROID_MAIN = path.join(
  MOBILE_DIR,
  'src-tauri',
  'gen',
  'android',
  'app',
  'src',
  'main',
);
const TEMPLATE_NSC_PATH = path.join(
  MOBILE_DIR,
  'src-tauri',
  'resources',
  'network_security_config.xml',
);

export const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">localhost</domain>
  </domain-config>
</network-security-config>
`;

const MAILTO_INTENT_FILTER = `            <intent-filter>
                <action android:name="android.intent.action.SENDTO" />
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="mailto" />
            </intent-filter>`;

/**
 * Idempotently harden AndroidManifest.xml:
 * 1. Enforce `android:networkSecurityConfig="@xml/network_security_config"` on `<application>`
 *    and strip any blanket `android:usesCleartextTraffic="true"`.
 * 2. Ensure `android.permission.INTERNET` and `android.permission.POST_NOTIFICATIONS`.
 * 3. Ensure `android:windowSoftInputMode="adjustResize"` on `<activity ...MainActivity>`.
 * 4. Ensure `mailto:` intent-filter for handling email links.
 */
export function patchAndroidManifestXml(xml) {
  let out = xml;

  // 1. Ensure INTERNET and POST_NOTIFICATIONS permissions before <application
  const ensurePermission = (perm) => {
    if (!out.includes(`android:name="${perm}"`)) {
      out = out.replace(
        /<application\b/,
        `    <uses-permission android:name="${perm}" />\n\n    <application`,
      );
    }
  };
  ensurePermission('android.permission.INTERNET');
  ensurePermission('android.permission.POST_NOTIFICATIONS');

  // 2. Patch <application ...> tag: remove blanket usesCleartextTraffic="true", add networkSecurityConfig
  out = out.replace(/<application\b([^>]*)>/s, (_match, attrs) => {
    let nextAttrs = attrs.replace(/\s+android:usesCleartextTraffic="[^"]*"/g, '');
    if (!nextAttrs.includes('android:networkSecurityConfig=')) {
      nextAttrs = `${nextAttrs}\n        android:networkSecurityConfig="@xml/network_security_config"`;
    } else {
      nextAttrs = nextAttrs.replace(
        /android:networkSecurityConfig="[^"]*"/,
        'android:networkSecurityConfig="@xml/network_security_config"',
      );
    }
    return `<application${nextAttrs}>`;
  });

  // 3. Ensure MainActivity uses adjustResize so soft keyboard doesn't obscure compose toolbar
  out = out.replace(/<activity\b([^>]*)>/s, (_match, attrs) => {
    let nextAttrs = attrs;
    if (!nextAttrs.includes('android:windowSoftInputMode=')) {
      nextAttrs = `${nextAttrs}\n            android:windowSoftInputMode="adjustResize"`;
    } else {
      nextAttrs = nextAttrs.replace(
        /android:windowSoftInputMode="[^"]*"/,
        'android:windowSoftInputMode="adjustResize"',
      );
    }
    return `<activity${nextAttrs}>`;
  });

  // 4. Add mailto: intent-filter inside <activity> if not already present
  if (!out.includes('android:scheme="mailto"')) {
    out = out.replace(/<\/activity>/, `${MAILTO_INTENT_FILTER}\n        </activity>`);
  }

  return out;
}

export function patchAndroidProject(androidMainDir = DEFAULT_ANDROID_MAIN) {
  const manifestPath = path.join(androidMainDir, 'AndroidManifest.xml');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `AndroidManifest.xml not found at ${manifestPath}. Run "pnpm exec tauri android init --ci" first.`,
    );
  }

  const resXmlDir = path.join(androidMainDir, 'res', 'xml');
  fs.mkdirSync(resXmlDir, { recursive: true });
  const nscContent = fs.existsSync(TEMPLATE_NSC_PATH)
    ? fs.readFileSync(TEMPLATE_NSC_PATH, 'utf8')
    : NETWORK_SECURITY_CONFIG_XML;
  const nscTargetPath = path.join(resXmlDir, 'network_security_config.xml');
  fs.writeFileSync(nscTargetPath, nscContent, 'utf8');

  const manifestOriginal = fs.readFileSync(manifestPath, 'utf8');
  const manifestPatched = patchAndroidManifestXml(manifestOriginal);
  fs.writeFileSync(manifestPath, manifestPatched, 'utf8');

  // Also ensure any debug AndroidManifest overlay doesn't re-enable blanket usesCleartextTraffic="true"
  const debugManifestPath = path.resolve(androidMainDir, '..', 'debug', 'AndroidManifest.xml');
  if (fs.existsSync(debugManifestPath)) {
    const debugXml = fs.readFileSync(debugManifestPath, 'utf8');
    const cleaned = debugXml.replace(/\s+android:usesCleartextTraffic="true"/g, '');
    if (cleaned !== debugXml) {
      fs.writeFileSync(debugManifestPath, cleaned, 'utf8');
    }
  }

  return { nscTargetPath, manifestPath };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const targetDir = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_ANDROID_MAIN;
  const res = patchAndroidProject(targetDir);
  console.log(`[patch-android] Wrote ${res.nscTargetPath}`);
  console.log(`[patch-android] Patched ${res.manifestPath}`);
}
