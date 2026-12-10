//! Configuration model for DaMail Desktop (Mode C: Remote + Phase 2 Standalone slot).

use std::ffi::OsStr;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionMode {
    /// Phase 1 (active): connect to a self-hosted remote / LAN / Docker DaMail server.
    Remote,
    /// Phase 2 (reserved slot): embedded local Node + portable PostgreSQL 17 sidecar.
    Standalone,
}

impl Default for ConnectionMode {
    fn default() -> Self {
        Self::Remote
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloseBehavior {
    MinimizeToTray,
    Exit,
}

impl Default for CloseBehavior {
    fn default() -> Self {
        Self::MinimizeToTray
    }
}

pub use damail_core::notifications::{
    is_zh_locale, MailFilterMode, NotificationSettings, ServerProfile,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_hotkey")]
    pub toggle_window: String,
}

impl Default for ShortcutSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            toggle_window: default_hotkey(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StandaloneReservation {
    /// Phase 2 reserved port for local embedded server.
    #[serde(default = "default_standalone_port")]
    pub port: u16,
    #[serde(default)]
    pub data_dir: Option<String>,
}

impl Default for StandaloneReservation {
    fn default() -> Self {
        Self {
            port: default_standalone_port(),
            data_dir: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub mode: ConnectionMode,
    #[serde(default)]
    pub profiles: Vec<ServerProfile>,
    #[serde(default)]
    pub active_profile_id: Option<String>,
    #[serde(default)]
    pub close_behavior: CloseBehavior,
    #[serde(default)]
    pub autostart: bool,
    #[serde(default = "default_true")]
    pub start_minimized: bool,
    #[serde(default)]
    pub notifications: NotificationSettings,
    #[serde(default)]
    pub shortcuts: ShortcutSettings,
    #[serde(default)]
    pub window_bounds: Option<WindowBounds>,
    #[serde(default)]
    pub standalone: StandaloneReservation,
    /// Preferred loopback gateway port persisted across launches so WebView2 keeps a stable origin
    /// and preserves upstream localStorage preferences (theme, accent, sidebar, search history).
    #[serde(default)]
    pub gateway_port: Option<u16>,
    /// Last active UI locale (`"zh-CN"` / `"en"`) persisted so native tray menus & tooltips
    /// initialize in the user's chosen language on cold boot.
    #[serde(default)]
    pub locale: Option<String>,
}

fn default_true() -> bool {
    true
}

fn default_schema_version() -> u32 {
    1
}

fn default_hotkey() -> String {
    #[cfg(target_os = "macos")]
    {
        "CommandOrControl+Shift+M".to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        "Alt+Shift+M".to_string()
    }
}

fn default_standalone_port() -> u16 {
    8787
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            mode: ConnectionMode::Remote,
            profiles: Vec::new(),
            active_profile_id: None,
            close_behavior: CloseBehavior::MinimizeToTray,
            autostart: false,
            start_minimized: true,
            notifications: NotificationSettings::default(),
            shortcuts: ShortcutSettings::default(),
            window_bounds: None,
            standalone: StandaloneReservation::default(),
            gateway_port: None,
            locale: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigLoadResult {
    pub config: DesktopConfig,
    /// Path to the preserved `config.corrupt-<timestamp>.json` backup when loading failed.
    pub recovered_from_corrupt: Option<PathBuf>,
}

fn backup_corrupt_config_file(path: &Path) -> Option<PathBuf> {
    let parent = path.parent()?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut candidate = parent.join(format!("config.corrupt-{ts}.json"));
    let mut seq = 1u32;
    while candidate.exists() {
        candidate = parent.join(format!("config.corrupt-{ts}-{seq}.json"));
        seq += 1;
    }
    if fs::rename(path, &candidate).is_ok() {
        return Some(candidate);
    }
    if fs::copy(path, &candidate).is_ok() {
        let _ = fs::remove_file(path);
        return Some(candidate);
    }
    None
}

impl DesktopConfig {
    /// Load configuration without modifying disk (used by headless `--shutdown-engine`).
    pub fn load_readonly(path: &Path) -> Self {
        let Ok(raw) = fs::read_to_string(path) else {
            return Self::default();
        };
        serde_json::from_str::<Self>(&raw).unwrap_or_default()
    }

    /// Load configuration, backing up unreadable/corrupt JSON files to `config.corrupt-<ts>.json`
    /// instead of silently discarding user data.
    pub fn load_with_recovery(path: &Path) -> ConfigLoadResult {
        if !path.exists() {
            return ConfigLoadResult {
                config: Self::default(),
                recovered_from_corrupt: None,
            };
        }
        match fs::read_to_string(path).and_then(|raw| {
            serde_json::from_str::<Self>(&raw)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
        }) {
            Ok(mut cfg) => {
                if cfg.schema_version == 0 {
                    cfg.schema_version = default_schema_version();
                }
                ConfigLoadResult {
                    config: cfg,
                    recovered_from_corrupt: None,
                }
            }
            Err(_) => {
                let backup = backup_corrupt_config_file(path);
                ConfigLoadResult {
                    config: Self::default(),
                    recovered_from_corrupt: backup,
                }
            }
        }
    }

    pub fn load(path: &Path) -> Self {
        Self::load_with_recovery(path).config
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        let json = serde_json::to_string_pretty(self)
            .map_err(|e| format!("[dm:config_save_failed|{e}] Failed to serialize config"))?;
        let tmp = path.with_extension("json.tmp");
        crate::win::write_file_atomic(path, &tmp, json.as_bytes())
            .map_err(|e| format!("[dm:config_save_failed|{e}] Failed to save configuration"))
    }

    pub fn active_profile(&self) -> Option<&ServerProfile> {
        let id = self.active_profile_id.as_deref()?;
        self.profiles.iter().find(|p| p.id == id)
    }

    pub fn active_profile_mut(&mut self) -> Option<&mut ServerProfile> {
        let id = self.active_profile_id.clone()?;
        self.profiles.iter_mut().find(|p| p.id == id)
    }

    pub fn upsert_profile(&mut self, profile: ServerProfile) {
        if let Some(existing) = self.profiles.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile;
        } else {
            self.profiles.push(profile);
        }
    }

    pub fn remove_profile(&mut self, id: &str) -> bool {
        let before = self.profiles.len();
        self.profiles.retain(|p| p.id != id);
        if self.active_profile_id.as_deref() == Some(id) {
            self.active_profile_id = self.profiles.first().map(|p| p.id.clone());
        }
        self.profiles.len() != before
    }
}

/// Validate a user/env-supplied data directory override (`DAMAIL_DESKTOP_DATA_DIR` or custom standalone dir).
///
/// Security rules (`s-3`):
/// - Strictly rejects remote UNC network shares (`\\server\share`, `\\?\UNC\...`, `//server/...`),
///   device namespaces (`\\.\...`), relative paths, control characters, and `..` parent traversals.
/// - Preserves local absolute paths (e.g. `C:\Temp\damail-isolated`) so automated acceptance tests
///   and local portable isolation work without polluting `%APPDATA%`.
pub fn validate_local_data_dir(raw: &OsStr) -> Result<PathBuf, String> {
    let raw_str = raw
        .to_str()
        .map(str::trim)
        .ok_or_else(|| "Data directory path must be valid UTF-8".to_string())?;
    if raw_str.is_empty() {
        return Err("Data directory path cannot be empty".into());
    }
    if raw_str.chars().any(|c| c.is_control()) {
        return Err("Data directory path cannot contain control characters".into());
    }

    // Reject UNC network shares (`\\server\share`, `\\?\UNC\...`, `//server/...`) and device paths (`\\.\...`)
    let lower = raw_str.to_ascii_lowercase();
    if lower.starts_with(r"\\?\unc\")
        || raw_str.starts_with(r"\\.\")
        || raw_str.starts_with("//")
        || (raw_str.starts_with(r"\\") && !raw_str.starts_with(r"\\?\"))
    {
        return Err("Remote UNC or device paths are not permitted for local data directory".into());
    }

    let normalized_str = raw_str.strip_prefix(r"\\?\").unwrap_or(raw_str);
    if normalized_str.starts_with(r"\\") || normalized_str.starts_with("//") {
        return Err("Remote UNC paths are not permitted for local data directory".into());
    }

    let path = PathBuf::from(normalized_str);
    if !path.is_absolute() {
        return Err("Data directory must be a local absolute path".into());
    }

    #[cfg(target_os = "windows")]
    {
        use std::path::Prefix;
        let has_local_disk_prefix = matches!(
            path.components().next(),
            Some(Component::Prefix(p))
                if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        );
        if !has_local_disk_prefix {
            return Err("Data directory must point to a local drive path".into());
        }
    }

    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Data directory path cannot contain parent traversal (`..`)".into());
    }

    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn config_roundtrip_and_profile_management() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("desktop-config.json");

        let mut cfg = DesktopConfig::default();
        assert_eq!(cfg.mode, ConnectionMode::Remote);
        assert_eq!(cfg.close_behavior, CloseBehavior::MinimizeToTray);
        #[cfg(target_os = "macos")]
        assert_eq!(cfg.shortcuts.toggle_window, "CommandOrControl+Shift+M");
        #[cfg(not(target_os = "macos"))]
        assert_eq!(cfg.shortcuts.toggle_window, "Alt+Shift+M");
        assert!(!cfg.notifications.auto_copy_otp);

        cfg.upsert_profile(ServerProfile {
            id: "nas-home".into(),
            name: "家里 NAS".into(),
            url: "https://mail.home.lan".into(),
            note: "Synology Docker".into(),
            last_connected_at: Some("2026-12-08T08:00:00Z".into()),
            last_status: Some("ok".into()),
        });
        cfg.active_profile_id = Some("nas-home".into());
        cfg.close_behavior = CloseBehavior::Exit;
        cfg.notifications.auto_copy_otp = true;
        cfg.window_bounds = Some(WindowBounds {
            x: 120,
            y: 80,
            width: 1280,
            height: 820,
            maximized: false,
        });
        cfg.gateway_port = Some(43871);

        cfg.save(&path).unwrap();
        let loaded = DesktopConfig::load(&path);
        assert_eq!(loaded, cfg);
        assert_eq!(loaded.gateway_port, Some(43871));
        assert_eq!(loaded.active_profile().unwrap().url, "https://mail.home.lan");

        let mut loaded = loaded;
        assert!(loaded.remove_profile("nas-home"));
        assert!(loaded.active_profile().is_none());
        assert!(!loaded.remove_profile("non-existent"));
    }

    #[test]
    fn corrupt_config_backs_up_original_and_reports_recovery() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("desktop-config.json");
        let broken_raw = "{not valid json -- user profile data";
        fs::write(&path, broken_raw).unwrap();

        let res = DesktopConfig::load_with_recovery(&path);
        assert_eq!(res.config, DesktopConfig::default());
        let backup = res
            .recovered_from_corrupt
            .expect("corrupt config must produce a backup file");
        assert!(backup.exists(), "backup file must exist on disk");
        let fname = backup.file_name().unwrap().to_string_lossy();
        assert!(
            fname.starts_with("config.corrupt-") && fname.ends_with(".json"),
            "unexpected backup filename: {fname}"
        );
        assert_eq!(fs::read_to_string(&backup).unwrap(), broken_raw);
        assert!(!path.exists(), "corrupt original should have been moved to backup");
    }

    #[test]
    fn legacy_notification_config_deserializes_with_safe_defaults() {
        let legacy_json = r#"{
            "schemaVersion": 1,
            "mode": "remote",
            "notifications": {
                "enabled": true,
                "doNotDisturb": false,
                "newMail": false,
                "pendingApproval": true,
                "otpAlert": true,
                "autoCopyOtp": true
            }
        }"#;
        let cfg: DesktopConfig = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(cfg.notifications.mail_filter_mode, MailFilterMode::Off);
        assert!(!cfg.notifications.new_mail);
        assert!(cfg.notifications.sound_enabled);
        assert!(cfg.notifications.taskbar_badge);
        assert!(!cfg.notifications.quiet_hours_enabled);
        assert_eq!(cfg.notifications.quiet_hours_start, "23:00");
        assert_eq!(cfg.notifications.quiet_hours_end, "08:00");
        assert!(cfg.notifications.muted_account_ids.is_empty());
        assert!(cfg.notifications.draft_failed);
        assert!(cfg.notifications.followup_due);
        assert!(cfg.notifications.account_error);
        assert!(cfg.notifications.auto_copy_otp);

        let legacy_all = r#"{"notifications": {"newMail": true}}"#;
        let cfg2: DesktopConfig = serde_json::from_str(legacy_all).unwrap();
        assert_eq!(cfg2.notifications.mail_filter_mode, MailFilterMode::All);
        assert!(cfg2.notifications.new_mail);
    }

    #[test]
    fn validate_local_data_dir_allows_local_paths_and_rejects_unc_and_traversal() {
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                validate_local_data_dir(OsStr::new(r"C:\Temp\damail-isolated")).unwrap(),
                PathBuf::from(r"C:\Temp\damail-isolated")
            );
            assert_eq!(
                validate_local_data_dir(OsStr::new(r"\\?\D:\sandbox\damail")).unwrap(),
                PathBuf::from(r"D:\sandbox\damail")
            );
        }

        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(
                validate_local_data_dir(OsStr::new("/tmp/damail-isolated")).unwrap(),
                PathBuf::from("/tmp/damail-isolated")
            );
            assert!(validate_local_data_dir(OsStr::new("/tmp/../etc")).is_err());
        }

        for bad in [
            "",
            "   ",
            r"\\fileserver\share\damail",
            r"\\?\UNC\fileserver\share\damail",
            "//fileserver/share/damail",
            r"\\.\PhysicalDrive0",
            r"relative\damail",
            r"C:\Temp\..\Windows\System32",
            "C:\\Temp\\bad\0path",
        ] {
            assert!(
                validate_local_data_dir(OsStr::new(bad)).is_err(),
                "expected rejection for invalid data dir: {bad}"
            );
        }
    }
}
