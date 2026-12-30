#!/usr/bin/env node
/**
 * Keep the project-local `verify-damail` skill copies in lockstep:
 *
 *   canonical: .agents/skills/verify-damail/   (read by Codex, Devin, Antigravity)
 *   copy:      .claude/skills/verify-damail/   (read by Claude Code; byte-identical, no symlinks —
 *              git symlinks do not survive Windows clones)
 *
 * Usage:
 *   node scripts/verify-damail-sync.mjs --check [--root <repo>]   # exit 0 only if byte-identical + valid frontmatter
 *   node scripts/verify-damail-sync.mjs --sync  [--root <repo>]   # mirror canonical -> copy, then check
 *
 * `--check` fails (exit 1) on any byte drift, missing/extra file in the copy, or invalid SKILL.md
 * YAML frontmatter (must be `name: verify-damail` + a single-line double-quoted `description`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SKILL_NAME = 'verify-damail';
const CANONICAL_REL = path.join('.agents', 'skills', SKILL_NAME);
const COPY_REL = path.join('.claude', 'skills', SKILL_NAME);
const BACKTICK = String.fromCharCode(96);

const ALLOWED_FRONTMATTER_KEYS = new Set(['name', 'description', 'disable-model-invocation', 'license']);

function listFilesRecursive(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

/**
 * Validate the SKILL.md YAML frontmatter (strict subset: flat keys, `name` plain identifier,
 * `description` a single-line double-quoted string). Invalid YAML or a missing/mismatched key fails.
 */
export function parseSkillFrontmatter(text) {
  const problems = [];
  const fields = {};
  const normalized = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines[0] !== '---') {
    return { ok: false, problems: ['SKILL.md must start with a YAML frontmatter delimiter ---'], fields };
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) {
    return { ok: false, problems: ['SKILL.md frontmatter is missing its closing --- delimiter'], fields };
  }
  const seen = new Set();
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (line.includes('\t')) {
      problems.push(`frontmatter line ${i + 1}: tab characters are not allowed`);
      continue;
    }
    if (/^\s/.test(line)) {
      problems.push(`frontmatter line ${i + 1}: unexpected indentation (only top-level keys are supported)`);
      continue;
    }
    const match = /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(line);
    if (!match) {
      problems.push(`frontmatter line ${i + 1}: expected a "key: value" pair`);
      continue;
    }
    const [, key, rawValue] = match;
    if (seen.has(key)) {
      problems.push(`frontmatter duplicate key: ${key}`);
      continue;
    }
    seen.add(key);
    if (!ALLOWED_FRONTMATTER_KEYS.has(key)) {
      problems.push(`frontmatter unsupported key: ${key}`);
      continue;
    }
    if (key === 'description') {
      if (!rawValue.startsWith('"')) {
        problems.push('frontmatter description must be a double-quoted single-line string');
        continue;
      }
      if (!/^"(?:[^"\\]|\\.)*"\s*$/.test(rawValue)) {
        problems.push('frontmatter description has an unterminated or invalid double-quoted string');
        continue;
      }
      try {
        const decoded = JSON.parse(rawValue);
        if (typeof decoded !== 'string' || /[\r\n]/.test(decoded)) {
          problems.push('frontmatter description must stay on a single line');
          continue;
        }
        fields.description = decoded;
      } catch {
        problems.push('frontmatter description contains an invalid escape sequence');
      }
    } else if (key === 'name') {
      const value = rawValue.trim();
      if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) {
        problems.push('frontmatter name must be a plain lowercase identifier');
        continue;
      }
      fields.name = value;
    } else if (key === 'disable-model-invocation') {
      const value = rawValue.trim();
      if (value !== 'true' && value !== 'false') {
        problems.push('frontmatter disable-model-invocation must be true or false');
        continue;
      }
      fields[key] = value === 'true';
    } else if (key === 'license') {
      fields.license = rawValue.trim();
    }
  }
  if (!fields.name) problems.push('frontmatter is missing the required "name" key');
  else if (fields.name !== SKILL_NAME) problems.push(`frontmatter name must be "${SKILL_NAME}" (got "${fields.name}")`);
  if (!fields.description) problems.push('frontmatter is missing the required "description" key');
  else if (fields.description.length < 20) problems.push('frontmatter description is too short to describe the app/surface');
  return { ok: problems.length === 0, problems, fields };
}

