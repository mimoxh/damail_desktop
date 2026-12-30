#!/usr/bin/env node
/**
 * Reproducible Standalone Runtime Builder for DaMail Desktop (Windows x64).
 *
 * Prepares `desktop/src-tauri/resources/standalone/` containing:
 *  1. Upstream DaMail server ESM bundle (`server/index.js` + `server/drizzle/` + `server/package.json`)
 *     built cleanly without modifying or writing a single file inside `server/` or `web/`.
 *  2. Thin graceful-shutdown wrapper (`standalone-bootstrap.mjs`).
 *  3. Official Node.js 22 LTS Windows x64 binary (`node/node.exe`) + `node/LICENSE`, strictly SHA256-verified.
 *  4. Pruned portable PostgreSQL 17 Windows x64 runtime (`pgsql/bin`, `pgsql/lib`, `pgsql/share`)
 *     + `pgsql/COPYRIGHT` & `pgsql/legalnotice.html`, strictly SHA256-verified.
 *  5. Bundled `THIRD_PARTY_NOTICES.md` and `manifest.json` recording Node, PostgreSQL, server bundle,
 *     and bootstrap SHA256 checksums.
 *
 * Caches downloaded archives in `desktop/.runtime-cache/` (gitignored).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const CACHE_DIR = path.join(DESKTOP_DIR, '.runtime-cache');
const OUT_DIR = path.join(DESKTOP_DIR, 'src-tauri', 'resources', 'standalone');
const BOOTSTRAP_SRC = path.join(DESKTOP_DIR, 'runtime', 'standalone-bootstrap.mjs');
const NOTICES_SRC = path.join(DESKTOP_DIR, 'THIRD_PARTY_NOTICES.md');

const MANIFEST_SCHEMA_VERSION = 3;

const NODE_VERSION = process.env.DAMAIL_NODE_VERSION || 'v22.23.5';
const NODE_URL = `https://nodejs.org/dist/${NODE_VERSION}/win-x64/node.exe`;
const NODE_EXPECTED_SHA256 =
  process.env.DAMAIL_NODE_SHA256 ||
  (NODE_VERSION === 'v22.23.5'
    ? '247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a'
    : '');

const PG_VERSION = process.env.DAMAIL_PG_VERSION || '17.9-1';
const PG_ZIP_NAME = `postgresql-${PG_VERSION}-windows-x64-binaries.zip`;
const PG_URL = `https://get.enterprisedb.com/postgresql/${PG_ZIP_NAME}`;
const PG_EXPECTED_SHA256 =
  process.env.DAMAIL_PG_SHA256 ||
  (PG_VERSION === '17.9-1'
    ? 'e4b31879202d87894375eee6cfc88adf5afbb030687a3674361d78e427357f24'
    : '');

const PG_KEEP_EXES = new Set([
  'postgres.exe',
  'initdb.exe',
  'pg_ctl.exe',
  'pg_isready.exe',
  'createdb.exe',
]);

const NODE_LICENSE_TEXT = `Node.js is licensed for use as follows:

"""
Copyright Node.js contributors. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.
"""

This binary distribution also includes V8, libuv, OpenSSL, ICU, zlib, nghttp2,
and other third-party open-source components governed by their respective
licenses documented in https://github.com/nodejs/node/blob/${NODE_VERSION}/LICENSE
and in THIRD_PARTY_NOTICES.md.
`;

const POSTGRES_COPYRIGHT_TEXT = `PostgreSQL Database Management System
(formerly known as Postgres, then as Postgres95)

Portions Copyright (c) 1996-2026, The PostgreSQL Global Development Group

Portions Copyright (c) 1994, The Regents of the University of California

Permission to use, copy, modify, and distribute this software and its
documentation for any purpose, without fee, and without a written agreement
is hereby granted, provided that the above copyright notice and this
paragraph and the following two paragraphs appear in all copies.

IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR
DIRECT, INDIRECT, SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING
LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE AND ITS
DOCUMENTATION, EVEN IF THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.

THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS FOR A PARTICULAR PURPOSE.  THE SOFTWARE PROVIDED HEREUNDER IS
ON AN "AS IS" BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO
PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.
`;

const FORCE = process.argv.includes('--force');

function log(msg) {
  console.log(`[prepare-standalone] ${msg}`);
}

/** Strictly require a non-empty 64-character hex SHA256 checksum (M-18). */
function assertValidSha256(label, sha256) {
  const normalized = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(
      `Missing or invalid expected SHA256 for ${label}. Refusing unverified binary download (set DAMAIL_NODE_SHA256 / DAMAIL_PG_SHA256 when overriding versions).`,
    );
  }
  return normalized;
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function downloadFile(url, destPath, expectedSha256) {
  const expected = assertValidSha256(path.basename(destPath), expectedSha256);

  if (existsSync(destPath)) {
    const stat = statSync(destPath);
    if (stat.size > 0) {
      const actual = (await sha256File(destPath)).toLowerCase();
      if (actual === expected) {
        log(`Using verified cached file: ${path.basename(destPath)} (sha256=${actual.slice(0, 16)}...)`);
        return actual;
      }
      log(`Cache checksum mismatch for ${path.basename(destPath)}; removing and re-downloading...`);
      rmSync(destPath, { force: true });
    }
  }

  mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.download`;
  rmSync(tmpPath, { force: true });

  log(`Downloading ${url} ...`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText}`);
  }

  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmpPath));
  const actualSha = (await sha256File(tmpPath)).toLowerCase();

  if (actualSha !== expected) {
    rmSync(tmpPath, { force: true });
    throw new Error(
      `SHA256 mismatch for ${url}: expected ${expected}, got ${actualSha}`,
    );
  }

  if (existsSync(destPath)) rmSync(destPath, { force: true });
  copyFileSync(tmpPath, destPath);
  rmSync(tmpPath, { force: true });
  log(`Downloaded & verified ${path.basename(destPath)} (sha256=${actualSha.slice(0, 16)}...)`);
  return actualSha;
}

