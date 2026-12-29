//! Remote-only configuration for the HarmonyOS client (single HAP serving both the mobile and
//! desktop shells). The schema is a superset of the mobile & desktop Tauri configs so the
//! unmodified `mobile/src` and `desktop/src` frontends can consume the same persisted file.

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use damail_core::cookie_jar::write_secret_file_atomic;
use damail_core::notifications::{NotificationSettings, ServerProfile};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_shortcut")]
    pub toggle_window: String,
}

fn default_shortcut() -> String {
    "Alt+Shift+M".to_string()
}

impl Default for ShortcutSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            toggle_window: default_shortcut(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StandaloneReservation {
    #[serde(default = "default_standalone_port")]
    pub port: u16,
    #[serde(default)]
    pub data_dir: Option<String>,
}

fn default_standalone_port() -> u16 {
    8787
}

impl Default for StandaloneReservation {
    fn default() -> Self {
        Self {
            port: default_standalone_port(),
            data_dir: None,
        }
    }
}

fn default_schema_version() -> u32 {
    1
}

fn default_mode() -> String {
    "remote".to_string()
}

fn default_close_behavior() -> String {
    "exit".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarmonyConfig {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub profiles: Vec<ServerProfile>,
    #[serde(default)]
    pub active_profile_id: Option<String>,
    #[serde(default = "default_close_behavior")]
    pub close_behavior: String,
    #[serde(default)]
    pub autostart: bool,
    #[serde(default)]
    pub start_minimized: bool,
    #[serde(default)]
    pub notifications: NotificationSettings,
    #[serde(default)]
    pub shortcuts: ShortcutSettings,
    #[serde(default)]
    pub standalone: StandaloneReservation,
    #[serde(default)]
    pub gateway_port: Option<u16>,
    #[serde(default)]
    pub locale: Option<String>,
}

impl Default for HarmonyConfig {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            mode: default_mode(),
            profiles: Vec::new(),
            active_profile_id: None,
            close_behavior: default_close_behavior(),
            autostart: false,
            start_minimized: false,
            notifications: NotificationSettings::default(),
            shortcuts: ShortcutSettings::default(),
            standalone: StandaloneReservation::default(),
            gateway_port: None,
            locale: None,
        }
    }
}

impl HarmonyConfig {
    /// Load config, backing up corrupt JSON instead of silently discarding it.
    pub fn load_with_recovery(path: &Path) -> (Self, Option<String>) {
        let Ok(text) = fs::read_to_string(path) else {
            return (Self::default(), None);
        };
        match serde_json::from_str::<Self>(&text) {
            Ok(cfg) => (cfg, None),
            Err(_) => {
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let backup_name = format!("config.corrupt.{ts}.json");
                let backup_path = path.with_file_name(&backup_name);
                let _ = fs::rename(path, &backup_path);
                (Self::default(), Some(backup_name))
            }
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    format!("[dm:config_write_failed|{e}] Failed to create config directory")
                })?;
            }
        }
        let json = serde_json::to_vec_pretty(self).map_err(|e| {
            format!("[dm:config_serialize_failed|{e}] Failed to serialize config")
        })?;
        let tmp = path.with_extension("json.tmp");
        write_secret_file_atomic(path, &tmp, &json)
    }

    pub fn active_profile(&self) -> Option<&ServerProfile> {
        let id = self.active_profile_id.as_deref()?;
        self.profiles.iter().find(|p| p.id == id)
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
            self.active_profile_id = None;
        }
        self.profiles.len() != before
    }

    /// Projection consumed by `mobile/src` (`MobileConfig` type): drops desktop-only fields.
    pub fn mobile_config_value(&self) -> serde_json::Value {
        serde_json::json!({
            "schemaVersion": self.schema_version,
            "profiles": self.profiles,
            "activeProfileId": self.active_profile_id,
            "notifications": self.notifications,
            "gatewayPort": self.gateway_port,
            "locale": self.locale,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_roundtrip_and_corrupt_recovery() {
        let dir = std::env::temp_dir().join(format!("damail-harmony-config-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");

        let mut cfg = HarmonyConfig::default();
        cfg.upsert_profile(ServerProfile {
            id: "srv-1".into(),
            name: "LAN Box".into(),
            url: "http://192.168.1.20:8787".into(),
            note: String::new(),
            last_connected_at: None,
            last_status: None,
        });
        cfg.active_profile_id = Some("srv-1".into());
        cfg.locale = Some("zh-CN".into());
        cfg.save(&path).unwrap();

        let (loaded, notice) = HarmonyConfig::load_with_recovery(&path);
        assert!(notice.is_none());
        assert_eq!(loaded.active_profile().unwrap().url, "http://192.168.1.20:8787");
        assert_eq!(loaded.locale.as_deref(), Some("zh-CN"));
        assert_eq!(loaded.mode, "remote");

        fs::write(&path, "{not valid json").unwrap();
        let (recovered, notice) = HarmonyConfig::load_with_recovery(&path);
        assert!(notice.is_some());
        assert!(recovered.profiles.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
