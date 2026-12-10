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
 * Locate the exact `[start, end)` span of `<key>{keyName}</key>\s*<{tagName}>...</{tagName}>`
 * (or self-closing `<{tagName}/>`), tracking arbitrary nesting depth of identical container tags
 * (for example `NSExceptionDomains` nested `<dict>` inside `NSAppTransportSecurity`, or nested
 * `<array>` inside `CFBundleURLTypes`).
 */
export function findPlistKeyContainerRange(xml, keyName, tagName) {
  const escapedKey = keyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyRe = new RegExp(`<key>${escapedKey}<\\/key>\\s*(<${escapedTag}(?:\\s*\\/)?>)`, 'g');
  const match = keyRe.exec(xml);
  if (!match) return null;

  const start = match.index;
  const openTag = match[1];
  const afterOpen = match.index + match[0].length;
  if (openTag.endsWith('/>')) {
    return { start, end: afterOpen, selfClosing: true };
  }

  const tagRe = new RegExp(`<${escapedTag}\\s*\\/>|<${escapedTag}\\b[^>]*>|<\\/${escapedTag}>`, 'g');
  tagRe.lastIndex = afterOpen;
  let depth = 1;
  let tagMatch;
  while ((tagMatch = tagRe.exec(xml)) !== null) {
    const token = tagMatch[0];
    if (token === `</${tagName}>`) {
      depth -= 1;
      if (depth === 0) {
        return { start, end: tagMatch.index + token.length, selfClosing: false };
      }
    } else if (!token.endsWith('/>')) {
      depth += 1;
    }
  }

  throw new Error(`Malformed plist: unclosed <${tagName}> for key "${keyName}"`);
}

/**
 * Idempotently harden an iOS Info.plist:
 * 1. Set `NSAppTransportSecurity` with `NSAllowsArbitraryLoads = false` and `NSAllowsLocalNetworking = true`
 *    (strictly allowing local 127.0.0.1 loopback gateway while keeping ATS enforced for remote traffic).
 * 2. Register `CFBundleURLTypes` with `mailto` scheme for composing links on iOS.
 */
export function patchIosInfoPlistXml(xml) {
  let out = xml;

  // 1. Replace or insert NSAppTransportSecurity (depth-aware for nested <dict> such as NSExceptionDomains)
  const atsRange = findPlistKeyContainerRange(out, 'NSAppTransportSecurity', 'dict');
  if (atsRange) {
    out = out.slice(0, atsRange.start) + ATS_BLOCK.trimStart() + out.slice(atsRange.end);
  } else {
    out = out.replace(/<\/dict>\s*<\/plist>/, `${ATS_BLOCK}\n</dict>\n</plist>`);
  }

  // 2. Ensure CFBundleURLTypes includes mailto (depth-aware for nested <array> such as CFBundleURLSchemes)
  if (!out.includes('<string>mailto</string>')) {
    const urlTypesRange = findPlistKeyContainerRange(out, 'CFBundleURLTypes', 'array');
    if (urlTypesRange) {
      if (urlTypesRange.selfClosing) {
        out = out.slice(0, urlTypesRange.start) + URL_TYPES_BLOCK.trimStart() + out.slice(urlTypesRange.end);
      } else {
        const closeIdx = urlTypesRange.end - '</array>'.length;
        out = `${out.slice(0, closeIdx).trimEnd()}\n${MAILTO_URL_TYPE_ITEM}\n\t</array>${out.slice(urlTypesRange.end)}`;
      }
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
