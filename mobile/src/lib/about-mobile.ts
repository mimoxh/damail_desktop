/**
 * Mobile-scoped replacement for `@web/lib/about`.
 * Strictly points all repository, issue tracker, release, and version metadata to
 * `mimoxh/damail_desktop` so no user link routes back to upstream `gopkg-dev/damail`.
 */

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
  typeof __APP_RELEASE__ !== 'undefined' ? __APP_RELEASE__.version : 'v0.1.0';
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

export function isCommunityClientTag(tag: string): boolean {
  return /^(?:mobile|desktop)-v\d+\.\d+/i.test(tag.trim());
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
      (isCommunityClientTag(r.tag_name) || hasMobilePackageAsset(r.assets)),
  );
}