/**
 * Version + commit injected as `__DAMAIL_BUILD__` (same shape as upstream `server/scripts/build.mjs`).
 * Version is the desktop package version (e.g. `0.8.0`); commit is the current short SHA when available.
 */
export function resolveStandaloneBuildInfo({ desktopDir = DESKTOP_DIR, env = process.env } = {}) {
  const pkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid desktop package version: ${JSON.stringify(pkg.version)}`);
  }
  let commit = String(env.DAMAIL_DESKTOP_COMMIT || '').trim() || null;
  if (!commit) {
    try {
      commit =
        execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: path.resolve(desktopDir, '..'),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() || null;
    } catch {
      commit = null;
    }
  }
  return { version, commit };
}

/**
 * esbuild options for the upstream server bundle. Mirrors `server/scripts/build.mjs` (bundle ESM for
 * Node 22, `pg-native` external, `createRequire` banner, `__DAMAIL_BUILD__` define) while targeting
 * the desktop standalone resources directory instead of `server/dist`.
 */
export function buildServerEsbuildOptions({ serverDir, outIndex, version, commit }) {
  if (!version) throw new Error('buildServerEsbuildOptions requires a version');
  return {
    entryPoints: [path.join(serverDir, 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['pg-native'],
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    define: { __DAMAIL_BUILD__: JSON.stringify({ version, commit: commit ?? null }) },
    outfile: outIndex,
    absWorkingDir: serverDir,
  };
}

async function buildUpstreamServer() {
  log('Building upstream server ESM bundle directly into desktop resources (zero writes to server/)...');
  const serverDir = path.join(REPO_ROOT, 'server');
  const drizzleSrc = path.join(serverDir, 'drizzle');
  const outServerDir = path.join(OUT_DIR, 'server');
  const outIndex = path.join(outServerDir, 'index.js');
  const outBootstrap = path.join(OUT_DIR, 'standalone-bootstrap.mjs');
  const buildInfo = resolveStandaloneBuildInfo();

  rmSync(outServerDir, { recursive: true, force: true });
  mkdirSync(outServerDir, { recursive: true });

  // Invoke server's exact esbuild dependency via JS API directly targeting desktop resources.
  const serverRequire = createRequire(path.join(serverDir, 'package.json'));
  const esbuild = serverRequire('esbuild');
  await esbuild.build(
    buildServerEsbuildOptions({
      serverDir,
      outIndex,
      version: buildInfo.version,
      commit: buildInfo.commit,
    }),
  );

  if (!existsSync(outIndex)) {
    throw new Error('Upstream server bundle build did not emit resources/standalone/server/index.js');
  }

  cpSync(drizzleSrc, path.join(outServerDir, 'drizzle'), { recursive: true });
  writeFileSync(
    path.join(outServerDir, 'package.json'),
    JSON.stringify({ name: 'damail-standalone-server', private: true, type: 'module' }, null, 2) + '\n',
    'utf8',
  );
  copyFileSync(BOOTSTRAP_SRC, outBootstrap);

  const extSql = path.join(outServerDir, 'drizzle', '0000_extensions.sql');
  const journalJson = path.join(outServerDir, 'drizzle', 'meta', '_journal.json');
  if (!existsSync(extSql) || !existsSync(journalJson)) {
    throw new Error('Server drizzle migrations missing after copy');
  }
  const drizzleCheck = verifyDrizzleMigrations(path.join(outServerDir, 'drizzle'), {
    requiredTags: ['0000_extensions'],
  });
  if (!drizzleCheck.ok) {
    throw new Error(`Server drizzle migrations invalid after copy: ${drizzleCheck.problems.join('; ')}`);
  }
  const [serverBundleSha256, bootstrapSha256] = await Promise.all([
    sha256File(outIndex),
    sha256File(outBootstrap),
  ]);
  const sqlFiles = readdirSync(path.join(outServerDir, 'drizzle')).filter((f) => f.endsWith('.sql'));
  log(
    `Bundled server/index.js (${(statSync(outIndex).size / 1048576).toFixed(2)} MB, sha256=${serverBundleSha256.slice(0, 16)}... , build=${buildInfo.version}(${buildInfo.commit ?? 'unknown'})) + ${sqlFiles.length} SQL migrations`,
  );
  return { serverBundleSha256, bootstrapSha256 };
}

function extractZip(zipPath, destDir) {
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });

  // Windows 10/11 includes bsdtar (tar.exe) which extracts zip archives dramatically faster than Expand-Archive.
  const tarRes = spawnSync('tar.exe', ['-xf', zipPath, '-C', destDir], {
    stdio: 'inherit',
  });
  if (tarRes.status === 0 && existsSync(path.join(destDir, 'pgsql', 'bin', 'postgres.exe'))) {
    return;
  }

  log('tar.exe unavailable or failed; falling back to PowerShell Expand-Archive...');
  const psRes = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ],
    { stdio: 'inherit' },
  );
  if (psRes.status !== 0) {
    throw new Error(`Failed to extract ${zipPath}`);
  }
}

function pruneAndInstallPostgres(extractedRoot) {
  const srcPgsql = path.join(extractedRoot, 'pgsql');
  if (!existsSync(path.join(srcPgsql, 'bin', 'postgres.exe'))) {
    throw new Error(`Invalid PostgreSQL archive layout under ${extractedRoot}`);
  }

  const outPgsql = path.join(OUT_DIR, 'pgsql');
  rmSync(outPgsql, { recursive: true, force: true });
  const outBin = path.join(outPgsql, 'bin');
  const outLib = path.join(outPgsql, 'lib');
  const outShare = path.join(outPgsql, 'share');
  mkdirSync(outBin, { recursive: true });
  mkdirSync(outLib, { recursive: true });

  // 1. pgsql/bin: required executables + runtime .dll dependencies (excluding GUI-only wxWidgets DLLs)
  const srcBin = path.join(srcPgsql, 'bin');
  let binDllCount = 0;
  let skippedWxCount = 0;
  for (const entry of readdirSync(srcBin, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (lower.startsWith('wxbase') || lower.startsWith('wxmsw')) {
      skippedWxCount++;
      continue;
    }
    if (PG_KEEP_EXES.has(lower) || lower.endsWith('.dll')) {
      copyFileSync(path.join(srcBin, entry.name), path.join(outBin, entry.name));
      if (lower.endsWith('.dll')) binDllCount++;
    }
  }
  for (const requiredExe of PG_KEEP_EXES) {
    if (!existsSync(path.join(outBin, requiredExe))) {
      throw new Error(`Missing required PostgreSQL executable: ${requiredExe}`);
    }
  }

  // 2. pgsql/lib: ALL *.dll loadable modules (pg_trgm.dll, utf8_and_*.dll, ascii_and_mic.dll, dict_snowball.dll, etc.)
  const srcLib = path.join(srcPgsql, 'lib');
  let libDllCount = 0;
  for (const entry of readdirSync(srcLib, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (lower.endsWith('.dll')) {
      copyFileSync(path.join(srcLib, entry.name), path.join(outLib, entry.name));
      libDllCount++;
    }
  }

  // Verify critical extension, procedural language, snowball stemmer, and encoding DLLs
  for (const requiredDll of [
    'pg_trgm.dll',
    'plpgsql.dll',
    'dict_snowball.dll',
    'utf8_and_gbk.dll',
    'utf8_and_win.dll',
  ]) {
    if (!existsSync(path.join(outLib, requiredDll))) {
      throw new Error(`Missing critical PostgreSQL module DLL: lib/${requiredDll}`);
    }
  }
  const hasUtf8Converters = readdirSync(outLib).some((n) => n.toLowerCase().startsWith('utf8_and_'));
  if (!hasUtf8Converters) {
    throw new Error('Missing utf8_and_*.dll character set conversion libraries in pgsql/lib');
  }

  // 3. pgsql/share: full share/ directory (postgres.bki, extension/pg_trgm*, timezone/, tsearch_data/)
  cpSync(path.join(srcPgsql, 'share'), outShare, { recursive: true });
  for (const rel of ['postgres.bki', path.join('extension', 'pg_trgm.control')]) {
    if (!existsSync(path.join(outShare, rel))) {
      throw new Error(`Missing critical PostgreSQL share asset: share/${rel}`);
    }
  }

  // 4. Preserve PostgreSQL license & legal notice inside the bundled runtime (M-18)
  writeFileSync(path.join(outPgsql, 'COPYRIGHT'), POSTGRES_COPYRIGHT_TEXT, 'utf8');
  const legalNoticeSrc = path.join(srcPgsql, 'doc', 'src', 'sgml', 'html', 'legalnotice.html');
  if (existsSync(legalNoticeSrc)) {
    copyFileSync(legalNoticeSrc, path.join(outPgsql, 'legalnotice.html'));
  }

  log(`Pruned PostgreSQL ${PG_VERSION}: ${PG_KEEP_EXES.size} exes, ${binDllCount} bin DLLs (skipped ${skippedWxCount} wxWidgets GUI DLLs), ${libDllCount} lib DLLs, full share/ + COPYRIGHT`);
}

function stageLicenseNotices() {
  const nodeLicensePath = path.join(OUT_DIR, 'node', 'LICENSE');
  mkdirSync(path.dirname(nodeLicensePath), { recursive: true });
  writeFileSync(nodeLicensePath, NODE_LICENSE_TEXT, 'utf8');

  const pgCopyrightPath = path.join(OUT_DIR, 'pgsql', 'COPYRIGHT');
  mkdirSync(path.dirname(pgCopyrightPath), { recursive: true });
  writeFileSync(pgCopyrightPath, POSTGRES_COPYRIGHT_TEXT, 'utf8');

  if (!existsSync(NOTICES_SRC)) {
    throw new Error(`Missing ${NOTICES_SRC}`);
  }
  copyFileSync(NOTICES_SRC, path.join(OUT_DIR, 'THIRD_PARTY_NOTICES.md'));
}

function dirSizeBytes(dir) {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

const REQUIRED_RUNTIME_FILES = [
  'manifest.json',
  'standalone-bootstrap.mjs',
  'THIRD_PARTY_NOTICES.md',
  'node/node.exe',
  'node/LICENSE',
  'pgsql/bin/postgres.exe',
  'pgsql/bin/initdb.exe',
  'pgsql/bin/pg_ctl.exe',
  'pgsql/bin/pg_isready.exe',
  'pgsql/bin/createdb.exe',
  'pgsql/lib/pg_trgm.dll',
  'pgsql/lib/plpgsql.dll',
  'pgsql/lib/dict_snowball.dll',
  'pgsql/lib/utf8_and_gbk.dll',
  'pgsql/lib/utf8_and_win.dll',
  'pgsql/share/postgres.bki',
  'pgsql/share/extension/pg_trgm.control',
  'pgsql/COPYRIGHT',
  'server/index.js',
  'server/package.json',
  'server/drizzle/0000_extensions.sql',
  'server/drizzle/meta/_journal.json',
];

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function escapedRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Validate a drizzle migration directory (journal + `<tag>.sql` files).
 * Checks contiguous `idx`, every journal tag having its SQL file, and optional required/expected tags.
 */
export function verifyDrizzleMigrations(drizzleDir, { expectedLatestTag, requiredTags = [] } = {}) {
  const root = path.resolve(drizzleDir);
  const problems = [];
  const tags = [];
  const entries = [];
  const journalPath = path.join(root, 'meta', '_journal.json');
  if (!existsSync(journalPath)) {
    return { ok: false, problems: ['drizzle journal missing: meta/_journal.json'], tags, latestTag: null, entries };
  }
  let journal;
  try {
    journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  } catch (err) {
    return { ok: false, problems: [`drizzle journal is not valid JSON: ${err.message}`], tags, latestTag: null, entries };
  }
  const rawEntries = Array.isArray(journal.entries) ? journal.entries : [];
  if (!rawEntries.length) problems.push('drizzle journal has no entries');
  rawEntries.forEach((entry, position) => {
    const idx = Number(entry?.idx);
    const tag = String(entry?.tag ?? '');
    if (!Number.isInteger(idx) || idx !== position) {
      problems.push(`drizzle journal idx ${entry?.idx} at position ${position} is not contiguous (expected ${position})`);
    }
    if (!tag) {
      problems.push(`drizzle journal entry at position ${position} has an empty tag`);
      return;
    }
    tags.push(tag);
    entries.push({ idx: Number.isInteger(idx) ? idx : position, tag });
    if (!existsSync(path.join(root, `${tag}.sql`))) {
      problems.push(`drizzle journal tag is missing its SQL file: ${tag}.sql`);
    }
  });
  const latestTag = tags.at(-1) ?? null;
  for (const required of requiredTags) {
    if (!tags.includes(required)) problems.push(`drizzle journal is missing required migration tag: ${required}`);
  }
  if (expectedLatestTag && latestTag !== expectedLatestTag) {
    problems.push(
      `drizzle latest migration tag ${JSON.stringify(latestTag)} != expected ${JSON.stringify(expectedLatestTag)}`,
    );
  }
  return { ok: problems.length === 0, problems, tags, latestTag, entries };
}

/**
 * Read-only integrity check for a prepared standalone runtime directory.
 * Verifies required files, manifest checksums, drizzle journal/SQL parity and the embedded
 * `__DAMAIL_BUILD__` version. Never downloads, extracts or writes anything.
 */
export async function checkStandaloneRuntime(dir = OUT_DIR, { expectedLatestMigrationTag, expectVersion } = {}) {
  const root = path.resolve(dir);
  const problems = [];
  const info = {
    dir: root,
    latestMigrationTag: null,
    embeddedVersion: null,
    manifest: null,
  };

  for (const rel of REQUIRED_RUNTIME_FILES) {
    if (!existsSync(path.join(root, rel))) problems.push(`missing runtime component: ${rel}`);
  }

  let manifest = null;
  const manifestPath = path.join(root, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      info.manifest = {
        schemaVersion: manifest.schemaVersion,
        nodeVersion: manifest.nodeVersion,
        pgVersion: manifest.pgVersion,
        preparedAt: manifest.preparedAt,
      };
    } catch (err) {
      problems.push(`manifest.json is not valid JSON: ${err.message}`);
    }
  }
  if (manifest) {
    if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
      problems.push(`manifest schemaVersion ${manifest.schemaVersion} != ${MANIFEST_SCHEMA_VERSION}`);
    }
    for (const key of ['nodeSha256', 'pgSha256', 'serverBundleSha256', 'bootstrapSha256']) {
      if (!SHA256_HEX_RE.test(String(manifest[key] || '').toLowerCase())) {
        problems.push(`manifest ${key} is not a 64-character hex SHA256`);
      }
    }
    if (
      manifest.nodeVersion === NODE_VERSION &&
      NODE_EXPECTED_SHA256 &&
      String(manifest.nodeSha256 || '').toLowerCase() !== NODE_EXPECTED_SHA256.toLowerCase()
    ) {
      problems.push(`manifest nodeSha256 does not match pinned Node ${NODE_VERSION} checksum`);
    }
    if (
      manifest.pgVersion === PG_VERSION &&
      PG_EXPECTED_SHA256 &&
      String(manifest.pgSha256 || '').toLowerCase() !== PG_EXPECTED_SHA256.toLowerCase()
    ) {
      problems.push(`manifest pgSha256 does not match pinned PostgreSQL ${PG_VERSION} checksum`);
    }
    for (const [rel, key] of [
      ['node/node.exe', 'nodeSha256'],
      ['server/index.js', 'serverBundleSha256'],
      ['standalone-bootstrap.mjs', 'bootstrapSha256'],
    ]) {
      const file = path.join(root, rel);
      const expected = String(manifest[key] || '').toLowerCase();
      if (!existsSync(file) || !SHA256_HEX_RE.test(expected)) continue;
      const actual = await sha256File(file);
      if (actual !== expected) {
        problems.push(`SHA256 mismatch for ${rel}: manifest ${key}=${expected.slice(0, 12)}... actual=${actual.slice(0, 12)}...`);
      }
    }
  }

  const runtimeDrizzleDir = path.join(root, 'server', 'drizzle');
  if (existsSync(runtimeDrizzleDir)) {
    const drizzle = verifyDrizzleMigrations(runtimeDrizzleDir, { expectedLatestTag: expectedLatestMigrationTag });
    problems.push(...drizzle.problems);
    info.latestMigrationTag = drizzle.latestTag;
  }

  const bundlePath = path.join(root, 'server', 'index.js');
  if (existsSync(bundlePath)) {
    const bundle = readFileSync(bundlePath, 'utf8');
    const embedded = /["']?version["']?\s*:\s*["']([^"']+)["']/.exec(bundle);
    info.embeddedVersion = embedded ? embedded[1] : null;
    if (expectVersion && !new RegExp(`["']?version["']?\\s*:\\s*["']${escapedRegex(expectVersion)}["']`).test(bundle)) {
      problems.push(
        `server/index.js does not embed __DAMAIL_BUILD__ version ${expectVersion} (found ${JSON.stringify(info.embeddedVersion)})`,
      );
    }
  }

  return { ok: problems.length === 0, problems, info };
}

