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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MailFilterMode {
    All,
    ImportantOnly,
    Off,
}

impl Default for MailFilterMode {
    fn default() -> Self {
        Self::All
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotificationSettingsWire {
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    do_not_disturb: bool,
    #[serde(default = "default_true")]
    new_mail: bool,
    #[serde(default)]
    mail_filter_mode: Option<MailFilterMode>,
    #[serde(default = "default_true")]
    sound_enabled: bool,
    #[serde(default = "default_true")]
    taskbar_badge: bool,
    #[serde(default)]
    quiet_hours_enabled: bool,
    #[serde(default = "default_quiet_hours_start")]
    quiet_hours_start: String,
    #[serde(default = "default_quiet_hours_end")]
    quiet_hours_end: String,
    #[serde(default)]
    muted_account_ids: Vec<i64>,
    #[serde(default = "default_true")]
    pending_approval: bool,
    #[serde(default = "default_true")]
    otp_alert: bool,
    #[serde(default)]
    auto_copy_otp: bool,
    #[serde(default = "default_true")]
    draft_failed: bool,
    #[serde(default = "default_true")]
    followup_due: bool,
    #[serde(default = "default_true")]
    account_error: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", from = "NotificationSettingsWire")]
pub struct NotificationSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub do_not_disturb: bool,
    /// Legacy boolean kept in sync with `mail_filter_mode` for backward compatibility.
    #[serde(default = "default_true")]
    pub new_mail: bool,
    /// New mail filter mode: `all` | `importantOnly` | `off`.
    #[serde(default)]
    pub mail_filter_mode: MailFilterMode,
    /// Play Windows 11 notification sound (`false` => `<audio silent="true"/>`).
    #[serde(default = "default_true")]
    pub sound_enabled: bool,
    /// Render numeric unread/pending overlay badge on Windows 11 taskbar icon.
    #[serde(default = "default_true")]
    pub taskbar_badge: bool,
    /// Daily quiet hours schedule (`HH:mm` local time).
    #[serde(default)]
    pub quiet_hours_enabled: bool,
    #[serde(default = "default_quiet_hours_start")]
    pub quiet_hours_start: String,
    #[serde(default = "default_quiet_hours_end")]
    pub quiet_hours_end: String,
    /// Per-account muted IDs (new mail from these accounts will not trigger toast or OTP auto-copy).
    #[serde(default)]
    pub muted_account_ids: Vec<i64>,
    #[serde(default = "default_true")]
    pub pending_approval: bool,
    #[serde(default = "default_true")]
    pub otp_alert: bool,
    /// Optional auto-copy detected OTP verification code to clipboard.
    #[serde(default)]
    pub auto_copy_otp: bool,
    /// Notify on newly failed outgoing drafts (`status === 'failed'`).
    #[serde(default = "default_true")]
    pub draft_failed: bool,
    /// Notify when a follow-up reminder becomes due (`followUp.status === 'due'`).
    #[serde(default = "default_true")]
    pub followup_due: bool,
    /// Notify when a mailbox account enters error state (`status === 'error'`).
    #[serde(default = "default_true")]
    pub account_error: bool,
}

impl From<NotificationSettingsWire> for NotificationSettings {
    fn from(w: NotificationSettingsWire) -> Self {
        let mode = w.mail_filter_mode.unwrap_or(if w.new_mail {
            MailFilterMode::All
        } else {
            MailFilterMode::Off
        });
        let mut muted = w.muted_account_ids;
        muted.sort_unstable();
        muted.dedup();
        Self {
            enabled: w.enabled,
            do_not_disturb: w.do_not_disturb,
            new_mail: mode != MailFilterMode::Off,
            mail_filter_mode: mode,
            sound_enabled: w.sound_enabled,
            taskbar_badge: w.taskbar_badge,
            quiet_hours_enabled: w.quiet_hours_enabled,
            quiet_hours_start: normalize_hhmm(&w.quiet_hours_start, "23:00"),
            quiet_hours_end: normalize_hhmm(&w.quiet_hours_end, "08:00"),
            muted_account_ids: muted,
            pending_approval: w.pending_approval,
            otp_alert: w.otp_alert,
            auto_copy_otp: w.auto_copy_otp,
            draft_failed: w.draft_failed,
            followup_due: w.followup_due,
            account_error: w.account_error,
        }
    }
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            do_not_disturb: false,
            new_mail: true,
            mail_filter_mode: MailFilterMode::All,
            sound_enabled: true,
            taskbar_badge: true,
            quiet_hours_enabled: false,
            quiet_hours_start: default_quiet_hours_start(),
            quiet_hours_end: default_quiet_hours_end(),
            muted_account_ids: Vec::new(),
            pending_approval: true,
            otp_alert: true,
            auto_copy_otp: false,
            draft_failed: true,
            followup_due: true,
            account_error: true,
        }
    }
}

fn default_quiet_hours_start() -> String {
    "23:00".to_string()
}

fn default_quiet_hours_end() -> String {
    "08:00".to_string()
}

fn normalize_hhmm(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    if let Some((h_str, m_str)) = trimmed.split_once(':') {
        if let (Ok(h), Ok(m)) = (h_str.parse::<u8>(), m_str.parse::<u8>()) {
            if h < 24 && m < 60 {
                return format!("{h:02}:{m:02}");
            }
        }
    }
    fallback.to_string()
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
        if let Err(err) = crate::win::atomic_replace_file(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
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
}
