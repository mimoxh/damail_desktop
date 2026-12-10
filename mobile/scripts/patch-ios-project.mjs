#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_DIR = path.resolve(__dirname, '..');
const DEFAULT_IOS_PLIST = path.join(
  MOBILE_DIR,
  'src-tauri',
  'gen',
  'apple',
  'damail-mobile_iOS',
  'Info.plist',
);

const ATS_BLOCK = `\t<key>NSAppTransportSecurity</key>
\t<dict>
\t\t<key>NSAllowsArbitraryLoads</key>
\t\t<false/>
\t\t<key>NSAllowsLocalNetworking</key>
\t\t<true/>
\t</dict>`;

const MAILTO_URL_TYPE_ITEM = `\t\t<dict>
\t\t\t<key>CFBundleTypeRole</key>
\t\t\t<string>Editor</string>
\t\t\t<key>CFBundleURLName</key>
\t\t\t<string>app.damail.mobile.community.mailto</string>
\t\t\t<key>CFBundleURLSchemes</key>
\t\t\t<array>
\t\t\t\t<string>mailto</string>
\t\t\t</array>
\t\t</dict>`;

const URL_TYPES_BLOCK = `\t<key>CFBundleURLTypes</key>
\t<array>
${MAILTO_URL_TYPE_ITEM}
\t</array>`;

/**
 * Idempotently harden an iOS Info.plist:
 * 1. Set `NSAppTransportSecurity` with `NSAllowsArbitraryLoads = false` and `NSAllowsLocalNetworking = true`
 *    (strictly allowing local 127.0.0.1 loopback gateway while keeping ATS enforced for remote traffic).
 * 2. Register `CFBundleURLTypes` with `mailto` scheme for composing links on iOS.
 */
export function patchIosInfoPlistXml(xml) {
  let out = xml;

  // 1. Replace or insert NSAppTransportSecurity
  const atsPattern = /<key>NSAppTransportSecurity<\/key>\s*<dict>[\s\S]*?<\/dict>/;
  if (atsPattern.test(out)) {
    out = out.replace(atsPattern, ATS_BLOCK.trimStart());
  } else {
    out = out.replace(/<\/dict>\s*<\/plist>/, `${ATS_BLOCK}\n</dict>\n</plist>`);
  }

  // 2. Ensure CFBundleURLTypes includes mailto
  if (!out.includes('<string>mailto</string>')) {
    const urlTypesPattern = /(<key>CFBundleURLTypes<\/key>\s*<array>)([\s\S]*?)(<\/array>)/;
    if (urlTypesPattern.test(out)) {
      out = out.replace(urlTypesPattern, `$1$2\n${MAILTO_URL_TYPE_ITEM}\n\t$3`);
    } else {
      out = out.replace(/<\/dict>\s*<\/plist>/, `${URL_TYPES_BLOCK}\n</dict>\n</plist>`);
    }
  }

  return out;
}

export function findGeneratedIosPlist(appleGenDir = path.join(MOBILE_DIR, 'src-tauri', 'gen', 'apple')) {
  if (fs.existsSync(DEFAULT_IOS_PLIST)) return DEFAULT_IOS_PLIST;
  if (!fs.existsSync(appleGenDir)) return null;
  for (const entry of fs.readdirSync(appleGenDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.endsWith('_iOS')) {
      const candidate = path.join(appleGenDir, entry.name, 'Info.plist');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function patchIosProject(plistPath) {
  const resolved = plistPath || findGeneratedIosPlist();
  if (!resolved || !fs.existsSync(resolved)) {
    throw new Error(
      `iOS Info.plist not found. Install Xcode.app and run "pnpm exec tauri ios init --ci" first.`,
    );
  }
  const original = fs.readFileSync(resolved, 'utf8');
  const patched = patchIosInfoPlistXml(original);
  fs.writeFileSync(resolved, patched, 'utf8');
  return { plistPath: resolved };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
  const res = patchIosProject(target);
  console.log(`[patch-ios] Patched ${res.plistPath}`);
}
