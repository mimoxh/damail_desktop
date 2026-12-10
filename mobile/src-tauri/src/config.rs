//! Remote-only configuration model for DaMail Mobile (Android & iOS).

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub use damail_core::notifications::{
    is_zh_locale, MailFilterMode, NotificationSettings, ServerProfile,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileConfig {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub profiles: Vec<ServerProfile>,
    #[serde(default)]
    pub active_profile_id: Option<String>,
    #[serde(default)]
    pub notifications: NotificationSettings,
    #[serde(default)]
    pub gateway_port: Option<u16>,
    #[serde(default)]
    pub locale: Option<String>,
}

fn default_schema_version() -> u32 {
    1
}

impl Default for MobileConfig {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            profiles: Vec::new(),
            active_profile_id: None,
            notifications: NotificationSettings::default(),
            gateway_port: None,
            locale: None,
        }
    }
}

impl MobileConfig {
    /// Load configuration, backing up corrupt JSON instead of silently failing.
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
                let backup_name = format!("mobile-config.corrupt.{ts}.json");
                let backup_path = path.with_file_name(&backup_name);
                let _ = fs::rename(path, &backup_path);
                (Self::default(), Some(backup_name))
            }
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        let json = serde_json::to_vec_pretty(self)
            .map_err(|e| format!("[dm:config_serialize_failed|{e}] Failed to serialize config"))?;
        let tmp = path.with_extension("json.tmp");
        damail_core::cookie_jar::write_secret_file_atomic(path, &tmp, &json)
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn mobile_config_roundtrip_and_corrupt_recovery() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("mobile-config.json");

        let mut cfg = MobileConfig::default();
        cfg.upsert_profile(ServerProfile {
            id: "srv-1".into(),
            name: "Home NAS".into(),
            url: "https://mail.home.example".into(),
            note: String::new(),
            last_connected_at: None,
            last_status: None,
        });
        cfg.active_profile_id = Some("srv-1".into());
        cfg.save(&path).unwrap();

        let (loaded, recovery) = MobileConfig::load_with_recovery(&path);
        assert!(recovery.is_none());
        assert_eq!(loaded.active_profile().unwrap().url, "https://mail.home.example");

        fs::write(&path, "{not valid json").unwrap();
        let (recovered, notice) = MobileConfig::load_with_recovery(&path);
        assert!(notice.is_some());
        assert!(recovered.profiles.is_empty());
    }
}
