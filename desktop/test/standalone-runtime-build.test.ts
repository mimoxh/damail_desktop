/**
 * Seam B — standalone runtime builder public contract.
 *
 * - `prepare-standalone-runtime.mjs` is import-safe (main guard) and exports the esbuild build
 *   options so the standalone bundle embeds the real desktop version via `__DAMAIL_BUILD__`,
 *   matching the structure of upstream `server/scripts/build.mjs`.
 * - `checkStandaloneRuntime(dir, options)` / `--check` validates an already prepared runtime
 *   directory (manifest hashes, required PostgreSQL/Node components, drizzle journal + files,
 *   embedded build version) without touching the network or writing files.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const PREPARE_SCRIPT = path.join(DESKTOP_DIR, 'scripts', 'prepare-standalone-runtime.mjs');

type PrepareModule = {
  resolveStandaloneBuildInfo(options?: { desktopDir?: string; env?: Record<string, string | undefined> }): {
    version: string;
    commit: string | null;
  };
  buildServerEsbuildOptions(input: { serverDir: string; outIndex: string; version: string; commit: string | null }): {
    entryPoints: string[];
    bundle: boolean;
    platform: string;
    format: string;
    target: string;
    external: string[];
    banner: { js: string };
    define: Record<string, string>;
    outfile: string;
    absWorkingDir: string;
  };
  checkStandaloneRuntime(
    dir?: string,
    options?: { expectedLatestMigrationTag?: string; expectVersion?: string },
  ): Promise<{
    ok: boolean;
    problems: string[];
    info: { latestMigrationTag?: string | null; embeddedVersion?: string | null; [key: string]: unknown };
  }>;
};

let prepareModule: PrepareModule;

async function loadPrepareModule(): Promise<PrepareModule> {
  if (prepareModule) return prepareModule;
  // Probe import safety in a child process first: an intentionally invalid pinned Node version makes an
  // unguarded `main()` throw before any filesystem write or network download, proving whether importing
  // the module executes the CLI.
  const probe = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(PREPARE_SCRIPT).href)}); console.log('IMPORT_OK');`],
    {
      cwd: DESKTOP_DIR,
      env: { ...process.env, DAMAIL_NODE_VERSION: 'v0.0.0-import-probe' },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  assert.equal(
    probe.status,
    0,
    `importing prepare-standalone-runtime.mjs must not run the CLI (exit=${probe.status})\nstdout:\n${probe.stdout}\nstderr:\n${probe.stderr}`,
  );
  assert.ok(probe.stdout.includes('IMPORT_OK'));
  prepareModule = (await import(pathToFileURL(PREPARE_SCRIPT).href)) as PrepareModule;
  return prepareModule;
}

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

const REQUIRED_FILES: Array<[string, Buffer | string]> = [
  ['node/node.exe', 'fake-node-exe-bytes'],
  ['node/LICENSE', 'node license'],
  ['pgsql/bin/postgres.exe', 'fake-postgres'],
  ['pgsql/bin/initdb.exe', 'fake-initdb'],
  ['pgsql/bin/pg_ctl.exe', 'fake-pgctl'],
  ['pgsql/bin/pg_isready.exe', 'fake-pgready'],
  ['pgsql/bin/createdb.exe', 'fake-createdb'],
  ['pgsql/lib/pg_trgm.dll', 'fake-trgm'],
  ['pgsql/lib/plpgsql.dll', 'fake-plpgsql'],
  ['pgsql/lib/dict_snowball.dll', 'fake-snowball'],
  ['pgsql/lib/utf8_and_gbk.dll', 'fake-gbk'],
  ['pgsql/lib/utf8_and_win.dll', 'fake-win'],
  ['pgsql/share/postgres.bki', 'fake-bki'],
  ['pgsql/share/extension/pg_trgm.control', 'fake-control'],
  ['pgsql/COPYRIGHT', 'fake-copyright'],
  ['THIRD_PARTY_NOTICES.md', 'notices'],
  ['standalone-bootstrap.mjs', "// bootstrap\n"],
  ['server/package.json', '{"name":"damail-standalone-server","private":true,"type":"module"}\n'],
  ['server/drizzle/0000_extensions.sql', 'CREATE EXTENSION IF NOT EXISTS pg_trgm;\n'],
];

function makeRuntimeFixture(
  root: string,
  opts: {
    version?: string;
    commit?: string | null;
    latestJournalTag?: string;
    journalTags?: string[];
    bundleContent?: string;
    nodeVersion?: string;
    pgVersion?: string;
  } = {},
): void {
  const version = opts.version ?? '0.8.0';
  const commit = opts.commit === undefined ? 'abc1234' : opts.commit;
  const journalTags = opts.journalTags ?? ['0000_extensions', '0034_unsubscribe_draft', opts.latestJournalTag ?? '0035_message_grams'];
  const bundleContent =
    opts.bundleContent ?? `var build = { version: "${version}", commit: ${commit === null ? 'null' : `"${commit}"`} };\n`;

  fs.mkdirSync(root, { recursive: true });
  for (const [rel, content] of REQUIRED_FILES) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  for (const tag of journalTags) {
    const sqlPath = path.join(root, 'server', 'drizzle', `${tag}.sql`);
    if (!fs.existsSync(sqlPath)) fs.writeFileSync(sqlPath, `-- ${tag}\n`);
  }
  const journalOut = path.join(root, 'server', 'drizzle', 'meta', '_journal.json');
  fs.mkdirSync(path.dirname(journalOut), { recursive: true });
  fs.writeFileSync(journalOut, JSON.stringify({ entries: journalTags.map((tag, idx) => ({ idx, tag })) }));
  fs.writeFileSync(path.join(root, 'server', 'index.js'), bundleContent);

  const nodeBytes = fs.readFileSync(path.join(root, 'node', 'node.exe'));
  const pgSha = sha256('fake-pg-archive');
  fs.writeFileSync(
    path.join(root, 'manifest.json'),
    JSON.stringify(
      {
        schemaVersion: 3,
        nodeVersion: opts.nodeVersion ?? 'v22.0.0-fixture',
        nodeSha256: sha256(nodeBytes),
        pgVersion: opts.pgVersion ?? '17.0.0-fixture',
        pgSha256: pgSha,
        serverBundleSha256: sha256(bundleContent),
        bootstrapSha256: sha256(fs.readFileSync(path.join(root, 'standalone-bootstrap.mjs'))),
        preparedAt: '2026-12-30T00:00:00.000Z',
      },
      null,
      2,
    ),
  );
}

describe('prepare-standalone-runtime module contract', () => {
  let tmpRoot: string;
  let fixtureDir: string;

  before(async () => {
    await loadPrepareModule();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'damail-standalone-runtime-test-'));
    fixtureDir = path.join(tmpRoot, 'good');
    makeRuntimeFixture(fixtureDir, { version: '0.8.0', commit: 'abc1234' });
  });

  after(() => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('imports without running the CLI and exposes the public seam functions', () => {
    assert.equal(typeof prepareModule.resolveStandaloneBuildInfo, 'function');
    assert.equal(typeof prepareModule.buildServerEsbuildOptions, 'function');
    assert.equal(typeof prepareModule.checkStandaloneRuntime, 'function');
  });

  it('resolves the real desktop version 0.8.0 and a commit (or null)', async () => {
    const mod = await loadPrepareModule();
    const info = mod.resolveStandaloneBuildInfo();
    const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8')) as { version: string };
    assert.equal(info.version, pkg.version);
    assert.equal(info.version, '0.8.0');
    assert.ok(info.commit === null || /^[0-9a-f]{7,40}$/.test(info.commit), `unexpected commit: ${info.commit}`);

    const overridden = mod.resolveStandaloneBuildInfo({ env: { DAMAIL_DESKTOP_COMMIT: 'deadbee' } });
    assert.equal(overridden.commit, 'deadbee');
  });

  it('builds esbuild options that inject __DAMAIL_BUILD__ { version, commit } like upstream server build', async () => {
    const mod = await loadPrepareModule();
    const serverDir = path.join(REPO_ROOT, 'server');
    const outIndex = path.join(serverDir, '..', 'out', 'index.js');
    const opts = mod.buildServerEsbuildOptions({ serverDir, outIndex, version: '0.8.0', commit: 'abc1234' });

    assert.deepEqual(JSON.parse(opts.define.__DAMAIL_BUILD__), { version: '0.8.0', commit: 'abc1234' });
    assert.equal(opts.bundle, true);
    assert.equal(opts.platform, 'node');
    assert.equal(opts.format, 'esm');
    assert.equal(opts.target, 'node22');
    assert.deepEqual(opts.external, ['pg-native']);
    assert.equal(opts.outfile, outIndex);
    assert.equal(opts.absWorkingDir, serverDir);
    assert.deepEqual(opts.entryPoints, [path.join(serverDir, 'src', 'index.ts')]);

    const upstream = fs.readFileSync(path.join(serverDir, 'scripts', 'build.mjs'), 'utf8');
    const bannerMatch = /banner:\s*\{\s*js:\s*"((?:[^"\\]|\\.)*)"/.exec(upstream);
    assert.ok(bannerMatch, 'server/scripts/build.mjs banner literal must be readable');
    assert.equal(opts.banner.js, JSON.parse(`"${bannerMatch[1]}"`), 'banner must match upstream server build');
    assert.match(upstream, /define:\s*\{\s*__DAMAIL_BUILD__:\s*JSON\.stringify\(\{\s*version,\s*commit\s*\}\)\s*\}/);

    const nullCommit = mod.buildServerEsbuildOptions({ serverDir, outIndex, version: '0.8.0', commit: null });
    assert.deepEqual(JSON.parse(nullCommit.define.__DAMAIL_BUILD__), { version: '0.8.0', commit: null });
  });

  it('checkStandaloneRuntime accepts a complete matching runtime and reports embedded version + latest migration', async () => {
    const mod = await loadPrepareModule();
    const result = await mod.checkStandaloneRuntime(fixtureDir, { expectVersion: '0.8.0' });
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
    assert.equal(result.info.latestMigrationTag, '0035_message_grams');
    assert.equal(result.info.embeddedVersion, '0.8.0');
  });

  it('checkStandaloneRuntime rejects missing components, hash mismatches and wrong embedded version', async () => {
    const mod = await loadPrepareModule();

    const missingDir = path.join(tmpRoot, 'missing-pg-trgm');
    makeRuntimeFixture(missingDir);
    fs.rmSync(path.join(missingDir, 'pgsql', 'lib', 'pg_trgm.dll'));
    const missing = await mod.checkStandaloneRuntime(missingDir, { expectVersion: '0.8.0' });
    assert.equal(missing.ok, false);
    assert.ok(missing.problems.some((p) => p.includes('pgsql/lib/pg_trgm.dll')), missing.problems.join('\n'));

    const tamperedDir = path.join(tmpRoot, 'tampered-node');
    makeRuntimeFixture(tamperedDir);
    fs.writeFileSync(path.join(tamperedDir, 'node', 'node.exe'), 'tampered-node-exe-bytes');
    const tampered = await mod.checkStandaloneRuntime(tamperedDir, { expectVersion: '0.8.0' });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.problems.some((p) => p.includes('node/node.exe')), tampered.problems.join('\n'));

    const staleBundleDir = path.join(tmpRoot, 'stale-bundle');
    makeRuntimeFixture(staleBundleDir, { version: '0.7.0', commit: 'old0000' });
    const stale = await mod.checkStandaloneRuntime(staleBundleDir, { expectVersion: '0.8.0' });
    assert.equal(stale.ok, false);
    assert.ok(stale.problems.some((p) => p.includes('0.8.0')), stale.problems.join('\n'));

    const brokenJournalDir = path.join(tmpRoot, 'broken-journal');
    makeRuntimeFixture(brokenJournalDir, { journalTags: ['0000_extensions', '0034_unsubscribe_draft', '0035_message_grams'] });
    fs.rmSync(path.join(brokenJournalDir, 'server', 'drizzle', '0034_unsubscribe_draft.sql'));
    const broken = await mod.checkStandaloneRuntime(brokenJournalDir, { expectVersion: '0.8.0' });
    assert.equal(broken.ok, false);
    assert.ok(broken.problems.some((p) => p.includes('0034_unsubscribe_draft.sql')), broken.problems.join('\n'));
  });

  it('CLI --check exits 0 on the good fixture and non-zero on a broken fixture without writing anything', () => {
    const good = spawnSync(
      process.execPath,
      [PREPARE_SCRIPT, '--check', '--dir', fixtureDir],
      { cwd: DESKTOP_DIR, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(good.status, 0, `stdout:\n${good.stdout}\nstderr:\n${good.stderr}`);
    assert.match(good.stdout, /"ok":\s*true/);

    const brokenDir = path.join(tmpRoot, 'cli-broken');
    makeRuntimeFixture(brokenDir);
    fs.rmSync(path.join(brokenDir, 'pgsql', 'bin', 'postgres.exe'));
    const broken = spawnSync(
      process.execPath,
      [PREPARE_SCRIPT, '--check', '--dir', brokenDir],
      { cwd: DESKTOP_DIR, encoding: 'utf8', timeout: 60_000 },
    );
    assert.notEqual(broken.status, 0, 'broken runtime must fail --check');
    assert.match(broken.stdout + broken.stderr, /pgsql\/bin\/postgres\.exe/);
  });
});
