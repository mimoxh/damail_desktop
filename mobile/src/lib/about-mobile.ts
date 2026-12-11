/**
 * Mobile-scoped replacement for `@web/lib/about`.
 * Strictly points all repository, issue tracker, release, and version metadata to
 * `mimoxh/damail_desktop` so no user link routes back to upstream `gopkg-dev/damail`.
 */

import type { ReleaseNotes } from '@web/lib/release';
import { parseNotes } from '../../../web/scripts/release-notes.mjs';

export const MOBILE_REPO = 'mimoxh/damail_desktop';
export const REPO_URL = 'https://github.com/mimoxh/damail_desktop';
export const ISSUES_URL = 'https://github.com/mimoxh/damail_desktop/issues';
export const RELEASES_URL = 'https://github.com/mimoxh/damail_desktop/releases';
export const SITE_URL = REPO_URL;

export const docsUrl = (_path: string, _locale: string) => RELEASES_URL;

export const AUTHOR = {
  name: 'DaMail Community (mimoxh)',
  github: 'mimoxh',
  website: REPO_URL,
};

export const APP_VERSION =
  typeof __APP_RELEASE__ !== 'undefined' ? __APP_RELEASE__.version : 'v0.6.0';
export const APP_COMMIT =
  typeof __APP_RELEASE__ !== 'undefined' ? __APP_RELEASE__.commit : null;

export function githubRepo(url: string): string | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

export interface MobileGithubReleaseAsset {
  name: string;
  browser_download_url?: string;
}

export interface MobileGithubRelease {
  tag_name: string;
  name?: string | null;
  html_url: string;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  assets?: MobileGithubReleaseAsset[];
}

export function isMobileReleaseTag(tag: string): boolean {
  return /^mobile-v\d+\.\d+/i.test(tag.trim());
}

export function isCommunityClientTag(tag: string): boolean {
  return isMobileReleaseTag(tag);
}

export function hasMobilePackageAsset(assets?: MobileGithubReleaseAsset[]): boolean {
  if (!Array.isArray(assets)) return false;
  return assets.some((a) => {
    const n = String(a?.name ?? '').trim().toLowerCase();
    return n.endsWith('.apk') || n.endsWith('.aab') || n.endsWith('.ipa');
  });
}

export function filterMobileReleases(releases: MobileGithubRelease[]): MobileGithubRelease[] {
  return releases.filter(
    (r) =>
      !r.draft &&
      !r.prerelease &&
      (isMobileReleaseTag(r.tag_name) || hasMobilePackageAsset(r.assets)),
  );
}

const CJK_RE = /[\u3400-\u9fff]/;

function releaseNotesContainCjk(notes: ReleaseNotes): boolean {
  return (
    notes.intro.some((p) => CJK_RE.test(p)) ||
    notes.sections.some(
      (s) => (s.title ? CJK_RE.test(s.title) : false) || s.items.some((item) => CJK_RE.test(item)),
    )
  );
}

/**
 * Parse bilingual GitHub Release Markdown notes via upstream `parseNotes` and
 * select the section matching the active locale (`zh` vs `en`).
 * If English UI is active and the release only provides Chinese prose, returns `null`
 * so the UI displays a clean English fallback instead of leaking Chinese text.
 */
export function extractLocalizedReleaseNotes(
  tag: string,
  body: string | null | undefined,
  zh: boolean,
): ReleaseNotes | null {
  if (!body || !body.trim()) return null;
  const parsed = parseNotes(tag, body);
  if (!parsed) return null;
  const selected = zh ? parsed.zh : parsed.en;
  if (!selected) return null;
  if (!zh && releaseNotesContainCjk(selected)) {
    return null;
  }
  return selected;
}
