/**
 * Seam E — `verify-damail` skill copy anti-drift helper (`scripts/verify-damail-sync.mjs`).
 *
 * The canonical skill lives at `.agents/skills/verify-damail/` (Codex / Devin / Antigravity) and a
 * byte-identical copy at `.claude/skills/verify-damail/` (Claude Code; symlinks do not survive Windows
 * clones). `--check` must exit non-zero on any byte drift, missing/extra file, or invalid SKILL.md YAML
 * frontmatter; `--sync` mirrors canonical -> copy.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const HELPER = path.join(REPO_ROOT, 'scripts', 'verify-damail-sync.mjs');

function run(args: string[], opts: { cwd?: string } = {}) {
  return spawnSync(process.execPath, [HELPER, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

const VALID_SKILL = `---
name: verify-damail
description: "Verify DaMail desktop, mobile and HarmonyOS clients end to end."
---

# Verify DaMail

Body text.
`;

const tempRoots: string[] = [];

function makeTempRepo(options: { skill?: string; extraFiles?: Record<string, string> } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'damail-verify-sync-'));
  tempRoots.push(root);
  const canonical = path.join(root, '.agents', 'skills', 'verify-damail');
  fs.mkdirSync(path.join(canonical, 'features'), { recursive: true });
  fs.writeFileSync(path.join(canonical, 'SKILL.md'), options.skill ?? VALID_SKILL);
  fs.writeFileSync(path.join(canonical, 'features', 'README.md'), '# Features\n');
  fs.writeFileSync(path.join(canonical, 'features', 'search.md'), '# Search\n');
  for (const [rel, content] of Object.entries(options.extraFiles ?? {})) {
    const full = path.join(canonical, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

function listFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

describe('verify-damail sync/check helper', () => {
  it('--sync mirrors canonical .agents/skills/verify-damail to .claude/skills/verify-damail byte-for-byte and --check passes', () => {
    const root = makeTempRepo({ extraFiles: { 'scripts/helper.mjs': 'console.log("hi");\n' } });
    const sync = run(['--sync', '--root', root]);
    assert.equal(sync.status, 0, `stdout:\n${sync.stdout}\nstderr:\n${sync.stderr}`);

    const canonical = path.join(root, '.agents', 'skills', 'verify-damail');
    const copy = path.join(root, '.claude', 'skills', 'verify-damail');
    assert.deepEqual(listFilesRecursive(copy), listFilesRecursive(canonical));
    for (const rel of listFilesRecursive(canonical)) {
      assert.deepEqual(fs.readFileSync(path.join(copy, rel)), fs.readFileSync(path.join(canonical, rel)), rel);
    }

    const check = run(['--check', '--root', root]);
    assert.equal(check.status, 0, `stdout:\n${check.stdout}\nstderr:\n${check.stderr}`);
    assert.match(check.stdout, /OK/);
  });

  it('--check fails on any byte drift and --sync repairs it', () => {
    const root = makeTempRepo();
    assert.equal(run(['--sync', '--root', root]).status, 0);
    const copyFile = path.join(root, '.claude', 'skills', 'verify-damail', 'features', 'search.md');
    fs.appendFileSync(copyFile, 'drifted byte\n');

    const drifted = run(['--check', '--root', root]);
    assert.notEqual(drifted.status, 0, 'a one-byte drift must fail --check');
    assert.match(drifted.stdout + drifted.stderr, /features\/search\.md/);

    assert.equal(run(['--sync', '--root', root]).status, 0);
    assert.equal(run(['--check', '--root', root]).status, 0);
  });

  it('--check fails on missing or extra copy files and --sync restores exact parity', () => {
    const root = makeTempRepo();
    assert.equal(run(['--sync', '--root', root]).status, 0);
    const copyRoot = path.join(root, '.claude', 'skills', 'verify-damail');

    fs.rmSync(path.join(copyRoot, 'features', 'README.md'));
    const missing = run(['--check', '--root', root]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stdout + missing.stderr, /features\/README\.md/);

    fs.writeFileSync(path.join(copyRoot, 'extra-stale.md'), 'stale\n');
    const extra = run(['--check', '--root', root]);
    assert.notEqual(extra.status, 0);
    assert.match(extra.stdout + extra.stderr, /extra-stale\.md/);

    assert.equal(run(['--sync', '--root', root]).status, 0);
    assert.equal(fs.existsSync(path.join(copyRoot, 'extra-stale.md')), false, '--sync must remove extra files from the copy');
    assert.equal(run(['--check', '--root', root]).status, 0);
  });

  it('--check rejects invalid SKILL.md YAML frontmatter', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['unquoted colon in description', '---\nname: verify-damail\ndescription: Verify DaMail: desktop and mobile\n---\n\n# Body\n', /description|frontmatter/i],
      ['missing name', '---\ndescription: "Verify DaMail."\n---\n\n# Body\n', /name/i],
      ['missing description', '---\nname: verify-damail\n---\n\n# Body\n', /description/i],
      ['wrong skill name', '---\nname: verify-other\ndescription: "Verify DaMail."\n---\n\n# Body\n', /verify-damail/i],
      ['unterminated double quote', '---\nname: verify-damail\ndescription: "Verify DaMail.\n---\n\n# Body\n', /description|quote/i],
      ['single-quoted description', "---\nname: verify-damail\ndescription: 'Verify DaMail.'\n---\n\n# Body\n", /double-quoted/i],
      ['tab indentation', '---\nname: verify-damail\n\tdescription: "Verify DaMail."\n---\n\n# Body\n', /tab|frontmatter/i],
      ['missing closing delimiter', '---\nname: verify-damail\ndescription: "Verify DaMail."\n\n# Body\n', /frontmatter|delimiter/i],
    ];
    for (const [label, skill, pattern] of cases) {
      const root = makeTempRepo({ skill });
      assert.equal(run(['--sync', '--root', root]).status, 0, `${label}: sync should copy canonical bytes`);
      const check = run(['--check', '--root', root]);
      assert.notEqual(check.status, 0, `${label}: --check must fail`);
      assert.match(check.stdout + check.stderr, pattern, `${label}: ${check.stdout}\n${check.stderr}`);
    }

    // Escaped quotes inside a single-line double-quoted description stay valid.
    const valid = makeTempRepo({
      skill: '---\nname: verify-damail\ndescription: "Verify \\"DaMail\\" clients end to end."\n---\n\n# Body\n',
    });
    assert.equal(run(['--sync', '--root', valid]).status, 0);
    assert.equal(run(['--check', '--root', valid]).status, 0);
  });

  it('the repository itself ships byte-identical verify-damail copies with valid frontmatter', () => {
    const check = run(['--check']);
    assert.equal(check.status, 0, `stdout:\n${check.stdout}\nstderr:\n${check.stderr}`);
    assert.match(check.stdout, /OK/);
    assert.match(check.stdout, /verify-damail/);
  });
});
