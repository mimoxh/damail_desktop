#!/usr/bin/env node
/**
 * Reproducible Standalone Runtime Builder for DaMail Desktop (Windows x64).
 *
 * Prepares `desktop/src-tauri/resources/standalone/` containing:
 *  1. Upstream DaMail server ESM bundle (`server/index.js` + `server/drizzle/` + `server/package.json`)
 *     built cleanly without modifying a single line in `server/` or `web/`.
 *  2. Thin graceful-shutdown wrapper (`standalone-bootstrap.mjs`).
 *  3. Official Node.js 22 LTS Windows x64 binary (`node/node.exe`) with SHA256 verification.
 *  4. Pruned portable PostgreSQL 17 Windows x64 runtime (`pgsql/bin`, `pgsql/lib`, `pgsql/share`)
 *     retaining `postgres.exe`, `initdb.exe`, `pg_ctl.exe`, `pg_isready.exe`, `createdb.exe`,
 *     all required DLLs (including `pg_trgm.dll`, charset conversion DLLs, snowball), and `share/`.
 *
 * Caches downloaded archives in `desktop/.runtime-cache/` (gitignored).
 */

import { spawnSync } from 'node:child_process';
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
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const CACHE_DIR = path.join(DESKTOP_DIR, '.runtime-cache');
const OUT_DIR = path.join(DESKTOP_DIR, 'src-tauri', 'resources', 'standalone');
const BOOTSTRAP_SRC = path.join(DESKTOP_DIR, 'runtime', 'standalone-bootstrap.mjs');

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

const FORCE = process.argv.includes('--force');

