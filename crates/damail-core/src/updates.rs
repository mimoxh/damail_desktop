//! Community client update checker strictly isolated to `mimoxh/damail_desktop` GitHub Releases.

use std::time::Duration;

use serde::{Deserialize, Serialize};

pub const DESKTOP_REPO: &str = "mimoxh/damail_desktop";
pub const DESKTOP_ISSUES_URL: &str = "https://github.com/mimoxh/damail_desktop/issues";
pub const DESKTOP_RELEASES_URL: &str = "https://github.com/mimoxh/damail_desktop/releases";
pub const UPSTREAM_REPO_URL: &str = "https://github.com/gopkg-dev/damail";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateInfo {
    pub current_version: String,
    pub repo: String,
    pub latest_version: Option<String>,
    pub has_update: bool,
    pub release_url: Option<String>,
    pub release_notes: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GithubReleaseAsset {
    pub name: String,
    #[serde(default)]
    pub browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GithubRelease {
    pub tag_name: String,
    pub html_url: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub assets: Vec<GithubReleaseAsset>,
}

/// Strip optional `desktop-` / `mobile-` and `v`/`V` prefixes and parse `(major, minor, patch)`.
pub fn parse_desktop_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let without_prefix = if trimmed.len() >= 8 && trimmed[..8].eq_ignore_ascii_case("desktop-") {
        &trimmed[8..]
    } else if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("mobile-") {
        &trimmed[7..]
    } else {
        trimmed
    };
    let core = without_prefix
        .trim_start_matches(['v', 'V'])
        .split(['-', '+', ' '])
        .next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().unwrap_or("0").parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

/// True when the tag uses the dedicated desktop release prefix (`desktop-v*`).
pub fn is_desktop_tag(tag: &str) -> bool {
    let t = tag.trim();
    t.len() > 9 && t[..9].eq_ignore_ascii_case("desktop-v")
}

/// True when the tag uses a mobile release prefix (`mobile-v*`).
pub fn is_mobile_tag(tag: &str) -> bool {
    let t = tag.trim();
    t.len() > 8 && t[..8].eq_ignore_ascii_case("mobile-v")
}

/// True when the release includes a Windows installer asset (`.exe` / `.msi`).
pub fn has_windows_installer_asset(assets: &[GithubReleaseAsset]) -> bool {
    assets.iter().any(|a| {
        let lower = a.name.trim().to_ascii_lowercase();
        lower.ends_with("-setup.exe") || lower.ends_with(".exe") || lower.ends_with(".msi")
    })
}

/// True when the release includes a macOS installer asset (`.dmg` / `.app.tar.gz`).
pub fn has_macos_installer_asset(assets: &[GithubReleaseAsset]) -> bool {
    assets.iter().any(|a| {
        let lower = a.name.trim().to_ascii_lowercase();
        lower.ends_with(".dmg") || lower.ends_with(".app.tar.gz")
    })
}

/// True when the release includes an Android or iOS mobile package asset (`.apk` / `.aab` / `.ipa`).
pub fn has_mobile_installer_asset(assets: &[GithubReleaseAsset]) -> bool {
    assets.iter().any(|a| {
        let lower = a.name.trim().to_ascii_lowercase();
        lower.ends_with(".apk") || lower.ends_with(".aab") || lower.ends_with(".ipa")
    })
}

/// True when the release attaches a desktop installer asset for Windows or macOS.
pub fn has_desktop_installer_asset(assets: &[GithubReleaseAsset]) -> bool {
    has_windows_installer_asset(assets) || has_macos_installer_asset(assets)
}

/// Select the highest-version published desktop release from GitHub Releases list.
pub fn select_latest_desktop_release<'a>(releases: &'a [GithubRelease]) -> Option<&'a GithubRelease> {
    releases
        .iter()
        .filter(|r| {
            !r.draft
                && !r.prerelease
                && (is_desktop_tag(&r.tag_name) || has_desktop_installer_asset(&r.assets))
                && parse_desktop_semver(&r.tag_name).is_some()
        })
        .max_by_key(|r| parse_desktop_semver(&r.tag_name).unwrap_or((0, 0, 0)))
}

/// Select the highest-version published mobile or cross-platform release
/// (tag starting with `mobile-v` or containing `.apk` / `.aab` / `.ipa` assets)
/// from `mimoxh/damail_desktop`.
pub fn select_latest_mobile_release<'a>(releases: &'a [GithubRelease]) -> Option<&'a GithubRelease> {
    releases
        .iter()
        .filter(|r| {
            !r.draft
                && !r.prerelease
                && (is_mobile_tag(&r.tag_name) || has_mobile_installer_asset(&r.assets))
                && parse_desktop_semver(&r.tag_name).is_some()
        })
        .max_by_key(|r| parse_desktop_semver(&r.tag_name).unwrap_or((0, 0, 0)))
}

/// Compare two SemVer strings (`desktop-v0.7.0` / `mobile-v0.7.0` / `v0.7.0` vs `0.6.0`).
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_desktop_semver(current), parse_desktop_semver(latest)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

