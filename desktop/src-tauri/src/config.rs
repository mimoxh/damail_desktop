//! Configuration model for DaMail Desktop (Mode C: Remote + Phase 2 Standalone slot).

use std::fs;
use std::path::Path;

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub last_connected_at: Option<String>,
    #[serde(default)]
    pub last_status: Option<String>,
}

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
pub struct NotificationSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub do_not_disturb: bool,
    #[serde(default = "default_true")]
    pub new_mail: bool,
    #[serde(default = "default_true")]
    pub pending_approval: bool,
    #[serde(default = "default_true")]
    pub otp_alert: bool,
    /// Optional auto-copy detected OTP verification code to clipboard.
    #[serde(default)]
    pub auto_copy_otp: bool,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            do_not_disturb: false,
            new_mail: true,
            pending_approval: true,
            otp_alert: true,
            auto_copy_otp: false,
        }
    }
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
}

fn default_true() -> bool {
    true
}

fn default_schema_version() -> u32 {
    1
}

fn default_hotkey() -> String {
    "Alt+Shift+M".to_string()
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
        }
    }
}

impl DesktopConfig {
    pub fn load(path: &Path) -> Self {
        let Ok(raw) = fs::read_to_string(path) else {
            return Self::default();
        };
        serde_json::from_str::<Self>(&raw).unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("无法创建配置目录 {}: {e}", parent.display()))?;
        }
        let json = serde_json::to_string_pretty(self)
            .map_err(|e| format!("配置序列化失败: {e}"))?;
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, json)
            .map_err(|e| format!("写入临时配置文件失败: {e}"))?;
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        fs::rename(&tmp, path)
            .map_err(|e| format!("保存配置文件失败: {e}"))?;
        Ok(())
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

        cfg.save(&path).unwrap();
        let loaded = DesktopConfig::load(&path);
        assert_eq!(loaded, cfg);
        assert_eq!(loaded.active_profile().unwrap().url, "https://mail.home.lan");

        let mut loaded = loaded;
        assert!(loaded.remove_profile("nas-home"));
        assert!(loaded.active_profile().is_none());
        assert!(!loaded.remove_profile("non-existent"));
    }

    #[test]
    fn corrupt_config_falls_back_to_default() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("broken.json");
        fs::write(&path, "{not valid json").unwrap();
        let loaded = DesktopConfig::load(&path);
        assert_eq!(loaded, DesktopConfig::default());
    }
}