async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--check')) {
    const dirIdx = argv.indexOf('--dir');
    const dir = dirIdx >= 0 && argv[dirIdx + 1] ? path.resolve(argv[dirIdx + 1]) : OUT_DIR;
    const buildInfo = resolveStandaloneBuildInfo();
    const repoJournal = JSON.parse(
      readFileSync(path.join(REPO_ROOT, 'server', 'drizzle', 'meta', '_journal.json'), 'utf8'),
    );
    const expectedLatestMigrationTag = repoJournal.entries?.at(-1)?.tag;
    const result = await checkStandaloneRuntime(dir, {
      expectVersion: buildInfo.version,
      expectedLatestMigrationTag,
    });
    console.log(JSON.stringify({ check: 'standalone-runtime', ...result }, null, 2));
    if (!result.ok) {
      for (const problem of result.problems) console.error(`[prepare-standalone --check] ${problem}`);
      return 1;
    }
    console.log(
      `[prepare-standalone --check] OK ${dir} (version=${buildInfo.version}, latestMigration=${expectedLatestMigrationTag})`,
    );
    return 0;
  }

  // Validate both expected SHA256 checksums up-front before doing any network or staging work (M-18).
  const expectedNodeSha = assertValidSha256(`Node ${NODE_VERSION}`, NODE_EXPECTED_SHA256);
  const expectedPgSha = assertValidSha256(`PostgreSQL ${PG_VERSION}`, PG_EXPECTED_SHA256);

  mkdirSync(CACHE_DIR, { recursive: true });
  mkdirSync(OUT_DIR, { recursive: true });

  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  let prevManifest = null;
  if (existsSync(manifestPath)) {
    try {
      prevManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      prevManifest = null;
    }
  }

  // Always rebuild server bundle & bootstrap (fast, <1s)
  const { serverBundleSha256, bootstrapSha256 } = await buildUpstreamServer();

  // Node.js 22 LTS Windows x64 — verify staged binary SHA256 even on cache hit
  const nodeOut = path.join(OUT_DIR, 'node', 'node.exe');
  let nodeSha = '';
  let nodeVerified = false;
  if (!FORCE && existsSync(nodeOut) && prevManifest?.nodeVersion === NODE_VERSION) {
    const stagedSha = (await sha256File(nodeOut)).toLowerCase();
    if (stagedSha === expectedNodeSha) {
      nodeSha = stagedSha;
      nodeVerified = true;
      log(`Verified staged node/node.exe (${NODE_VERSION}, sha256=${nodeSha.slice(0, 16)}...)`);
    } else {
      log(`Staged node/node.exe checksum mismatch; re-staging...`);
    }
  }
  if (!nodeVerified) {
    const cachedNode = path.join(CACHE_DIR, `node-${NODE_VERSION}-win-x64.exe`);
    nodeSha = await downloadFile(NODE_URL, cachedNode, expectedNodeSha);
    mkdirSync(path.dirname(nodeOut), { recursive: true });
    copyFileSync(cachedNode, nodeOut);
    log(`Installed verified node/node.exe (${NODE_VERSION})`);
  }

  // Portable PostgreSQL 17 Windows x64 (pruned)
  const pgBinCheck = path.join(OUT_DIR, 'pgsql', 'bin', 'postgres.exe');
  const pgTrgmCheck = path.join(OUT_DIR, 'pgsql', 'lib', 'pg_trgm.dll');
  const pgBkiCheck = path.join(OUT_DIR, 'pgsql', 'share', 'postgres.bki');
  const pgCopyrightCheck = path.join(OUT_DIR, 'pgsql', 'COPYRIGHT');
  let pgSha = prevManifest?.pgSha256 || '';
  if (
    FORCE ||
    !existsSync(pgBinCheck) ||
    !existsSync(pgTrgmCheck) ||
    !existsSync(pgBkiCheck) ||
    !existsSync(pgCopyrightCheck) ||
    prevManifest?.pgVersion !== PG_VERSION ||
    prevManifest?.pgSha256?.toLowerCase() !== expectedPgSha ||
    prevManifest?.schemaVersion !== MANIFEST_SCHEMA_VERSION
  ) {
    const cachedPgZip = path.join(CACHE_DIR, PG_ZIP_NAME);
    pgSha = await downloadFile(PG_URL, cachedPgZip, expectedPgSha);
    const stageDir = path.join(CACHE_DIR, `pg-extract-${PG_VERSION}`);
    log(`Extracting ${PG_ZIP_NAME} ...`);
    extractZip(cachedPgZip, stageDir);
    pruneAndInstallPostgres(stageDir);
    rmSync(stageDir, { recursive: true, force: true });
  } else {
    log(`Verified PostgreSQL ${PG_VERSION} already staged in resources/standalone/pgsql/`);
  }

  // Ensure license files & notices are always staged alongside binaries
  stageLicenseNotices();

  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    nodeVersion: NODE_VERSION,
    nodeSha256: nodeSha,
    pgVersion: PG_VERSION,
    pgSha256: pgSha,
    serverBundleSha256,
    bootstrapSha256,
    preparedAt: new Date().toISOString(),
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const nodeMb = (dirSizeBytes(path.join(OUT_DIR, 'node')) / 1048576).toFixed(1);
  const pgMb = (dirSizeBytes(path.join(OUT_DIR, 'pgsql')) / 1048576).toFixed(1);
  const srvMb = (dirSizeBytes(path.join(OUT_DIR, 'server')) / 1048576).toFixed(1);
  const totalMb = (dirSizeBytes(OUT_DIR) / 1048576).toFixed(1);
  log(`Standalone runtime ready: total=${totalMb} MB (node=${nodeMb} MB, pgsql=${pgMb} MB, server=${srvMb} MB)`);
  return 0;
}

const isDirectRun =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main()
    .then((code) => {
      if (typeof code === 'number' && code !== 0) process.exit(code);
    })
    .catch((err) => {
      console.error('[prepare-standalone] ERROR:', err);
      process.exit(1);
    });
}