function log(msg) {
  console.log(`[prepare-standalone] ${msg}`);
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function downloadFile(url, destPath, expectedSha256 = '') {
  if (existsSync(destPath)) {
    const stat = statSync(destPath);
    if (stat.size > 0) {
      if (expectedSha256) {
        const actual = await sha256File(destPath);
        if (actual.toLowerCase() === expectedSha256.toLowerCase()) {
          log(`Using verified cached file: ${path.basename(destPath)}`);
          return actual;
        }
        log(`Cache checksum mismatch for ${path.basename(destPath)}; re-downloading...`);
        rmSync(destPath, { force: true });
      } else {
        const actual = await sha256File(destPath);
        log(`Using cached file: ${path.basename(destPath)} (${(stat.size / 1048576).toFixed(1)} MB)`);
        return actual;
      }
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
  const actualSha = await sha256File(tmpPath);

  if (expectedSha256 && actualSha.toLowerCase() !== expectedSha256.toLowerCase()) {
    rmSync(tmpPath, { force: true });
    throw new Error(
      `SHA256 mismatch for ${url}: expected ${expectedSha256}, got ${actualSha}`,
    );
  }

  if (existsSync(destPath)) rmSync(destPath, { force: true });
  copyFileSync(tmpPath, destPath);
  rmSync(tmpPath, { force: true });
  log(`Downloaded ${path.basename(destPath)} (sha256=${actualSha.slice(0, 16)}...)`);
  return actualSha;
}

async function buildUpstreamServer() {
  log('Building upstream server ESM bundle (zero modifications to server/)...');
  const serverDir = path.join(REPO_ROOT, 'server');
  const distIndex = path.join(serverDir, 'dist', 'index.js');
  const drizzleSrc = path.join(serverDir, 'drizzle');

  // Invoke server's exact esbuild dependency via JS API (avoids Windows cmd.exe rm/cp & quote splitting).
  const serverRequire = createRequire(path.join(serverDir, 'package.json'));
  const esbuild = serverRequire('esbuild');
  await esbuild.build({
    entryPoints: [path.join(serverDir, 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['pg-native'],
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    outfile: distIndex,
    absWorkingDir: serverDir,
  });

  if (!existsSync(distIndex)) {
    throw new Error('Upstream server bundle build did not emit server/dist/index.js');
  }

  // Mirror drizzle into server/dist/drizzle too so `server/dist` stays self-consistent
  const distDrizzle = path.join(serverDir, 'dist', 'drizzle');
  rmSync(distDrizzle, { recursive: true, force: true });
  cpSync(drizzleSrc, distDrizzle, { recursive: true });

  const outServerDir = path.join(OUT_DIR, 'server');
  rmSync(outServerDir, { recursive: true, force: true });
  mkdirSync(outServerDir, { recursive: true });

  copyFileSync(distIndex, path.join(outServerDir, 'index.js'));
  cpSync(drizzleSrc, path.join(outServerDir, 'drizzle'), { recursive: true });
  writeFileSync(
    path.join(outServerDir, 'package.json'),
    JSON.stringify({ name: 'damail-standalone-server', private: true, type: 'module' }, null, 2) + '\n',
    'utf8',
  );
  copyFileSync(BOOTSTRAP_SRC, path.join(OUT_DIR, 'standalone-bootstrap.mjs'));

  const extSql = path.join(outServerDir, 'drizzle', '0000_extensions.sql');
  const journalJson = path.join(outServerDir, 'drizzle', 'meta', '_journal.json');
  if (!existsSync(extSql) || !existsSync(journalJson)) {
    throw new Error('Server drizzle migrations missing after copy');
  }
  const sqlFiles = readdirSync(path.join(outServerDir, 'drizzle')).filter((f) => f.endsWith('.sql'));
  log(`Bundled server/index.js (${(statSync(path.join(outServerDir, 'index.js')).size / 1048576).toFixed(2)} MB) + ${sqlFiles.length} SQL migrations`);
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

  log(`Pruned PostgreSQL ${PG_VERSION}: ${PG_KEEP_EXES.size} exes, ${binDllCount} bin DLLs (skipped ${skippedWxCount} wxWidgets GUI DLLs), ${libDllCount} lib DLLs, full share/`);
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

async function main() {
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
  await buildUpstreamServer();

  // Node.js 22 LTS Windows x64
  const nodeOut = path.join(OUT_DIR, 'node', 'node.exe');
  let nodeSha = prevManifest?.nodeSha256 || '';
  if (FORCE || !existsSync(nodeOut) || prevManifest?.nodeVersion !== NODE_VERSION) {
    const cachedNode = path.join(CACHE_DIR, `node-${NODE_VERSION}-win-x64.exe`);
    nodeSha = await downloadFile(NODE_URL, cachedNode, NODE_EXPECTED_SHA256);
    mkdirSync(path.dirname(nodeOut), { recursive: true });
    copyFileSync(cachedNode, nodeOut);
    log(`Installed node/node.exe (${NODE_VERSION})`);
  } else {
    log(`Node ${NODE_VERSION} already staged in resources/standalone/node/`);
  }

  // Portable PostgreSQL 17 Windows x64 (pruned)
  const pgBinCheck = path.join(OUT_DIR, 'pgsql', 'bin', 'postgres.exe');
  const pgTrgmCheck = path.join(OUT_DIR, 'pgsql', 'lib', 'pg_trgm.dll');
  const pgBkiCheck = path.join(OUT_DIR, 'pgsql', 'share', 'postgres.bki');
  let pgSha = prevManifest?.pgSha256 || '';
  if (
    FORCE ||
    !existsSync(pgBinCheck) ||
    !existsSync(pgTrgmCheck) ||
    !existsSync(pgBkiCheck) ||
    prevManifest?.pgVersion !== PG_VERSION ||
    prevManifest?.schemaVersion !== 2
  ) {
    const cachedPgZip = path.join(CACHE_DIR, PG_ZIP_NAME);
    pgSha = await downloadFile(PG_URL, cachedPgZip, PG_EXPECTED_SHA256);
    const stageDir = path.join(CACHE_DIR, `pg-extract-${PG_VERSION}`);
    log(`Extracting ${PG_ZIP_NAME} ...`);
    extractZip(cachedPgZip, stageDir);
    pruneAndInstallPostgres(stageDir);
    rmSync(stageDir, { recursive: true, force: true });
  } else {
    log(`PostgreSQL ${PG_VERSION} already staged in resources/standalone/pgsql/`);
  }

  const manifest = {
    schemaVersion: 2,
    nodeVersion: NODE_VERSION,
    nodeSha256: nodeSha,
    pgVersion: PG_VERSION,
    pgSha256: pgSha,
    preparedAt: new Date().toISOString(),
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const nodeMb = (dirSizeBytes(path.join(OUT_DIR, 'node')) / 1048576).toFixed(1);
  const pgMb = (dirSizeBytes(path.join(OUT_DIR, 'pgsql')) / 1048576).toFixed(1);
  const srvMb = (dirSizeBytes(path.join(OUT_DIR, 'server')) / 1048576).toFixed(1);
  const totalMb = (dirSizeBytes(OUT_DIR) / 1048576).toFixed(1);
  log(`Standalone runtime ready: total=${totalMb} MB (node=${nodeMb} MB, pgsql=${pgMb} MB, server=${srvMb} MB)`);
}

main().catch((err) => {
  console.error('[prepare-standalone] ERROR:', err);
  process.exit(1);
});