/** Compare canonical and copy trees byte-for-byte. */
export function diffSkillTrees(canonicalDir, copyDir) {
  const problems = [];
  const canonicalExists = fs.existsSync(canonicalDir);
  const copyExists = fs.existsSync(copyDir);
  if (!canonicalExists) problems.push(`canonical skill directory missing: ${canonicalDir}`);
  if (!copyExists) problems.push(`copy skill directory missing: ${copyDir}`);
  if (!canonicalExists || !copyExists) {
    return { ok: false, problems, missing: [], extra: [], changed: [], files: [] };
  }
  const canonicalFiles = listFilesRecursive(canonicalDir);
  const copyFiles = listFilesRecursive(copyDir);
  const canonicalSet = new Set(canonicalFiles);
  const copySet = new Set(copyFiles);
  const missing = canonicalFiles.filter((file) => !copySet.has(file));
  const extra = copyFiles.filter((file) => !canonicalSet.has(file));
  const changed = canonicalFiles.filter((file) => {
    if (!copySet.has(file)) return false;
    return !fs.readFileSync(path.join(canonicalDir, file)).equals(fs.readFileSync(path.join(copyDir, file)));
  });
  for (const file of missing) problems.push(`missing in copy: ${file}`);
  for (const file of extra) problems.push(`extra in copy (not in canonical): ${file}`);
  for (const file of changed) problems.push(`byte drift in copy: ${file}`);
  return { ok: problems.length === 0, problems, missing, extra, changed, files: canonicalFiles };
}

/** Mirror canonical -> copy (delete stale copy files, copy every canonical file byte-for-byte). */
export function syncSkillTree(canonicalDir, copyDir) {
  if (!fs.existsSync(canonicalDir)) {
    throw new Error(`canonical skill directory missing: ${canonicalDir}`);
  }
  fs.rmSync(copyDir, { recursive: true, force: true });
  fs.mkdirSync(copyDir, { recursive: true });
  const files = listFilesRecursive(canonicalDir);
  for (const rel of files) {
    const src = path.join(canonicalDir, rel);
    const dst = path.join(copyDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(src).mode;
      if (mode & 0o111) fs.chmodSync(dst, mode);
    }
  }
  return { copied: files.length, files };
}

/** Validate canonical structure/frontmatter + byte parity of the Claude copy. */
export function checkRepo(root) {
  const canonicalDir = path.join(root, CANONICAL_REL);
  const copyDir = path.join(root, COPY_REL);
  const problems = [];
  let frontmatter = null;

  const skillPath = path.join(canonicalDir, 'SKILL.md');
  if (!fs.existsSync(skillPath)) {
    problems.push(`canonical SKILL.md missing: ${path.join(CANONICAL_REL, 'SKILL.md')}`);
  } else {
    frontmatter = parseSkillFrontmatter(fs.readFileSync(skillPath, 'utf8'));
    problems.push(...frontmatter.problems);
  }

  const featuresDir = path.join(canonicalDir, 'features');
  if (!fs.existsSync(path.join(featuresDir, 'README.md'))) {
    problems.push('canonical features/README.md missing');
  } else {
    const featureFiles = fs
      .readdirSync(featuresDir)
      .filter((name) => name.endsWith('.md') && name !== 'README.md');
    if (!featureFiles.length) problems.push('canonical features/ must contain at least one feature file');
  }

  const diff = diffSkillTrees(canonicalDir, copyDir);
  problems.push(...diff.problems);

  const copySkillPath = path.join(copyDir, 'SKILL.md');
  if (fs.existsSync(copySkillPath)) {
    const copyFm = parseSkillFrontmatter(fs.readFileSync(copySkillPath, 'utf8'));
    for (const problem of copyFm.problems) problems.push(`copy SKILL.md: ${problem}`);
  }

  return {
    ok: problems.length === 0,
    problems,
    canonicalDir,
    copyDir,
    files: diff.files,
    frontmatter: frontmatter?.ok ? frontmatter.fields : null,
  };
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(
      `Usage: node scripts/verify-damail-sync.mjs [--check | --sync] [--root <repo>]\n` +
        `  --check  verify byte parity and SKILL.md frontmatter (default)\n` +
        `  --sync   mirror ${CANONICAL_REL} -> ${COPY_REL}, then check`,
    );
    return 0;
  }
  const rootIdx = argv.indexOf('--root');
  const root =
    rootIdx >= 0 && argv[rootIdx + 1]
      ? path.resolve(argv[rootIdx + 1])
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const wantSync = argv.includes('--sync');
  const wantCheck = argv.includes('--check') || !wantSync;
  const canonicalDir = path.join(root, CANONICAL_REL);
  const copyDir = path.join(root, COPY_REL);

  if (wantSync) {
    try {
      const res = syncSkillTree(canonicalDir, copyDir);
      console.log(`[verify-damail-sync] synced ${res.copied} file(s): ${CANONICAL_REL} -> ${COPY_REL}`);
    } catch (err) {
      console.error(`[verify-damail-sync] ${err.message}`);
      return 1;
    }
  }
  if (wantCheck) {
    const res = checkRepo(root);
    if (!res.ok) {
      for (const problem of res.problems) console.error(`[verify-damail-sync] ${problem}`);
      console.error(`[verify-damail-sync] FAILED: ${res.problems.length} problem(s)`);
      return 1;
    }
    console.log(
      `[verify-damail-sync] OK: ${res.files.length} byte-identical file(s) in .agents/.claude; ` +
        `SKILL.md frontmatter valid (name=${res.frontmatter.name}) — note: ${BACKTICK}.claude/skills/${SKILL_NAME}/${BACKTICK} is the Claude Code copy`,
    );
    return 0;
  }
  return 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main();
}
