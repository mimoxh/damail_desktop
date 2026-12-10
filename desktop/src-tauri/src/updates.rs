//! Desktop client update checker strictly isolated to `mimoxh/damail_desktop` GitHub Releases.
//! Re-exported from shared `damail-core` crate.

pub use damail_core::updates::*;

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

        let only_upstream = vec![mk("v0.5.0", false, false, &["damail-source.tar.gz"])];
        assert!(select_latest_desktop_release(&only_upstream).is_none());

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

        let installer_only = vec![mk(
            "v0.2.1",
            false,
            false,
            &["DaMail Desktop_0.2.1_x64-setup.exe"],
        )];
        let winner2 = select_latest_desktop_release(&installer_only).expect("expected v0.2.1");
        assert_eq!(winner2.tag_name, "v0.2.1");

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
