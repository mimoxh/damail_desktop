/**
 * Seam A — v0.8.0 upstream boundary + single-source version consistency.
 *
 * 1. `server/` and `web/` must stay byte-identical to upstream `v0.8.0` (`e18b4ce`).
 * 2. Every release version source across desktop, crates, mobile and harmony must agree on 0.8.0,
 *    including Cargo.lock entries, fallback literals and the strictly increasing harmony versionCode.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const TARGET_VERSION = '0.8.0';
const UPSTREAM_COMMIT = 'e18b4ceec5aba61edfaa8c1eb61be3031bc02b6b';
const PREVIOUS_HARMONY_VERSION_CODE = 1_000_000;

function readText(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readText(rel)) as Record<string, unknown>;
}

/** Parse the `[package]` table of a simple Cargo.toml. */
function cargoPackageVersion(rel: string): string {
  const lines = readText(rel).split(/\r?\n/);
  let inPackage = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inPackage = trimmed === '[package]';
      continue;
    }
    if (!inPackage) continue;
    const m = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
    if (m) return m[1];
  }
  throw new Error(`no [package] version in ${rel}`);
}

/** Read the version of one `[[package]]` block in a Cargo.lock. */
function cargoLockVersion(rel: string, pkgName: string): string {
  const blocks = readText(rel).split(/\[\[package\]\]/);
  for (const block of blocks) {
    const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(block);
    if (!name || name[1] !== pkgName) continue;
    const version = /^\s*version\s*=\s*"([^"]+)"/m.exec(block);
    if (version) return version[1];
  }
  throw new Error(`package ${pkgName} not found in ${rel}`);
}

function resolveUpstreamCommit(): string | null {
  for (const ref of ['v0.8.0^{commit}', UPSTREAM_COMMIT]) {
    try {
      const out = execFileSync('git', ['rev-parse', '--verify', ref], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out) return out;
    } catch {
      // try next candidate
    }
  }
  return null;
}

describe('v0.8.0 upstream boundary', () => {
  it('keeps server/ and web/ byte-identical to upstream v0.8.0', (t) => {
    const commit = resolveUpstreamCommit();
    if (!commit) {
      t.skip('git metadata for upstream v0.8.0 (tag or e18b4ce) is not available');
      return;
    }
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();

    const diff = git('diff', '--name-status', commit, '--', 'server', 'web');
    assert.equal(diff, '', `server/ or web/ differs from upstream v0.8.0:\n${diff}`);

    const status = git('status', '--porcelain', '--', 'server', 'web');
    assert.equal(status, '', `server/ or web/ has untracked/modified working tree files:\n${status}`);
  });

  it('keeps the upstream server build define contract intact', () => {
    const buildScript = readText('server/scripts/build.mjs');
    assert.match(
      buildScript,
      /define:\s*\{\s*__DAMAIL_BUILD__:\s*JSON\.stringify\(\{\s*version,\s*commit\s*\}\)\s*\}/,
      'server/scripts/build.mjs must keep injecting __DAMAIL_BUILD__ as { version, commit }',
    );
    assert.ok(readText('server/src/mcp/server.ts').includes('__DAMAIL_BUILD__'));
  });
});

