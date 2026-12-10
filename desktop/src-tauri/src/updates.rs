//! Desktop client update checker strictly isolated to `mimoxh/damail_desktop` GitHub Releases.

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

/// Strip optional `desktop-` and `v`/`V` prefixes and parse `(major, minor, patch)`.
pub fn parse_desktop_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let without_desktop = if trimmed.len() >= 8 && trimmed[..8].eq_ignore_ascii_case("desktop-") {
        &trimmed[8..]
    } else {
        trimmed
    };
    let core = without_desktop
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

/// True when the release attaches a desktop installer asset for Windows or macOS.
pub fn has_desktop_installer_asset(assets: &[GithubReleaseAsset]) -> bool {
    has_windows_installer_asset(assets) || has_macos_installer_asset(assets)
}

/// Select the highest-version published desktop release from GitHub Releases list.
/// Ignores drafts, prereleases, and upstream/Docker-only releases that neither carry the
/// `desktop-v*` tag prefix nor attach a desktop installer asset.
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

/// Compare two SemVer strings (`desktop-v0.2.0` / `v0.2.0` vs `0.1.0`). Returns `true` if `latest` > `current`.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_desktop_semver(current), parse_desktop_semver(latest)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

pub async fn check_for_desktop_update(current_version: &str) -> DesktopUpdateInfo {
    let api_url = format!("https://api.github.com/repos/{DESKTOP_REPO}/releases?per_page=20");
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent(format!("DaMailDesktop/{current_version}"))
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
                if let Some(rel) = select_latest_desktop_release(&releases) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prefixes_and_prereleases() {
        assert!(is_newer_version("0.1.0", "desktop-v0.2.0"));
        assert!(is_newer_version("desktop-v0.1.0", "desktop-v0.1.1"));
        assert!(is_newer_version("0.1.0", "v0.2.0"));
        assert!(is_newer_version("0.1.0", "0.1.1"));
        assert!(is_newer_version("0.9.9", "1.0.0"));
        assert!(!is_newer_version("0.1.0", "desktop-v0.1.0"));
        assert!(!is_newer_version("0.1.0", "v0.1.0"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
        assert!(!is_newer_version("0.1.0", "invalid"));
    }

    #[test]
    fn select_latest_desktop_release_ignores_upstream_and_draft_releases() {
        let mk = |tag: &str, draft: bool, pre: bool, assets: &[&str]| GithubRelease {
            tag_name: tag.into(),
            html_url: format!("https://github.com/{DESKTOP_REPO}/releases/tag/{tag}"),
            body: Some(format!("Notes for {tag}")),
            draft,
            prerelease: pre,
            published_at: Some("2026-12-09T00:00:00Z".into()),
            assets: assets
                .iter()
                .map(|n| GithubReleaseAsset {
                    name: (*n).into(),
                    browser_download_url: String::new(),
                })
                .collect(),
        };

        // Upstream Docker-only v0.5.0 without desktop-v* prefix or Windows installer is ignored
        let only_upstream = vec![mk("v0.5.0", false, false, &["damail-source.tar.gz"])];
        assert!(select_latest_desktop_release(&only_upstream).is_none());

        // Picks highest stable desktop-v* release while ignoring drafts, prereleases, and upstream v0.5.0
        let mixed = vec![
            mk("v0.5.0", false, false, &[]),
            mk("desktop-v0.4.0", true, false, &["DaMail_0.4.0_x64-setup.exe"]),
            mk("desktop-v0.3.0-rc.1", false, true, &["DaMail_0.3.0_x64-setup.exe"]),
            mk("desktop-v0.1.0", false, false, &["DaMail_0.1.0_x64-setup.exe"]),
            mk("desktop-v0.2.0", false, false, &["DaMail_0.2.0_x64-setup.exe"]),
        ];
        let winner = select_latest_desktop_release(&mixed).expect("expected desktop-v0.2.0");
        assert_eq!(winner.tag_name, "desktop-v0.2.0");
        assert!(is_newer_version("0.1.0", &winner.tag_name));

        // Release with Windows installer asset is also recognized even without desktop-v prefix
        let installer_only = vec![mk(
            "v0.2.1",
            false,
            false,
            &["DaMail Desktop_0.2.1_x64-setup.exe"],
        )];
        let winner2 = select_latest_desktop_release(&installer_only).expect("expected v0.2.1");
        assert_eq!(winner2.tag_name, "v0.2.1");

        // Release with macOS .dmg or .app.tar.gz installer asset is also recognized
        let mac_dmg = vec![mk(
            "v0.2.2",
            false,
            false,
            &["DaMail Desktop_0.2.2_aarch64.dmg"],
        )];
        assert!(has_macos_installer_asset(&mac_dmg[0].assets));
        let winner3 = select_latest_desktop_release(&mac_dmg).expect("expected v0.2.2");
        assert_eq!(winner3.tag_name, "v0.2.2");

        let mac_tar = vec![mk(
            "v0.2.3",
            false,
            false,
            &["DaMail Desktop_0.2.3_aarch64.app.tar.gz"],
        )];
        assert!(has_macos_installer_asset(&mac_tar[0].assets));
        let winner4 = select_latest_desktop_release(&mac_tar).expect("expected v0.2.3");
        assert_eq!(winner4.tag_name, "v0.2.3");
    }
}