async fn check_update_with_selector(
    current_version: &str,
    user_agent: String,
    selector: fn(&[GithubRelease]) -> Option<&GithubRelease>,
) -> DesktopUpdateInfo {
    let api_url = format!("https://api.github.com/repos/{DESKTOP_REPO}/releases?per_page=20");
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent(user_agent)
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return DesktopUpdateInfo {
                current_version: current_version.to_string(),
                repo: DESKTOP_REPO.to_string(),
                latest_version: None,
                has_update: false,
                release_url: Some(DESKTOP_RELEASES_URL.to_string()),
                release_notes: None,
                published_at: None,
                error: Some(format!(
                    "[dm:update_client_failed|{e}] Failed to initialize update check client"
                )),
            };
        }
    };

    match client
        .get(&api_url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<Vec<GithubRelease>>().await {
            Ok(releases) => {
                if let Some(rel) = selector(&releases) {
                    let latest = rel.tag_name.trim().to_string();
                    let has_update = is_newer_version(current_version, &latest);
                    DesktopUpdateInfo {
                        current_version: current_version.to_string(),
                        repo: DESKTOP_REPO.to_string(),
                        latest_version: Some(latest),
                        has_update,
                        release_url: Some(rel.html_url.clone()),
                        release_notes: rel.body.clone(),
                        published_at: rel.published_at.clone(),
                        error: None,
                    }
                } else {
                    DesktopUpdateInfo {
                        current_version: current_version.to_string(),
                        repo: DESKTOP_REPO.to_string(),
                        latest_version: None,
                        has_update: false,
                        release_url: Some(DESKTOP_RELEASES_URL.to_string()),
                        release_notes: None,
                        published_at: None,
                        error: None,
                    }
                }
            }
            Err(e) => DesktopUpdateInfo {
                current_version: current_version.to_string(),
                repo: DESKTOP_REPO.to_string(),
                latest_version: None,
                has_update: false,
                release_url: Some(DESKTOP_RELEASES_URL.to_string()),
                release_notes: None,
                published_at: None,
                error: Some(format!(
                    "[dm:update_parse_failed|{e}] Failed to parse release metadata"
                )),
            },
        },
        Ok(resp) if resp.status().as_u16() == 404 => DesktopUpdateInfo {
            current_version: current_version.to_string(),
            repo: DESKTOP_REPO.to_string(),
            latest_version: None,
            has_update: false,
            release_url: Some(DESKTOP_RELEASES_URL.to_string()),
            release_notes: None,
            published_at: None,
            error: None,
        },
        Ok(resp) => DesktopUpdateInfo {
            current_version: current_version.to_string(),
            repo: DESKTOP_REPO.to_string(),
            latest_version: None,
            has_update: false,
            release_url: Some(DESKTOP_RELEASES_URL.to_string()),
            release_notes: None,
            published_at: None,
            error: Some(format!(
                "[dm:update_http_failed|{}] Update check failed (HTTP {})",
                resp.status().as_u16(),
                resp.status().as_u16()
            )),
        },
        Err(e) => DesktopUpdateInfo {
            current_version: current_version.to_string(),
            repo: DESKTOP_REPO.to_string(),
            latest_version: None,
            has_update: false,
            release_url: Some(DESKTOP_RELEASES_URL.to_string()),
            release_notes: None,
            published_at: None,
            error: Some(format!(
                "[dm:update_network_failed|{e}] Unable to reach GitHub Releases"
            )),
        },
    }
}

pub async fn check_for_desktop_update(current_version: &str) -> DesktopUpdateInfo {
    check_update_with_selector(
        current_version,
        format!("DaMailDesktop/{current_version}"),
        select_latest_desktop_release,
    )
    .await
}

pub async fn check_for_mobile_update(current_version: &str) -> DesktopUpdateInfo {
    check_update_with_selector(
        current_version,
        format!("DaMailMobile/{current_version}"),
        select_latest_mobile_release,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_and_release_selection_work_for_desktop_and_mobile() {
        assert!(is_newer_version("0.6.0", "desktop-v0.7.0"));
        assert!(is_newer_version("0.6.0", "mobile-v0.7.0"));
        assert!(!is_newer_version("0.6.0", "mobile-v0.6.0"));

        let mk = |tag: &str, assets: &[&str]| GithubRelease {
            tag_name: tag.into(),
            html_url: format!("https://github.com/{DESKTOP_REPO}/releases/tag/{tag}"),
            body: None,
            draft: false,
            prerelease: false,
            published_at: None,
            assets: assets
                .iter()
                .map(|n| GithubReleaseAsset {
                    name: (*n).into(),
                    browser_download_url: String::new(),
                })
                .collect(),
        };

        let desktop_only = vec![
            mk("v0.5.0", &["damail-source.tar.gz"]),
            mk("desktop-v0.1.0", &["DaMail-Desktop-0.1.0-setup.exe"]),
        ];
        assert!(select_latest_mobile_release(&desktop_only).is_none());
        let desk = select_latest_desktop_release(&desktop_only).expect("desktop release");
        assert_eq!(desk.tag_name, "desktop-v0.1.0");

        let releases = vec![
            mk("v0.5.0", &["damail-source.tar.gz"]),
            mk("desktop-v0.1.0", &["DaMail-Desktop-0.1.0-setup.exe"]),
            mk("mobile-v0.2.0", &["damail-mobile-arm64.apk"]),
        ];
        let mob = select_latest_mobile_release(&releases).expect("mobile release");
        assert_eq!(mob.tag_name, "mobile-v0.2.0");
        assert!(has_mobile_installer_asset(&mob.assets));

        // Unified cross-platform release with mobile asset is also picked up for mobile
        let unified = vec![mk("desktop-v0.6.0", &["DaMail.dmg", "damail-mobile.apk"])];
        let mob_unified = select_latest_mobile_release(&unified).expect("unified mobile release");
        assert_eq!(mob_unified.tag_name, "desktop-v0.6.0");
    }
}
