/**
 * Desktop-only release & version metadata injected into Vite as `__APP_RELEASE__`.
 *
 * Strictly decoupled from inherited upstream `v*` git tags (e.g. `v0.5.0`):
 * - Version is read from `desktop/package.json` (e.g. `0.1.0`) plus current short commit hash.
 * - Git release history only includes `desktop-v*` tags and desktop branch commits.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseNotes } from '../../web/scripts/release-notes.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DESKTOP_PKG = fileURLToPath(new URL('../package.json', import.meta.url));

function git(...args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function readDesktopVersion() {
  const pkg = JSON.parse(readFileSync(DESKTOP_PKG, 'utf8'));
  return String(pkg.version || '0.1.0').trim();
}

function readCommits(range, maxCount = 30) {
  try {
    const raw = git(
      'log',
      `--max-count=${maxCount}`,
      '--format=%h%x1f%ad%x1f%s',
      '--date=short',
      '--no-merges',
      range,
    );
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, date, subject] = line.split('\x1f');
        return { sha, date, subject };
      });
  } catch {
    return [];
  }
}

export function desktopReleaseInfo() {
  const pkgVersion = readDesktopVersion();
  const envCommit = (process.env.DAMAIL_DESKTOP_COMMIT || '').trim();

  let commit = envCommit || null;
  let releases = [];
  let unreleased = [];
  let latestDesktopTag = null;

  try {
    if (!commit) {
      commit = git('rev-parse', '--short', 'HEAD') || null;
    }

    // Strictly match desktop-v* tags only; ignore upstream v0.x server tags.
    const rawTags = git(
      'for-each-ref',
      'refs/tags/desktop-v*',
      '--sort=-creatordate',
      '--format=%(refname:short)%1f%(creatordate:short)%1f%(objecttype)%1f%(contents)%1e',
    );
    const parsedTags = rawTags
      .split('\x1e')
      .map((s) => s.replace(/^\n/, ''))
      .filter(Boolean)
      .map((s) => {
        const [tag, date, type, contents] = s.split('\x1f');
        return {
          tag,
          date,
          notes: type === 'tag' ? parseNotes(tag, contents ?? '') : null,
        };
      });

    releases = parsedTags.map((r, i) => ({
      ...r,
      commits: readCommits(
        parsedTags[i + 1] ? `${parsedTags[i + 1].tag}..${r.tag}` : `${r.tag}`,
      ),
    }));

    if (parsedTags.length > 0) {
      latestDesktopTag = parsedTags[0].tag;
      unreleased = readCommits(`${latestDesktopTag}..HEAD`);
    } else {
      // Before the first desktop-v* tag is created, show desktop branch commits since main (if available)
      unreleased = readCommits('main..HEAD', 20);
    }
  } catch {
    // Source archive without .git metadata
  }

  const version = commit ? `v${pkgVersion} (${commit})` : `v${pkgVersion}`;

  return {
    version,
    tag: latestDesktopTag ?? `v${pkgVersion}`,
    commit,
    releases,
    unreleased,
  };
}
