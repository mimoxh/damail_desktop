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
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    html_url: String,
    body: Option<String>,
}

/// Compare two SemVer strings (`v0.2.0` vs `0.1.0`). Returns `true` if `latest` > `current`.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let parse = |s: &str| -> Option<(u64, u64, u64)> {
        let core = s
            .trim()
            .trim_start_matches(['v', 'V'])
            .split(['-', '+'])
            .next()?;
        let mut parts = core.split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next().unwrap_or("0").parse().ok()?;
        let patch = parts.next().unwrap_or("0").parse().ok()?;
        Some((major, minor, patch))
    };
    match (parse(current), parse(latest)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

pub async fn check_for_desktop_update(current_version: &str) -> DesktopUpdateInfo {
    let api_url = format!("https://api.github.com/repos/{DESKTOP_REPO}/releases/latest");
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
                error: Some(format!("初始化更新检查客户端失败: {e}")),
            };
        }
    };

    match client
        .get(&api_url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<GithubRelease>().await {
            Ok(rel) => {
                let latest = rel.tag_name.trim().to_string();
                let has_update = is_newer_version(current_version, &latest);
                DesktopUpdateInfo {
                    current_version: current_version.to_string(),
                    repo: DESKTOP_REPO.to_string(),
                    latest_version: Some(latest),
                    has_update,
                    release_url: Some(rel.html_url),
                    release_notes: rel.body,
                    error: None,
                }
            }
            Err(e) => DesktopUpdateInfo {
                current_version: current_version.to_string(),
                repo: DESKTOP_REPO.to_string(),
                latest_version: None,
                has_update: false,
                release_url: Some(DESKTOP_RELEASES_URL.to_string()),
                release_notes: None,
                error: Some(format!("解析版本信息失败: {e}")),
            },
        },
        Ok(resp) if resp.status().as_u16() == 404 => DesktopUpdateInfo {
            current_version: current_version.to_string(),
            repo: DESKTOP_REPO.to_string(),
            latest_version: Some(format!("v{current_version}")),
            has_update: false,
            release_url: Some(DESKTOP_RELEASES_URL.to_string()),
            release_notes: None,
            error: Some("暂未发布更新的桌面端正式 Release（当前已是最新构建）".into()),
        },
        Ok(resp) => DesktopUpdateInfo {
            current_version: current_version.to_string(),
            repo: DESKTOP_REPO.to_string(),
            latest_version: None,
            has_update: false,
            release_url: Some(DESKTOP_RELEASES_URL.to_string()),
            release_notes: None,
            error: Some(format!("检查更新失败（GitHub API HTTP {}）", resp.status().as_u16())),
        },
        Err(e) => DesktopUpdateInfo {
            current_version: current_version.to_string(),
            repo: DESKTOP_REPO.to_string(),
            latest_version: None,
            has_update: false,
            release_url: Some(DESKTOP_RELEASES_URL.to_string()),
            release_notes: None,
            error: Some(format!("无法访问 GitHub Releases: {e}")),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prefixes_and_prereleases() {
        assert!(is_newer_version("0.1.0", "v0.2.0"));
        assert!(is_newer_version("0.1.0", "0.1.1"));
        assert!(is_newer_version("0.9.9", "1.0.0"));
        assert!(!is_newer_version("0.1.0", "v0.1.0"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
        assert!(!is_newer_version("0.1.0", "invalid"));
    }
}
