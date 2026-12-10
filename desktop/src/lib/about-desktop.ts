/**
 * Desktop-scoped replacement for `@web/lib/about`.
 * Strictly points all repository, issue tracker, release, and version metadata to
 * `mimoxh/damail_desktop` so no desktop user link routes back to upstream `gopkg-dev/damail`.
 */

export const DESKTOP_REPO = 'mimoxh/damail_desktop';
export const REPO_URL = 'https://github.com/mimoxh/damail_desktop';
export const ISSUES_URL = 'https://github.com/mimoxh/damail_desktop/issues';
export const RELEASES_URL = 'https://github.com/mimoxh/damail_desktop/releases';
export const SITE_URL = REPO_URL;

export const docsUrl = (_path: string, _locale: string) => RELEASES_URL;

export const AUTHOR = {
  name: 'DaMail Desktop Community (mimoxh)',
  github: 'mimoxh',
  website: REPO_URL,
};

export const APP_VERSION =
  typeof __APP_RELEASE__ !== 'undefined' ? __APP_RELEASE__.version : 'v0.1.0';
export const APP_COMMIT =
  typeof __APP_RELEASE__ !== 'undefined' ? __APP_RELEASE__.commit : null;

/** Extract `owner/repo` from a GitHub repository URL. */
export function githubRepo(url: string): string | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

export interface DesktopGithubReleaseAsset {
  name: string;
  browser_download_url?: string;
}

export interface DesktopGithubRelease {
  tag_name: string;
  name?: string | null;
  html_url: string;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  assets?: DesktopGithubReleaseAsset[];
}

export function isDesktopReleaseTag(tag: string): boolean {
  return /^desktop-v\d+\.\d+/i.test(tag.trim());
}

export function hasWindowsInstallerAsset(assets?: DesktopGithubReleaseAsset[]): boolean {
  if (!Array.isArray(assets)) return false;
  return assets.some((a) => {
    const n = String(a?.name ?? '').trim().toLowerCase();
    return n.endsWith('-setup.exe') || n.endsWith('.exe') || n.endsWith('.msi');
  });
}

export function hasMacosInstallerAsset(assets?: DesktopGithubReleaseAsset[]): boolean {
  if (!Array.isArray(assets)) return false;
  return assets.some((a) => {
    const n = String(a?.name ?? '').trim().toLowerCase();
    return n.endsWith('.dmg') || n.endsWith('.app.tar.gz');
  });
}

/**
 * Filter GitHub Releases strictly to published desktop releases (`desktop-v*` tags or releases
 * containing Windows `.exe`/`.msi` or macOS `.dmg`/`.app.tar.gz` installer assets), excluding
 * drafts, prereleases, and upstream Docker-only releases.
 */
export function filterDesktopReleases(releases: DesktopGithubRelease[]): DesktopGithubRelease[] {
  return releases.filter(
    (r) =>
      !r.draft &&
      !r.prerelease &&
      (isDesktopReleaseTag(r.tag_name) ||
        hasWindowsInstallerAsset(r.assets) ||
        hasMacosInstallerAsset(r.assets)),
  );
}