describe('0.8.0 single-source version matrix', () => {
  it('pins desktop, shared crate and lockfile versions to 0.8.0', () => {
    assert.equal(readJson('desktop/package.json').version, TARGET_VERSION);
    assert.equal(readJson('desktop/src-tauri/tauri.conf.json').version, TARGET_VERSION);
    assert.equal(cargoPackageVersion('desktop/src-tauri/Cargo.toml'), TARGET_VERSION);
    assert.equal(cargoLockVersion('desktop/src-tauri/Cargo.lock', 'damail-desktop'), TARGET_VERSION);
    assert.equal(cargoLockVersion('desktop/src-tauri/Cargo.lock', 'damail-core'), TARGET_VERSION);

    assert.equal(cargoPackageVersion('crates/damail-core/Cargo.toml'), TARGET_VERSION);
    assert.equal(cargoLockVersion('crates/damail-core/Cargo.lock', 'damail-core'), TARGET_VERSION);
  });

  it('pins mobile (Android/iOS) and harmony versions to 0.8.0 with a strictly increasing versionCode', () => {
    // Mobile Android/iOS derive versionName / CFBundleShortVersionString from tauri.conf.json + package.json.
    assert.equal(readJson('mobile/package.json').version, TARGET_VERSION);
    assert.equal(readJson('mobile/src-tauri/tauri.conf.json').version, TARGET_VERSION);
    assert.equal(cargoPackageVersion('mobile/src-tauri/Cargo.toml'), TARGET_VERSION);
    assert.equal(cargoLockVersion('mobile/src-tauri/Cargo.lock', 'damail-mobile'), TARGET_VERSION);
    assert.equal(cargoLockVersion('mobile/src-tauri/Cargo.lock', 'damail-core'), TARGET_VERSION);

    const harmonyApp = readText('harmony/AppScope/app.json5');
    const harmonyVersionName = /"versionName"\s*:\s*"([^"]+)"/.exec(harmonyApp)?.[1];
    const harmonyVersionCode = Number(/"versionCode"\s*:\s*(\d+)/.exec(harmonyApp)?.[1]);
    assert.equal(harmonyVersionName, TARGET_VERSION);
    assert.ok(Number.isInteger(harmonyVersionCode), 'harmony versionCode must be an integer');
    assert.ok(
      harmonyVersionCode > PREVIOUS_HARMONY_VERSION_CODE,
      `harmony versionCode must strictly increase past the 0.7.0 value ${PREVIOUS_HARMONY_VERSION_CODE}, got ${harmonyVersionCode}`,
    );

    assert.match(
      readText('harmony/rust_bridge/src/commands.rs'),
      new RegExp(`pub\\s+const\\s+APP_VERSION:\\s*&str\\s*=\\s*"${TARGET_VERSION.replace(/\./g, '\\.')}"`),
    );
    assert.equal(cargoPackageVersion('harmony/rust_bridge/Cargo.toml'), TARGET_VERSION);
    assert.equal(cargoLockVersion('harmony/rust_bridge/Cargo.lock', 'damail_bridge'), TARGET_VERSION);
    assert.equal(cargoLockVersion('harmony/rust_bridge/Cargo.lock', 'damail-core'), TARGET_VERSION);
    assert.equal(readJson('harmony/web-shell/package.json').version, TARGET_VERSION);
  });

  it('updates every runtime/UI fallback constant from 0.7.0 to 0.8.0', () => {
    const fallbacks: Array<[string, string]> = [
      ['desktop/scripts/desktop-release-info.mjs', "pkg.version || '0.8.0'"],
      ['desktop/src/components/DesktopAboutPage.tsx', "desktopState.desktopVersion || '0.8.0'"],
      ['desktop/src/components/DesktopChangelogPage.tsx', "desktopState.desktopVersion || '0.8.0'"],
      ['desktop/src/lib/about-desktop.ts', "? __APP_RELEASE__.version : 'v0.8.0'"],
      ['mobile/scripts/mobile-release-info.mjs', "return '0.8.0';"],
      ['mobile/src/components/MobileAboutPage.tsx', "mobileState.appVersion || '0.8.0'"],
      ['mobile/src/components/MobileChangelogPage.tsx', "mobileState.appVersion || '0.8.0'"],
      ['mobile/src/lib/about-mobile.ts', "? __APP_RELEASE__.version : 'v0.8.0'"],
      ['mobile/src/mobile-api.ts', ".replace(/^v/, '') : '0.8.0'"],
    ];
    for (const [file, expected] of fallbacks) {
      const text = readText(file);
      assert.ok(text.includes(expected), `${file} must fall back to 0.8.0 (expected substring: ${expected})`);
      assert.equal(text.includes("'0.7.0'"), false, `${file} still contains a 0.7.0 fallback literal`);
    }
  });
});
