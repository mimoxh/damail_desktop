//! HarmonyOS host command surface: remote profiles, gateway lifecycle, credentials, notifications
//! and the full mobile (18) + desktop remote command set consumed by the unmodified
//! `mobile/src` and `desktop/src` frontends through the `@tauri-apps/api` shim.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use damail_core::cookie_jar::{write_secret_file_atomic, ProfileCookieStore, COOKIE_MAGIC_V2};
use damail_core::gateway::{
    start_gateway, ActiveUpstream, GatewayState, StaticAssetSource,
};
use damail_core::mailto::{parse_mailto, MailtoPayload};
use damail_core::notifications::{
    build_toast_payload_for_notification, is_zh_locale, make_mobile_test_notification,
    make_test_notification, parse_toast_activation, MailSnapshot, NotificationKind,
    NotificationTracker, OutgoingNotification, RecentNotificationEntry, ServerProfile,
    ToastActivation,
};
use damail_core::probe::probe_damail_server_with_cookie;
use damail_core::time::local_minute_of_day;
use damail_core::updates::{
    check_for_desktop_update, check_for_mobile_update, DESKTOP_ISSUES_URL, DESKTOP_RELEASES_URL,
    DESKTOP_REPO, UPSTREAM_REPO_URL,
};
use damail_core::url_guard::{
    normalize_server_url, url_origin, validate_external_http_url,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::asset_cipher::{cipher_from_asset_hex, AssetKeyCipher};
use crate::assets::{DiskAssets, SHELL_DESKTOP, SHELL_MOBILE};
use crate::config::HarmonyConfig;
use crate::mock_upstream::MockServer;

pub const APP_VERSION: &str = "0.7.0";
pub const COOKIE_FILE_NAME: &str = "cookies.dat";
pub const CONFIG_FILE_NAME: &str = "config.json";
const PREFERRED_GATEWAY_PORT: u16 = 43873;

pub fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("damail-harmony-bridge")
            .build()
            .expect("create damail harmony bridge runtime")
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn iso_now_approx() -> String {
    let (y, mo, d, h, m, s) = damail_core::time::local_timestamp_ymd_hms();
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

fn generate_profile_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 8];
    rand::rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(20);
    hex.push_str("srv-");
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PendingAction {
    Compose,
    Mailto { payload: MailtoPayload },
    OpenPendingApprovals,
    OpenThread { thread_id: String },
    OpenUnread,
    OpenDesktopSettings { tab: Option<String> },
    OpenPath { path: String },
    SwitchServer,
    CheckNow,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationButton {
    pub label: String,
    pub action: String,
    pub silent: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Effect {
    Emit {
        name: String,
        payload: Value,
    },
    Notification {
        title: String,
        body: String,
        attribution: Option<String>,
        sound: bool,
        kind: NotificationKind,
        profile_id: Option<String>,
        zh: bool,
        action: String,
        buttons: Vec<NotificationButton>,
    },
    Clipboard {
        text: String,
    },
    Badge {
        count: u32,
    },
}

impl Effect {
    fn emit(name: &str) -> Self {
        Effect::Emit {
            name: name.to_string(),
            payload: Value::Null,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Envelope {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub effects: Vec<Effect>,
}

impl Envelope {
    pub fn ok(value: Value) -> Self {
        Self {
            ok: true,
            value: Some(value),
            error: None,
            effects: Vec::new(),
        }
    }
    pub fn ok_effects(value: Value, effects: Vec<Effect>) -> Self {
        Self {
            ok: true,
            value: Some(value),
            error: None,
            effects,
        }
    }
    pub fn err(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            value: None,
            error: Some(error.into()),
            effects: Vec::new(),
        }
    }
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub web_assets_dir: PathBuf,
    pub config_path: PathBuf,
    pub config: Mutex<HarmonyConfig>,
    pub config_recovery_notice: Mutex<Option<String>>,
    pub cookies: Arc<ProfileCookieStore>,
    pub gateway: Arc<GatewayState>,
    pub assets: Arc<DiskAssets>,
    pub notifications: Mutex<NotificationTracker>,
    pub unread_total: Mutex<u32>,
    pub pending_approval_total: Mutex<u32>,
    pub pending_actions: Mutex<VecDeque<PendingAction>>,
    pub probe_mode: Mutex<bool>,
    pub mock_upstream: Mutex<Option<MockServer>>,
}

impl AppState {
    /// Build the full host state. `master_key_hex` MUST come from HarmonyOS Asset Store Kit;
    /// missing/invalid keys fail here and never fall back to a sandbox key file or plaintext.
    pub fn new(
        data_dir: PathBuf,
        web_assets_dir: PathBuf,
        preferred_port: Option<u16>,
        master_key_hex: &str,
        initial_shell: &str,
    ) -> Result<Arc<Self>, String> {
        // Validate the Asset-issued master key before touching any on-disk credential state.
        let _validated = AssetKeyCipher::from_hex(master_key_hex)?;
        let legacy_key_file = data_dir.join(".cookie-master-key");
        if legacy_key_file.exists() {
            return Err(
                "[dm:asset_key_required] A sandbox key file was found; HarmonyOS requires the 32B master key from Asset Store Kit and will not use file keys"
                    .into(),
            );
        }
        std::fs::create_dir_all(&data_dir)
            .map_err(|e| format!("[dm:config_write_failed|{e}] Failed to create data directory"))?;
        if !web_assets_dir.join("mobile").join("index.html").is_file()
            || !web_assets_dir.join("desktop").join("index.html").is_file()
        {
            return Err(format!(
                "[dm:web_assets_missing] Web shell assets not found in {} (expected mobile/ and desktop/ index.html)",
                web_assets_dir.display()
            ));
        }

        let config_path = data_dir.join(CONFIG_FILE_NAME);
        let (mut config, recovery) = HarmonyConfig::load_with_recovery(&config_path);
        let cookie_path = data_dir.join(COOKIE_FILE_NAME);
        let cipher = cipher_from_asset_hex(master_key_hex)?;
        let cookies = Arc::new(ProfileCookieStore::load_with_cipher(cookie_path, cipher));
        let assets = Arc::new(DiskAssets::new(web_assets_dir.clone(), initial_shell));

        let preferred = preferred_port
            .or(config.gateway_port)
            .unwrap_or(PREFERRED_GATEWAY_PORT);
        let gateway = runtime()
            .block_on(start_gateway(
                Arc::clone(&cookies),
                Arc::clone(&assets) as Arc<dyn StaticAssetSource>,
                None,
                Some(preferred),
            ))
            .map_err(|e| format!("[dm:gateway_start_failed] {e}"))?;

        if config.gateway_port != Some(gateway.port()) {
            config.gateway_port = Some(gateway.port());
            let _ = config.save(&config_path);
        }
        if let Some(active) = config.active_profile() {
            gateway.set_active_upstream(Some(ActiveUpstream {
                profile_id: active.id.clone(),
                base_url: active.url.clone(),
            }));
        }

        Ok(Arc::new(Self {
            data_dir,
            web_assets_dir,
            config_path,
            config: Mutex::new(config),
            config_recovery_notice: Mutex::new(recovery),
            cookies,
            gateway,
            assets,
            notifications: Mutex::new(NotificationTracker::default()),
            unread_total: Mutex::new(0),
            pending_approval_total: Mutex::new(0),
            pending_actions: Mutex::new(VecDeque::new()),
            probe_mode: Mutex::new(false),
            mock_upstream: Mutex::new(None),
        }))
    }

    pub fn cookie_path(&self) -> PathBuf {
        self.data_dir.join(COOKIE_FILE_NAME)
    }

    pub fn config_snapshot(&self) -> HarmonyConfig {
        self.config.lock().unwrap().clone()
    }

    pub fn sync_gateway_upstream(&self) {
        if *self.probe_mode.lock().unwrap() {
            return;
        }
        let upstream = self
            .config_snapshot()
            .active_profile()
            .map(|p| ActiveUpstream {
                profile_id: p.id.clone(),
                base_url: p.url.clone(),
            });
        self.gateway.set_active_upstream(upstream);
    }

    /// Enter hidden self-check mode: route `/api/*` to the embedded mock upstream so the probe
    /// page can exercise SSE / streaming chat / inline PNG without touching user config.
    pub fn enter_probe_mode(&self) -> Result<(), String> {
        let mut mock_guard = self.mock_upstream.lock().unwrap();
        if mock_guard.is_none() {
            let server = runtime().block_on(MockServer::start(Arc::clone(&self.gateway)))?;
            *mock_guard = Some(server);
        }
        let base_url = format!(
            "http://127.0.0.1:{}",
            mock_guard.as_ref().map(|m| m.port).unwrap_or(0)
        );
        *self.probe_mode.lock().unwrap() = true;
        self.gateway.set_active_upstream(Some(ActiveUpstream {
            profile_id: "harmony-probe".to_string(),
            base_url,
        }));
        Ok(())
    }

    pub fn exit_probe_mode(&self) {
        *self.probe_mode.lock().unwrap() = false;
        self.sync_gateway_upstream();
    }

    pub fn reset_notification_state(&self) {
        self.notifications.lock().unwrap().reset();
        *self.unread_total.lock().unwrap() = 0;
        *self.pending_approval_total.lock().unwrap() = 0;
    }

    pub fn active_server_url(&self) -> Option<String> {
        self.config_snapshot()
            .active_profile()
            .map(|p| p.url.clone())
    }

    fn build_mobile_state(&self) -> Value {
        let cfg = self.config_snapshot();
        let active = cfg.active_profile().cloned();
        let tracker = self.notifications.lock().unwrap();
        json!({
            "config": cfg.mobile_config_value(),
            "appVersion": APP_VERSION,
            "repo": DESKTOP_REPO,
            "issuesUrl": DESKTOP_ISSUES_URL,
            "releasesUrl": DESKTOP_RELEASES_URL,
            "platform": "harmony",
            "activeServerUrl": active.as_ref().map(|p| p.url.clone()),
            "activeProfileName": active.as_ref().map(|p| p.name.clone()),
            "unreadTotal": *self.unread_total.lock().unwrap(),
            "pendingApprovalTotal": *self.pending_approval_total.lock().unwrap(),
            "recentCodes": tracker.recent_codes(),
            "recentNotifications": tracker.recent_notifications(),
            "configRecoveryNotice": self.config_recovery_notice.lock().unwrap().clone(),
        })
    }

    fn standalone_info(&self) -> Value {
        json!({
            "status": { "state": "stopped" },
            "runtimeAvailable": false,
            "runtimeError": "[dm:unsupported_platform] The local Node/PostgreSQL engine is not available on HarmonyOS; connect to a remote DaMail server.",
            "configuredPort": self.config_snapshot().standalone.port,
            "dataDir": "",
            "dataSizeBytes": 0,
            "mcpUrl": "",
            "hasMasterKey": true,
        })
    }

    fn build_desktop_state(&self) -> Value {
        let cfg = self.config_snapshot();
        let active = cfg.active_profile().cloned();
        let (recent_codes, recent_notifications) = {
            let tracker = self.notifications.lock().unwrap();
            (tracker.recent_codes(), tracker.recent_notifications())
        };
        json!({
            "config": cfg,
            "desktopVersion": APP_VERSION,
            "desktopRepo": DESKTOP_REPO,
            "desktopIssuesUrl": DESKTOP_ISSUES_URL,
            "desktopReleasesUrl": DESKTOP_RELEASES_URL,
            "upstreamRepoUrl": UPSTREAM_REPO_URL,
            "platform": "harmony",
            "standaloneSupported": false,
            "shortcutError": Value::Null,
            "recentCodes": recent_codes,
            "recentNotifications": recent_notifications,
            "unreadTotal": *self.unread_total.lock().unwrap(),
            "pendingApprovalTotal": *self.pending_approval_total.lock().unwrap(),
            "autostartActual": false,
            "activeServerUrl": active.as_ref().map(|p| p.url.clone()),
            "activeProfileName": active.as_ref().map(|p| p.name.clone()),
            "standalone": self.standalone_info(),
            "configRecoveryNotice": self.config_recovery_notice.lock().unwrap().clone(),
        })
    }
}

/// Strictly resolve a profile's cookie header for probing `target_url`: only attach cookies when
/// the profile's saved origin equals the probe target origin (no cross-origin credential leak).
pub fn resolve_probe_cookie_header(
    cfg: &HarmonyConfig,
    cookies: &ProfileCookieStore,
    target_url: &str,
    profile_id: Option<&str>,
) -> Option<String> {
    let normalized = normalize_server_url(target_url).ok()?;
    let target_origin = url_origin(&normalized)?;
    let matched_pid = match profile_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pid) => {
            let profile = cfg.profiles.iter().find(|p| p.id == pid)?;
            let saved_origin = url_origin(&profile.url)?;
            if !saved_origin.eq_ignore_ascii_case(&target_origin) {
                return None;
            }
            profile.id.clone()
        }
        None => cfg
            .profiles
            .iter()
            .find(|p| p.url.eq_ignore_ascii_case(&normalized))
            .map(|p| p.id.clone())?,
    };
    cookies.cookie_header_for_url(&matched_pid, &normalized)
}

fn arg_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| v.as_str()).map(str::to_string)
}

fn arg_opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(|v| if v.is_null() { None } else { v.as_str() })
        .map(str::to_string)
}

fn arg_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(|v| v.as_bool())
}

fn state_changed_event(shell: &str) -> &'static str {
    if shell == SHELL_DESKTOP {
        "desktop:state-changed"
    } else {
        "mobile:state-changed"
    }
}

fn pending_action_event(shell: &str) -> &'static str {
    if shell == SHELL_DESKTOP {
        "desktop:pending-action"
    } else {
        "mobile:pending-action"
    }
}

fn snapshot_matches_active_server(server_key: &str, active_url: Option<&str>) -> bool {
    match active_url {
        Some(active) => {
            let a = normalize_server_url(active).unwrap_or_else(|_| active.trim().to_string());
            let b = normalize_server_url(server_key)
                .unwrap_or_else(|_| server_key.trim().to_string());
            a.eq_ignore_ascii_case(&b)
        }
        None => false,
    }
}

fn profile_origin_changed(prev: Option<&ServerProfile>, normalized_url: &str) -> bool {
    prev.map(|p| match (url_origin(&p.url), url_origin(normalized_url)) {
        (Some(o1), Some(o2)) => !o1.eq_ignore_ascii_case(&o2),
        _ => !p.url.eq_ignore_ascii_case(normalized_url),
    })
    .unwrap_or(false)
}

fn persist_config(state: &AppState, cfg: &HarmonyConfig) -> Result<(), String> {
    cfg.save(&state.config_path)
}

fn parse_notification_settings(value: &Value) -> Result<damail_core::notifications::NotificationSettings, String> {
    serde_json::from_value::<damail_core::notifications::NotificationSettings>(value.clone())
        .map_err(|e| format!("[dm:config_invalid|{e}] Invalid notification settings"))
}

/// Dispatch one host command invoked by the unmodified Tauri-style JS frontend.
pub fn dispatch(state: &AppState, shell: &str, command: &str, args: &Value) -> Envelope {
    match command {
        "get_mobile_state" => Envelope::ok(state.build_mobile_state()),
        "get_desktop_state" => Envelope::ok(state.build_desktop_state()),
        "harmony_get_info" => Envelope::ok(json!({
            "platform": "harmony",
            "shell": shell,
            "activeShell": state.assets.shell(),
            "appVersion": APP_VERSION,
            "gatewayPort": state.gateway.port(),
            "gatewayOrigin": state.gateway.origin(),
            "dataDir": state.data_dir.to_string_lossy(),
            "webAssetsDir": state.web_assets_dir.to_string_lossy(),
            "cookieFile": state.cookie_path().to_string_lossy(),
            "activeProfileId": state.config_snapshot().active_profile_id,
            "activeServerUrl": state.active_server_url(),
            "profileCount": state.config_snapshot().profiles.len(),
            "masterKeySource": "asset-store-kit",
            "probeMode": *state.probe_mode.lock().unwrap(),
        })),
        "probe_server" => cmd_probe_server(state, args),
        "save_profile" => cmd_save_profile(state, shell, args),
        "delete_profile" => cmd_delete_profile(state, shell, args),
        "activate_server" => cmd_activate_server(state, shell, args),
        "disconnect_server" => cmd_disconnect_server(state, shell, args),
        "clear_active_session" => cmd_clear_active_session(state, shell),
        "update_mobile_settings" => cmd_update_mobile_settings(state, args),
        "update_desktop_settings" => cmd_update_desktop_settings(state, args),
        "check_mobile_updates" => {
            let info = runtime().block_on(check_for_mobile_update(APP_VERSION));
            Envelope::ok(serde_json::to_value(info).unwrap_or(Value::Null))
        }
        "check_desktop_updates" => {
            let info = runtime().block_on(check_for_desktop_update(APP_VERSION));
            Envelope::ok(serde_json::to_value(info).unwrap_or(Value::Null))
        }
        "open_external_url" => match arg_str(args, "url") {
            Some(url) => match validate_external_http_url(&url) {
                Ok(_) => Envelope::ok(Value::Null),
                Err(e) => Envelope::err(e),
            },
            None => Envelope::err("[dm:external_url_invalid] Missing URL"),
        },
        "copy_text" => Envelope::ok(Value::Null),
        "sync_mail_snapshot" => cmd_sync_mail_snapshot(state, shell, args),
        "send_test_notification" => cmd_send_test_notification(state, shell, args),
        "activate_notification" => cmd_activate_notification(state, shell, args),
        "consume_pending_action" => {
            let next = state.pending_actions.lock().unwrap().pop_front();
            Envelope::ok(serde_json::to_value(next).unwrap_or(Value::Null))
        }
        "ensure_gateway_alive" => cmd_ensure_gateway_alive(state, args),
        "dispatch_mailto" => match arg_str(args, "uri") {
            Some(uri) => match parse_mailto(&uri) {
                Some(payload) => {
                    state
                        .pending_actions
                        .lock()
                        .unwrap()
                        .push_back(PendingAction::Mailto { payload });
                    Envelope::ok_effects(
                        Value::Null,
                        vec![Effect::emit(pending_action_event(shell))],
                    )
                }
                None => Envelope::err("[dm:mailto_invalid] Invalid mailto link"),
            },
            None => Envelope::err("[dm:mailto_invalid] Invalid mailto link"),
        },
        "dismiss_config_recovery_notice" => {
            *state.config_recovery_notice.lock().unwrap() = None;
            Envelope::ok(Value::Null)
        }
        "window_state" => Envelope::ok(json!({
            "maximized": false,
            "focused": true,
            "fullscreen": false,
        })),
        "window_minimize" | "window_toggle_maximize" | "window_close" => Envelope::err(
            "[dm:unsupported_platform] Window caption controls are managed by HarmonyOS on 2in1",
        ),
        "set_autostart_enabled" => Envelope::err(
            "[dm:unsupported_platform] Launch at startup is not supported on HarmonyOS",
        ),
        "register_global_shortcut" => Envelope::err(
            "[dm:unsupported_platform] Global shortcut registration is not supported on HarmonyOS",
        ),
        "standalone_get_info" => Envelope::ok(state.standalone_info()),
        "standalone_get_logs" => Envelope::ok(json!([])),
        other if other.starts_with("standalone_") => Envelope::err(
            "[dm:unsupported_platform] The local Node/PostgreSQL engine is not available on HarmonyOS",
        ),
        other => Envelope::err(format!("[dm:unknown_command] Unsupported command: {other}")),
    }
}

fn cmd_probe_server(state: &AppState, args: &Value) -> Envelope {
    let Some(url) = arg_str(args, "url") else {
        return Envelope::err("[dm:url_empty] Please enter a DaMail server URL");
    };
    let profile_id = arg_opt_str(args, "profileId");
    let cookie = {
        let cfg = state.config_snapshot();
        resolve_probe_cookie_header(&cfg, &state.cookies, &url, profile_id.as_deref())
    };
    let probe = runtime().block_on(probe_damail_server_with_cookie(&url, cookie.as_deref()));
    Envelope::ok(serde_json::to_value(probe).unwrap_or(Value::Null))
}

fn cmd_save_profile(state: &AppState, shell: &str, args: &Value) -> Envelope {
    let input = args.get("input").cloned().unwrap_or(Value::Null);
    let raw_url = input.get("url").and_then(Value::as_str).unwrap_or("");
    let normalized = match normalize_server_url(raw_url) {
        Ok(url) => url,
        Err(e) => return Envelope::err(e),
    };
    let desktop = shell == SHELL_DESKTOP;
    let id = input
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(generate_profile_id);
    let name_input = input.get("name").and_then(Value::as_str).unwrap_or("").trim();
    if desktop && name_input.is_empty() {
        return Envelope::err("[dm:profile_name_required] Please enter a server name");
    }
    let name = if name_input.is_empty() {
        url::Url::parse(&normalized)
            .ok()
            .and_then(|u| u.host_str().map(String::from))
            .unwrap_or_else(|| normalized.clone())
    } else {
        name_input.to_string()
    };
    let note = input.get("note").and_then(Value::as_str).unwrap_or("").trim().to_string();

    let prev = state
        .config_snapshot()
        .profiles
        .into_iter()
        .find(|p| p.id == id);
    let origin_changed = profile_origin_changed(prev.as_ref(), &normalized);
    let profile = ServerProfile {
        id: id.clone(),
        name,
        url: normalized.clone(),
        note,
        last_connected_at: if origin_changed {
            None
        } else {
            prev.as_ref().and_then(|p| p.last_connected_at.clone())
        },
        last_status: if origin_changed {
            None
        } else {
            prev.as_ref().and_then(|p| p.last_status.clone())
        },
    };

    let mut effects = vec![Effect::emit(state_changed_event(shell))];
    let mut cfg = state.config.lock().unwrap();
    cfg.upsert_profile(profile.clone());
    if desktop && cfg.active_profile_id.is_none() {
        cfg.active_profile_id = Some(profile.id.clone());
    }
    if let Err(e) = persist_config(state, &cfg) {
        return Envelope::err(e);
    }
    let is_active = cfg.active_profile_id.as_deref() == Some(profile.id.as_str());
    let config_value = serde_json::to_value(&*cfg).unwrap_or(Value::Null);
    drop(cfg);

    if origin_changed {
        let _ = state.cookies.clear_profile(&profile.id);
        if is_active {
            state.reset_notification_state();
            state.gateway.bump_upstream_generation();
        }
    }
    state.sync_gateway_upstream();
    let value = if desktop {
        config_value
    } else {
        serde_json::to_value(&profile).unwrap_or(Value::Null)
    };
    let _ = &mut effects;
    Envelope::ok_effects(value, effects)
}

fn cmd_delete_profile(state: &AppState, shell: &str, args: &Value) -> Envelope {
    let desktop = shell == SHELL_DESKTOP;
    let id = if desktop {
        arg_str(args, "id")
    } else {
        arg_str(args, "profileId")
    };
    let Some(id) = id else {
        return Envelope::err("[dm:profile_not_found] Server profile not found");
    };
    let was_active = state.config_snapshot().active_profile_id.as_deref() == Some(id.as_str());
    let _ = state.cookies.clear_profile(&id);
    let config_value = {
        let mut cfg = state.config.lock().unwrap();
        cfg.remove_profile(&id);
        if let Err(e) = persist_config(state, &cfg) {
            return Envelope::err(e);
        }
        serde_json::to_value(&*cfg).unwrap_or(Value::Null)
    };
    if was_active {
        state.reset_notification_state();
    }
    state.sync_gateway_upstream();
    let effects = vec![Effect::emit(state_changed_event(shell))];
    Envelope::ok_effects(if desktop { config_value } else { Value::Null }, effects)
}

fn cmd_activate_server(state: &AppState, shell: &str, args: &Value) -> Envelope {
    if shell == SHELL_DESKTOP {
        return cmd_activate_server_desktop(state, args);
    }
    let Some(profile_id) = arg_str(args, "profileId") else {
        return Envelope::err("[dm:profile_not_found] Server profile not found");
    };
    let switched;
    {
        let mut cfg = state.config.lock().unwrap();
        let Some(profile) = cfg.profiles.iter_mut().find(|p| p.id == profile_id) else {
            return Envelope::err("[dm:profile_not_found] Server profile not found");
        };
        profile.last_connected_at = Some(now_ms().to_string());
        profile.last_status = Some("connected".into());
        switched = cfg.active_profile_id.as_deref() != Some(profile_id.as_str());
        cfg.active_profile_id = Some(profile_id);
        if let Err(e) = persist_config(state, &cfg) {
            return Envelope::err(e);
        }
    }
    if switched {
        state.reset_notification_state();
    }
    state.sync_gateway_upstream();
    Envelope::ok_effects(
        state.build_mobile_state(),
        vec![Effect::emit(state_changed_event(shell))],
    )
}

fn cmd_activate_server_desktop(state: &AppState, args: &Value) -> Envelope {
    let input = args.get("input").cloned().unwrap_or(Value::Null);
    let raw_url = input.get("url").and_then(Value::as_str).unwrap_or("");
    let normalized_req = match normalize_server_url(raw_url) {
        Ok(url) => url,
        Err(e) => return Envelope::err(e),
    };
    let cfg_snapshot = state.config_snapshot();
    let existing = input
        .get("profileId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|pid| cfg_snapshot.profiles.iter().find(|p| p.id == pid).cloned())
        .or_else(|| {
            cfg_snapshot
                .profiles
                .iter()
                .find(|p| p.url.eq_ignore_ascii_case(&normalized_req))
                .cloned()
        });
    let existing_id = existing.as_ref().map(|p| p.id.clone());
    let origin_changed = profile_origin_changed(existing.as_ref(), &normalized_req);
    let clear_session = input
        .get("clearSession")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if clear_session || origin_changed {
        if let Some(ref pid) = existing_id {
            let _ = state.cookies.clear_profile(pid);
        }
        state.gateway.bump_upstream_generation();
    }
    let cookie = if clear_session || origin_changed {
        None
    } else {
        resolve_probe_cookie_header(
            &cfg_snapshot,
            &state.cookies,
            &normalized_req,
            existing_id.as_deref(),
        )
    };
    let probe = runtime().block_on(probe_damail_server_with_cookie(&normalized_req, cookie.as_deref()));
    if !probe.ok {
        return Envelope::ok(serde_json::to_value(probe).unwrap_or(Value::Null));
    }
    let target_id = existing_id.unwrap_or_else(|| format!("srv-{}", now_ms()));
    let derived_name = input
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .or_else(|| existing.as_ref().map(|p| p.name.clone()))
        .unwrap_or_else(|| {
            url::Url::parse(&probe.normalized_url)
                .ok()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_else(|| "DaMail Server".into())
        });
    let final_origin_changed = profile_origin_changed(existing.as_ref(), &probe.normalized_url);
    let switched = cfg_snapshot.active_profile_id.as_deref() != Some(target_id.as_str());
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.mode = "remote".to_string();
        cfg.active_profile_id = Some(target_id.clone());
        let note = input
            .get("note")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                cfg.profiles
                    .iter()
                    .find(|p| p.id == target_id)
                    .map(|p| p.note.clone())
                    .unwrap_or_default()
            });
        cfg.upsert_profile(ServerProfile {
            id: target_id.clone(),
            name: derived_name,
            url: probe.normalized_url.clone(),
            note,
            last_connected_at: Some(iso_now_approx()),
            last_status: Some(format!("ok ({}ms)", probe.latency_ms)),
        });
        if let Err(e) = persist_config(state, &cfg) {
            return Envelope::err(e);
        }
    }
    if final_origin_changed {
        let _ = state.cookies.clear_profile(&target_id);
    }
    if switched || clear_session || final_origin_changed {
        state.reset_notification_state();
    }
    state.sync_gateway_upstream();
    Envelope::ok_effects(
        serde_json::to_value(probe).unwrap_or(Value::Null),
        vec![Effect::emit(state_changed_event(SHELL_DESKTOP))],
    )
}

fn cmd_disconnect_server(state: &AppState, shell: &str, args: &Value) -> Envelope {
    let desktop = shell == SHELL_DESKTOP;
    if desktop && arg_bool(args, "clearSession").unwrap_or(false) {
        if let Some(pid) = state.config_snapshot().active_profile_id {
            let _ = state.cookies.clear_profile(&pid);
        }
    }
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.active_profile_id = None;
        if let Err(e) = persist_config(state, &cfg) {
            return Envelope::err(e);
        }
    }
    state.reset_notification_state();
    state.sync_gateway_upstream();
    let effects = vec![Effect::emit(state_changed_event(shell))];
    let value = if desktop {
        serde_json::to_value(state.config_snapshot()).unwrap_or(Value::Null)
    } else {
        state.build_mobile_state()
    };
    Envelope::ok_effects(value, effects)
}

fn cmd_clear_active_session(state: &AppState, shell: &str) -> Envelope {
    if let Some(pid) = state.config_snapshot().active_profile_id {
        let _ = state.cookies.clear_profile(&pid);
    }
    state.gateway.bump_upstream_generation();
    state.reset_notification_state();
    Envelope::ok_effects(
        Value::Null,
        vec![Effect::emit(state_changed_event(shell))],
    )
}

fn cmd_update_mobile_settings(state: &AppState, args: &Value) -> Envelope {
    let input = args.get("input").cloned().unwrap_or(Value::Null);
    {
        let mut cfg = state.config.lock().unwrap();
        if let Some(notifications) = input.get("notifications").filter(|v| !v.is_null()) {
            match parse_notification_settings(notifications) {
                Ok(parsed) => cfg.notifications = parsed,
                Err(e) => return Envelope::err(e),
            }
        }
        if let Some(locale) = input
            .get("locale")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cfg.locale = Some(locale.to_string());
        }
        if let Err(e) = persist_config(state, &cfg) {
            return Envelope::err(e);
        }
    }
    Envelope::ok_effects(
        state.build_mobile_state(),
        vec![Effect::emit(state_changed_event(SHELL_MOBILE))],
    )
}

fn cmd_update_desktop_settings(state: &AppState, args: &Value) -> Envelope {
    let patch = args.get("patch").cloned().unwrap_or(Value::Null);
    {
        let mut cfg = state.config.lock().unwrap();
        if let Some(close_behavior) = patch.get("closeBehavior").and_then(Value::as_str) {
            cfg.close_behavior = close_behavior.to_string();
        }
        if let Some(start_minimized) = patch.get("startMinimized").and_then(Value::as_bool) {
            cfg.start_minimized = start_minimized;
        }
        if let Some(notifications) = patch.get("notifications").filter(|v| !v.is_null()) {
            match parse_notification_settings(notifications) {
                Ok(parsed) => cfg.notifications = parsed,
                Err(e) => return Envelope::err(e),
            }
        }
        if let Some(shortcuts) = patch.get("shortcuts").filter(|v| !v.is_null()) {
            match serde_json::from_value::<crate::config::ShortcutSettings>(shortcuts.clone()) {
                Ok(parsed) => cfg.shortcuts = parsed,
                Err(e) => return Envelope::err(format!("[dm:config_invalid|{e}] Invalid shortcuts")),
            }
        }
        if let Some(locale) = patch
            .get("locale")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cfg.locale = Some(locale.to_string());
        }
        if let Err(e) = persist_config(state, &cfg) {
            return Envelope::err(e);
        }
    }
    Envelope::ok(serde_json::to_value(state.config_snapshot()).unwrap_or(Value::Null))
}

fn cmd_sync_mail_snapshot(state: &AppState, shell: &str, args: &Value) -> Envelope {
    let snapshot_value = args.get("snapshot").cloned().unwrap_or(Value::Null);
    let snapshot = match serde_json::from_value::<MailSnapshot>(snapshot_value) {
        Ok(snapshot) => snapshot,
        Err(e) => return Envelope::err(format!("[dm:snapshot_invalid|{e}] Invalid mail snapshot")),
    };
    let active_url = state.active_server_url();
    if !snapshot_matches_active_server(&snapshot.server_key, active_url.as_deref()) {
        return Envelope::ok(if shell == SHELL_DESKTOP {
            serde_json::to_value(state.notifications.lock().unwrap().recent_codes())
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        });
    }
    *state.unread_total.lock().unwrap() = snapshot.unread_total;
    *state.pending_approval_total.lock().unwrap() = snapshot.pending_approval_total;
    let prefs = state.config_snapshot().notifications;
    let now = now_ms();
    let local_min = local_minute_of_day();
    let prev_history_len = state.notifications.lock().unwrap().recent_notifications().len();
    let outcome = {
        let mut tracker = state.notifications.lock().unwrap();
        tracker.process_snapshot(&snapshot, &prefs, now, local_min)
    };
    let mut effects = Vec::new();
    if prefs.taskbar_badge {
        effects.push(Effect::Badge {
            count: snapshot.unread_total,
        });
    }
    if let Some(code) = outcome.auto_copy_code {
        effects.push(Effect::Clipboard { text: code });
    }
    for notif in &outcome.notifications {
        effects.push(effect_notification_from_outgoing(state, notif, prefs.sound_enabled));
    }
    let (codes, next_history_len) = {
        let tracker = state.notifications.lock().unwrap();
        (tracker.recent_codes(), tracker.recent_notifications().len())
    };
    if !outcome.notifications.is_empty()
        || outcome.baseline_seeded
        || next_history_len != prev_history_len
    {
        effects.push(Effect::emit(state_changed_event(shell)));
    }
    let value = if shell == SHELL_DESKTOP {
        serde_json::to_value(codes).unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    Envelope::ok_effects(value, effects)
}

fn toast_button_is_silent(arguments: &str) -> bool {
    matches!(
        parse_toast_activation(Some(arguments)),
        Some(ToastActivation::CopyOtp(_))
            | Some(ToastActivation::MarkRead(_))
            | Some(ToastActivation::TestMarkRead)
    )
}

fn effect_notification_from_outgoing(
    state: &AppState,
    notif: &OutgoingNotification,
    sound: bool,
) -> Effect {
    let payload = build_toast_payload_for_notification(notif, sound);
    let buttons = payload
        .buttons
        .iter()
        .take(2)
        .map(|b| NotificationButton {
            label: b.label.clone(),
            action: b.arguments.clone(),
            silent: toast_button_is_silent(&b.arguments),
        })
        .collect();
    Effect::Notification {
        title: notif.title.clone(),
        body: notif.body.clone(),
        attribution: notif.attribution.clone(),
        sound,
        kind: notif.kind.clone(),
        profile_id: state.gateway.active_upstream().map(|u| u.profile_id),
        zh: is_zh_locale(notif.locale.as_deref()),
        action: payload.launch_args,
        buttons,
    }
}

/// The upstream desktop test copy is hardcoded to "Windows 11" / "macOS"; on HarmonyOS the zh
/// desktop-shell test notification gets platform-correct body copy before recording/publishing.
fn apply_harmony_test_notification_body(notif: &mut OutgoingNotification) {
    if !is_zh_locale(notif.locale.as_deref()) {
        return;
    }
    notif.body = match notif.kind {
        NotificationKind::VerificationCode => {
            "这是一条鸿蒙系统验证码测试通知\n点击「复制验证码」或「标为已读」不会抢占当前焦点".to_string()
        }
        _ => {
            "鸿蒙系统通知测试\n点击卡片可唤醒主窗口，点击「标为已读」将在后台静默完成".to_string()
        }
    };
}

fn cmd_send_test_notification(state: &AppState, shell: &str, args: &Value) -> Envelope {
    let kind = arg_str(args, "kind").unwrap_or_else(|| "newMail".to_string());
    let cfg = state.config_snapshot();
    let locale = arg_opt_str(args, "locale").or(cfg.locale.clone());
    let sound = cfg.notifications.sound_enabled;
    if shell == SHELL_DESKTOP {
        let mut notif = make_test_notification(&kind, locale.as_deref());
        apply_harmony_test_notification_body(&mut notif);
        let ts = now_ms();
        let recorded: RecentNotificationEntry = {
            let mut tracker = state.notifications.lock().unwrap();
            tracker.record_notification(&notif, ts, false);
            tracker
                .recent_notifications()
                .into_iter()
                .next()
                .unwrap_or_else(|| RecentNotificationEntry {
                    id: format!("test-{ts}"),
                    kind: notif.kind.clone(),
                    title: notif.title.clone(),
                    body: notif.body.clone(),
                    attribution: notif.attribution.clone(),
                    otp_code: notif.otp_code.clone(),
                    thread_id: notif.thread_id.clone(),
                    route: notif.route.clone(),
                    received_at_ms: ts,
                    silenced: false,
                })
        };
        let effects = vec![
            effect_notification_from_outgoing(state, &notif, sound),
            Effect::emit("desktop:state-changed"),
        ];
        Envelope::ok_effects(serde_json::to_value(recorded).unwrap_or(Value::Null), effects)
    } else {
        let notif = make_mobile_test_notification(&kind, locale.as_deref());
        let effects = vec![effect_notification_from_outgoing(state, &notif, sound)];
        Envelope::ok_effects(Value::Null, effects)
    }
}

/// Port of the desktop `execute_background_mark_read` / `mark_threads_read_in_background` pair:
/// silent `POST /api/v1/threads/batch` + `GET /api/v1/stats` against the active upstream with the
/// stored session cookie; returns `(set_cookies, inbox_unread_total)`.
async fn execute_background_mark_read(
    state: &AppState,
    base_url: &str,
    cookie_hdr: Option<&str>,
    thread_ids: &[String],
) -> Result<(Vec<String>, Option<u32>), String> {
    let base = base_url.trim_end_matches('/');
    let client = state.gateway.http_client();
    let mut req = client
        .post(format!("{base}/api/v1/threads/batch"))
        .timeout(std::time::Duration::from_secs(15))
        .header("x-damail", "1")
        .json(&serde_json::json!({
            "threadIds": thread_ids,
            "action": "read",
        }));
    if let Some(c) = cookie_hdr {
        req = req.header(damail_core::reqwest::header::COOKIE, c);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let set_cookies: Vec<String> = resp
        .headers()
        .get_all(damail_core::reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(String::from))
        .collect();
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }

    let mut stats_req = client
        .get(format!("{base}/api/v1/stats"))
        .timeout(std::time::Duration::from_secs(15))
        .header("x-damail", "1");
    if let Some(c) = cookie_hdr {
        stats_req = stats_req.header(damail_core::reqwest::header::COOKIE, c);
    }
    let mut next_unread = None;
    if let Ok(stats_resp) = stats_req.send().await {
        if stats_resp.status().is_success() {
            if let Ok(json) = stats_resp.json::<serde_json::Value>().await {
                next_unread = json
                    .get("inboxUnreadTotal")
                    .and_then(|v| v.as_u64())
                    .map(|n| n.min(u32::MAX as u64) as u32);
            }
        }
    }
    Ok((set_cookies, next_unread))
}

fn cmd_activate_notification(state: &AppState, shell: &str, args: &Value) -> Envelope {
    let action = arg_str(args, "action").unwrap_or_default();
    let profile_id = arg_opt_str(args, "profileId");
    let cold = arg_bool(args, "cold").unwrap_or(false);
    let Some(activation) = parse_toast_activation(Some(&action)) else {
        return Envelope::err("[dm:notification_action_invalid] Invalid notification action");
    };
    match activation {
        ToastActivation::CopyOtp(code) => {
            Envelope::ok(json!({ "type": "copyOtp", "text": code }))
        }
        ToastActivation::TestMarkRead => Envelope::ok(json!({ "type": "markRead" })),
        ToastActivation::MarkRead(thread_ids) => {
            let Some(upstream) = state.gateway.active_upstream() else {
                return Envelope::err(
                    "[dm:notification_server_changed] The notification's server is no longer active",
                );
            };
            if profile_id.as_deref() != Some(upstream.profile_id.as_str()) {
                return Envelope::err(
                    "[dm:notification_server_changed] The notification's server is no longer active",
                );
            }
            let cookie = state
                .cookies
                .cookie_header_for_url(&upstream.profile_id, &upstream.base_url);
            let base_url = upstream.base_url.clone();
            let active_profile_id = upstream.profile_id.clone();
            let result = runtime().block_on(execute_background_mark_read(
                state,
                &base_url,
                cookie.as_deref(),
                &thread_ids,
            ));
            let (set_cookies, next_unread) = match result {
                Ok(ok) => ok,
                Err(e) => {
                    return Envelope::err(format!(
                        "[dm:notification_mark_read_failed|{e}] Background mark-read failed"
                    ))
                }
            };
            if !set_cookies.is_empty() {
                let _ = state.cookies.apply_set_cookies_for_url(
                    &active_profile_id,
                    &base_url,
                    &set_cookies,
                );
            }
            let mut effects = Vec::new();
            let still_active = state
                .gateway
                .active_upstream()
                .map(|u| u.profile_id == active_profile_id)
                .unwrap_or(false);
            if still_active {
                if let Some(unread) = next_unread {
                    *state.unread_total.lock().unwrap() = unread;
                    if state.config_snapshot().notifications.taskbar_badge {
                        effects.push(Effect::Badge { count: unread });
                    }
                }
            }
            if shell == SHELL_DESKTOP {
                effects.push(Effect::Emit {
                    name: "desktop:mail-mutated".to_string(),
                    payload: json!({ "reason": "mark-read", "threadIds": thread_ids }),
                });
            } else {
                state
                    .pending_actions
                    .lock()
                    .unwrap()
                    .push_back(PendingAction::CheckNow);
                effects.push(Effect::emit(pending_action_event(shell)));
            }
            Envelope::ok_effects(json!({ "type": "markRead" }), effects)
        }
        open_activation => {
            let (pending, open_path) = match &open_activation {
                ToastActivation::OpenThread(tid) => (
                    Some(PendingAction::OpenThread {
                        thread_id: tid.clone(),
                    }),
                    None,
                ),
                ToastActivation::OpenPendingApprovals => {
                    (Some(PendingAction::OpenPendingApprovals), None)
                }
                ToastActivation::OpenUnread => (Some(PendingAction::OpenUnread), None),
                ToastActivation::OpenPath(path) => (
                    Some(PendingAction::OpenPath { path: path.clone() }),
                    Some(path.clone()),
                ),
                _ => unreachable!(),
            };
            let value = json!({ "type": "open", "nextPath": null });
            let active_profile = state.gateway.active_upstream().map(|u| u.profile_id);
            if profile_id != active_profile {
                // Server changed since the notification was posted: wake the app only, even on
                // cold start (never deep-link into a path from another server's notification).
                return Envelope::ok(value);
            }
            // Cold start into a concrete path: ArkTS boots straight into it through
            // harmonyBootstrapUrl(nextPath); the in-app hook would drop openPath pre-login.
            if cold {
                if let Some(path) = open_path {
                    return Envelope::ok(json!({ "type": "open", "nextPath": path }));
                }
            }
            if let Some(pending) = pending {
                state.pending_actions.lock().unwrap().push_back(pending);
            }
            Envelope::ok_effects(value, vec![Effect::emit(pending_action_event(shell))])
        }
    }
}

fn cmd_ensure_gateway_alive(state: &AppState, args: &Value) -> Envelope {
    let next_path = arg_opt_str(args, "nextPath").unwrap_or_else(|| "/".to_string());
    let info = match runtime().block_on(state.gateway.ensure_alive(&next_path)) {
        Ok(info) => info,
        Err(e) => return Envelope::err(e),
    };
    if info.restarted {
        let mut cfg = state.config.lock().unwrap();
        if cfg.gateway_port != Some(info.port) {
            cfg.gateway_port = Some(info.port);
            let _ = cfg.save(&state.config_path);
        }
    }
    Envelope::ok(serde_json::to_value(info).unwrap_or(Value::Null))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadInfo {
    pub cache_path: String,
    pub filename: String,
    pub size: u64,
}

fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').to_string();
    if trimmed.is_empty() {
        "attachment.bin".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn parse_content_disposition_filename(header: &str) -> Option<String> {
    for part in header.split(';') {
        let part = part.trim();
        if let Some(rest) = part.strip_prefix("filename*=") {
            let value = rest.trim_matches('"');
            if let Some(idx) = value.find("''") {
                return Some(value[idx + 2..].to_string());
            }
            return Some(value.to_string());
        }
        if let Some(rest) = part.strip_prefix("filename=") {
            return Some(rest.trim_matches('"').to_string());
        }
    }
    None
}

/// Download an authenticated attachment through the same upstream + profile cookie jar used by
/// the gateway, storing it in `<dataDir>/downloads/`. ArkTS then saves it to the user-picked
/// `DocumentViewPicker` URI.
pub fn prepare_download(state: &AppState, raw_url: &str) -> Result<DownloadInfo, String> {
    let upstream = state
        .gateway
        .active_upstream()
        .ok_or_else(|| "[dm:gateway_no_server] No active DaMail server configured".to_string())?;
    let trimmed = raw_url.trim();
    let absolute = if let Some(rest) = trimmed.strip_prefix('/') {
        if rest.starts_with('/') {
            return Err("[dm:external_url_invalid] Attachment URL must be a local API path".into());
        }
        format!("{}/{}", upstream.base_url.trim_end_matches('/'), rest)
    } else if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let base_origin = url_origin(&upstream.base_url).unwrap_or_default();
        let target_origin = url_origin(trimmed).unwrap_or_default();
        if base_origin.is_empty() || !base_origin.eq_ignore_ascii_case(&target_origin) {
            return Err(
                "[dm:external_url_invalid] Attachment URL must target the active DaMail server"
                    .into(),
            );
        }
        trimmed.to_string()
    } else {
        return Err("[dm:external_url_invalid] Invalid attachment URL".into());
    };
    if absolute.contains("..") {
        return Err("[dm:external_url_invalid] Invalid attachment URL".into());
    }
    let cookie = state
        .cookies
        .cookie_header_for_url(&upstream.profile_id, &absolute);
    let default_name = absolute
        .split('?')
        .next()
        .unwrap_or("attachment")
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .map(|s| format!("attachment-{s}"))
        .unwrap_or_else(|| "attachment.bin".to_string());

    runtime().block_on(async {
        let mut req = state.gateway.http_client().get(&absolute);
        if let Some(cookie) = cookie {
            req = req.header("cookie", cookie);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("[dm:gateway_proxy_failed|{e}] Attachment download failed"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!(
                "[dm:attachment_download_failed|{}] Attachment download failed with HTTP {}",
                status.as_u16(),
                status.as_u16()
            ));
        }
        let header_name = resp
            .headers()
            .get("content-disposition")
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_disposition_filename);
        let filename = sanitize_filename(header_name.as_deref().unwrap_or(&default_name));
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("[dm:gateway_proxy_failed|{e}] Failed to read attachment body"))?;
        let dir = state.data_dir.join("downloads");
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("[dm:file_write_failed|{e}] Failed to create downloads directory"))?;
        let cache_path = dir.join(&filename);
        let tmp = cache_path.with_extension("tmp");
        write_secret_file_atomic(&cache_path, &tmp, &bytes)?;
        Ok(DownloadInfo {
            cache_path: cache_path.to_string_lossy().to_string(),
            filename,
            size: bytes.len() as u64,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    const TEST_KEY: &str = "0f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff0";

    fn free_port() -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.local_addr().unwrap().port()
    }

    fn test_dirs(tag: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "damail-harmony-cmd-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        let data = base.join("data");
        let assets = base.join("assets");
        for shell in [SHELL_MOBILE, SHELL_DESKTOP] {
            std::fs::create_dir_all(assets.join(shell)).unwrap();
            std::fs::write(
                assets.join(shell).join("index.html"),
                format!("<html>{shell}</html>"),
            )
            .unwrap();
        }
        std::fs::create_dir_all(assets.join("probe")).unwrap();
        std::fs::write(assets.join("probe").join("index.html"), "<html>probe</html>").unwrap();
        std::fs::create_dir_all(&data).unwrap();
        (data, assets)
    }

    fn test_state(tag: &str) -> Arc<AppState> {
        let (data, assets) = test_dirs(tag);
        AppState::new(data, assets, Some(free_port()), TEST_KEY, SHELL_MOBILE).unwrap()
    }

    #[test]
    fn asset_master_key_failure_never_falls_back_to_plaintext_or_file_key() {
        let (data, assets) = test_dirs("badkey");
        for bad in ["", "abcd", &"00".repeat(32), &"zz".repeat(32)] {
            let err = match AppState::new(data.clone(), assets.clone(), Some(free_port()), bad, SHELL_MOBILE) {
                Ok(_) => panic!("invalid asset key must fail startup"),
                Err(err) => err,
            };
            assert!(err.contains("dm:asset_key"), "unexpected error: {err}");
        }
        assert!(!data.join(".cookie-master-key").exists());
        assert!(!data.join("cookies.dat").exists());
        let _ = std::fs::remove_dir_all(data.parent().unwrap());
    }

    #[test]
    fn credentials_are_asset_key_encrypted_and_never_written_plaintext() {
        let state = test_state("enc");
        state
            .cookies
            .apply_set_cookies_for_url(
                "srv-1",
                "https://a.example/api/auth/login",
                ["dm_session=secret_a; Path=/; HttpOnly; Secure"],
            )
            .unwrap();
        let cookie_file = state.cookie_path();
        let raw = std::fs::read(&cookie_file).unwrap();
        assert!(raw.starts_with(COOKIE_MAGIC_V2));
        assert!(!String::from_utf8_lossy(&raw).contains("secret_a"));
        assert!(!state.data_dir.join(".cookie-master-key").exists());
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    #[test]
    fn config_and_cookie_origin_isolation() {
        let state = test_state("isolation");
        let saved = dispatch(
            &state,
            SHELL_MOBILE,
            "save_profile",
            &json!({"input": {"id": "srv-1", "name": "Server A", "url": "https://a.example"}}),
        );
        assert!(saved.ok, "{saved:?}");
        assert_eq!(saved.value.unwrap()["id"], "srv-1");

        state
            .cookies
            .apply_set_cookies_for_url(
                "srv-1",
                "https://a.example/api/auth/login",
                ["dm_session=secret_a; Path=/; HttpOnly; Secure"],
            )
            .unwrap();
        let cfg = state.config_snapshot();
        let hdr = resolve_probe_cookie_header(&cfg, &state.cookies, "https://a.example", Some("srv-1"));
        assert_eq!(hdr.as_deref(), Some("dm_session=secret_a"));
        // Same profile id probed at a different origin must NOT leak the cookie.
        assert!(resolve_probe_cookie_header(&cfg, &state.cookies, "https://b.example", Some("srv-1")).is_none());

        // Editing the saved URL to another origin clears the profile's stored cookies.
        let updated = dispatch(
            &state,
            SHELL_MOBILE,
            "save_profile",
            &json!({"input": {"id": "srv-1", "name": "Server B", "url": "https://b.example"}}),
        );
        assert!(updated.ok);
        assert!(state.cookies.cookie_header_for_url("srv-1", "https://a.example").is_none());

        state
            .cookies
            .apply_set_cookies_for_url(
                "srv-1",
                "https://b.example/api/auth/login",
                ["dm_session=secret_b; Path=/; HttpOnly; Secure"],
            )
            .unwrap();
        // Cookie store itself is origin-bound: origin A never receives origin B's cookie.
        assert!(state.cookies.cookie_header_for_url("srv-1", "https://a.example").is_none());
        assert_eq!(
            state.cookies.cookie_header_for_url("srv-1", "https://b.example").as_deref(),
            Some("dm_session=secret_b")
        );
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    #[test]
    fn remote_profiles_settings_and_platform_flags() {
        let state = test_state("profiles");
        let mobile_state = dispatch(&state, SHELL_MOBILE, "get_mobile_state", &json!({}));
        assert!(mobile_state.ok);
        let value = mobile_state.value.unwrap();
        assert_eq!(value["platform"], "harmony");
        assert_eq!(value["config"]["profiles"].as_array().unwrap().len(), 0);

        // LAN self-hosted http:// is accepted (cleartext warning is a frontend concern).
        let saved = dispatch(
            &state,
            SHELL_MOBILE,
            "save_profile",
            &json!({"input": {"id": "srv-lan", "name": "LAN", "url": "http://192.168.1.20:8787"}}),
        );
        assert!(saved.ok, "{saved:?}");
        assert_eq!(saved.value.unwrap()["url"], "http://192.168.1.20:8787");

        let activated = dispatch(&state, SHELL_MOBILE, "activate_server", &json!({"profileId": "srv-lan"}));
        assert!(activated.ok);
        let state_val = activated.value.unwrap();
        assert_eq!(state_val["activeServerUrl"], "http://192.168.1.20:8787");
        assert_eq!(
            state.gateway.active_upstream().map(|u| u.base_url),
            Some("http://192.168.1.20:8787".to_string())
        );

        let updated = dispatch(
            &state,
            SHELL_MOBILE,
            "update_mobile_settings",
            &json!({"input": {"locale": "en", "notifications": {"enabled": true, "soundEnabled": false, "autoCopyOtp": true}}}),
        );
        assert!(updated.ok);
        assert_eq!(updated.value.unwrap()["config"]["locale"], "en");
        assert_eq!(state.config_snapshot().notifications.sound_enabled, false);
        assert_eq!(state.config_snapshot().notifications.auto_copy_otp, true);

        let desktop = dispatch(&state, SHELL_DESKTOP, "get_desktop_state", &json!({}));
        assert!(desktop.ok);
        let d = desktop.value.unwrap();
        assert_eq!(d["platform"], "harmony");
        assert_eq!(d["standaloneSupported"], false);
        assert_eq!(d["standalone"]["runtimeAvailable"], false);
        assert!(d["standalone"]["runtimeError"]
            .as_str()
            .unwrap()
            .contains("dm:unsupported_platform"));
        assert_eq!(d["config"]["profiles"].as_array().unwrap().len(), 1);

        // Desktop-only unsupported commands fail cleanly without side effects.
        let unsupported = dispatch(&state, SHELL_DESKTOP, "standalone_start", &json!({}));
        assert!(!unsupported.ok);
        assert!(unsupported.error.unwrap().contains("dm:unsupported_platform"));
        let autostart = dispatch(&state, SHELL_DESKTOP, "set_autostart_enabled", &json!({"enabled": true}));
        assert!(!autostart.ok);

        let desktop_saved = dispatch(
            &state,
            SHELL_DESKTOP,
            "save_profile",
            &json!({"input": {"name": "Desktop B", "url": "https://b.example"}}),
        );
        assert!(desktop_saved.ok);
        let cfg_val = desktop_saved.value.unwrap();
        assert_eq!(cfg_val["profiles"].as_array().unwrap().len(), 2);
        assert_eq!(cfg_val["activeProfileId"], "srv-lan");

        let cleared = dispatch(&state, SHELL_DESKTOP, "disconnect_server", &json!({"clearSession": true}));
        assert!(cleared.ok);
        assert!(cleared.value.unwrap()["activeProfileId"].is_null());
        assert!(state.gateway.active_upstream().is_none());

        let deleted = dispatch(&state, SHELL_DESKTOP, "delete_profile", &json!({"id": "srv-lan"}));
        assert!(deleted.ok);
        assert_eq!(deleted.value.unwrap()["profiles"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    #[test]
    fn mailto_dispatch_and_pending_action_queue() {
        let state = test_state("mailto");
        let res = dispatch(
            &state,
            SHELL_MOBILE,
            "dispatch_mailto",
            &json!({"uri": "mailto:alice@example.com?subject=Hello&body=Hi%20there"}),
        );
        assert!(res.ok);
        assert_eq!(res.effects.len(), 1);
        let action = dispatch(&state, SHELL_MOBILE, "consume_pending_action", &json!({}));
        let action = action.value.unwrap();
        assert_eq!(action["type"], "mailto");
        assert_eq!(action["payload"]["to"][0], "alice@example.com");
        assert_eq!(action["payload"]["subject"], "Hello");
        assert_eq!(action["payload"]["body"], "Hi there");
        let empty = dispatch(&state, SHELL_MOBILE, "consume_pending_action", &json!({}));
        assert!(empty.value.unwrap().is_null());
        let bad = dispatch(&state, SHELL_MOBILE, "dispatch_mailto", &json!({"uri": "https://x"}));
        assert!(!bad.ok);
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    #[test]
    fn gateway_self_heal_and_probe_mode_switch_upstream() {
        let state = test_state("heal");
        dispatch(
            &state,
            SHELL_MOBILE,
            "save_profile",
            &json!({"input": {"id": "srv-1", "name": "A", "url": "http://127.0.0.1:9"}}),
        );
        dispatch(&state, SHELL_MOBILE, "activate_server", &json!({"profileId": "srv-1"}));
        assert_eq!(
            state.gateway.active_upstream().map(|u| u.profile_id),
            Some("srv-1".into())
        );

        state.enter_probe_mode().unwrap();
        assert_eq!(
            state.gateway.active_upstream().map(|u| u.profile_id),
            Some("harmony-probe".into())
        );
        state.exit_probe_mode();
        assert_eq!(
            state.gateway.active_upstream().map(|u| u.profile_id),
            Some("srv-1".into())
        );

        runtime().block_on(state.gateway.simulate_listener_drop());
        let healed = dispatch(&state, SHELL_MOBILE, "ensure_gateway_alive", &json!({"nextPath": "/mail"}));
        assert!(healed.ok);
        let info = healed.value.unwrap();
        assert_eq!(info["restarted"], true);
        assert!(info["bootstrapUrl"].as_str().unwrap().contains("__mobile_bootstrap"));
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    #[test]
    fn snapshot_processing_emits_notification_badge_and_clipboard() {
        let state = test_state("snapshot");
        dispatch(
            &state,
            SHELL_MOBILE,
            "save_profile",
            &json!({"input": {"id": "srv-1", "name": "A", "url": "http://127.0.0.1:9"}}),
        );
        dispatch(&state, SHELL_MOBILE, "activate_server", &json!({"profileId": "srv-1"}));
        let base = json!({
            "serverKey": "http://127.0.0.1:9",
            "locale": "zh-CN",
            "unreadTotal": 0,
            "pendingApprovalTotal": 0,
            "unreadItems": [],
            "pendingDrafts": [],
            "failedDrafts": [],
            "dueFollowups": [],
            "accountStatuses": [],
        });
        let first = dispatch(&state, SHELL_MOBILE, "sync_mail_snapshot", &json!({"snapshot": base}));
        assert!(first.ok);

        let with_mail = json!({
            "serverKey": "http://127.0.0.1:9",
            "locale": "zh-CN",
            "unreadTotal": 1,
            "pendingApprovalTotal": 0,
            "unreadItems": [{
                "messageId": 42,
                "threadId": "t-42",
                "copyThreadIds": [],
                "accountIds": [1],
                "accountName": "Demo",
                "accountEmail": "demo@example.com",
                "from": "Alice <alice@example.com>",
                "subject": "Your verification code is 654321",
                "snippet": "654321",
                "category": null,
                "priority": null,
                "needsReply": false,
                "risk": null,
                "aiCodes": ["654321"],
                "receivedAtMs": 1700000000000u64
            }],
            "pendingDrafts": [],
            "failedDrafts": [],
            "dueFollowups": [],
            "accountStatuses": []
        });
        let second = dispatch(&state, SHELL_MOBILE, "sync_mail_snapshot", &json!({"snapshot": with_mail}));
        assert!(second.ok, "{second:?}");
        assert!(second
            .effects
            .iter()
            .any(|e| matches!(e, Effect::Notification { .. })));
        assert!(second
            .effects
            .iter()
            .any(|e| matches!(e, Effect::Badge { count: 1 })));
        assert!(*state.unread_total.lock().unwrap() == 1);

        // Stale snapshot from another server is ignored.
        let stale = dispatch(
            &state,
            SHELL_MOBILE,
            "sync_mail_snapshot",
            &json!({"snapshot": { "serverKey": "https://other.example", "unreadTotal": 9, "pendingApprovalTotal": 0, "unreadItems": [] }}),
        );
        assert!(stale.ok);
        assert!(*state.unread_total.lock().unwrap() == 1);

        let test_notif = dispatch(
            &state,
            SHELL_MOBILE,
            "send_test_notification",
            &json!({"kind": "newMail", "locale": "zh-CN"}),
        );
        assert!(test_notif.ok);
        assert!(test_notif
            .effects
            .iter()
            .any(|e| matches!(e, Effect::Notification { .. })));
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    fn activate_test_state(tag: &str) -> Arc<AppState> {
        let state = test_state(tag);
        dispatch(
            &state,
            SHELL_MOBILE,
            "save_profile",
            &json!({"input": {"id": "srv-1", "name": "A", "url": "http://127.0.0.1:9"}}),
        );
        dispatch(&state, SHELL_MOBILE, "activate_server", &json!({"profileId": "srv-1"}));
        state
    }

    #[test]
    fn desktop_zh_test_notifications_use_harmony_copy_and_toast_buttons() {
        let state = activate_test_state("zhcopy");
        for (kind, expect_copy) in [("newMail", false), ("verification", true)] {
            let res = dispatch(
                &state,
                SHELL_DESKTOP,
                "send_test_notification",
                &json!({"kind": kind, "locale": "zh-CN"}),
            );
            assert!(res.ok, "{res:?}");
            let recorded = res.value.unwrap();
            let body = recorded["body"].as_str().unwrap();
            assert!(body.contains("\u{9e3f}\u{8499}"), "body missing 鸿蒙: {body}");
            assert!(!body.contains("Windows"), "body leaked Windows copy: {body}");
            assert!(!body.contains("macOS"), "body leaked macOS copy: {body}");

            let effects = serde_json::to_value(&res.effects).unwrap();
            let notif = effects
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["type"] == "notification")
                .cloned()
                .expect("notification effect");
            let nbody = notif["body"].as_str().unwrap();
            assert!(nbody.contains("\u{9e3f}\u{8499}"));
            assert!(!nbody.contains("Windows") && !nbody.contains("macOS"));
            assert_eq!(notif["profileId"], "srv-1");
            assert_eq!(notif["zh"], true);
            let buttons = notif["buttons"].as_array().unwrap();
            assert!(buttons.len() <= 2);
            let mark_read = buttons
                .iter()
                .find(|b| b["action"].as_str().unwrap().contains("mark-read"))
                .expect("mark-read button");
            assert_eq!(mark_read["silent"], true);
            assert_eq!(mark_read["label"], "\u{6807}\u{4e3a}\u{5df2}\u{8bfb}");
            if expect_copy {
                let copy = buttons
                    .iter()
                    .find(|b| b["action"].as_str().unwrap().starts_with("copy-otp:"))
                    .expect("copy-otp button");
                assert_eq!(copy["silent"], true);
                assert_eq!(copy["label"], "\u{590d}\u{5236}\u{9a8c}\u{8bc1}\u{7801}");
                assert_eq!(buttons.len(), 2);
            }
        }
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    #[test]
    fn otp_snapshot_notification_carries_launch_action_and_silent_buttons() {
        let state = activate_test_state("otpsnap");
        let snapshot = json!({
            "serverKey": "http://127.0.0.1:9",
            "locale": "zh-CN",
            "unreadTotal": 1,
            "pendingApprovalTotal": 0,
            "unreadItems": [{
                "messageId": 42,
                "threadId": "t-42",
                "copyThreadIds": [],
                "accountIds": [1],
                "accountName": "Demo",
                "accountEmail": "demo@example.com",
                "from": "Alice <alice@example.com>",
                "subject": "Your verification code is 654321",
                "snippet": "654321",
                "category": null,
                "priority": null,
                "needsReply": false,
                "risk": null,
                "aiCodes": ["654321"],
                "receivedAtMs": 1700000000000u64
            }],
            "pendingDrafts": [],
            "failedDrafts": [],
            "dueFollowups": [],
            "accountStatuses": []
        });
        let baseline = json!({
            "serverKey": "http://127.0.0.1:9",
            "locale": "zh-CN",
            "unreadTotal": 0,
            "pendingApprovalTotal": 0,
            "unreadItems": [],
            "pendingDrafts": [],
            "failedDrafts": [],
            "dueFollowups": [],
            "accountStatuses": []
        });
        dispatch(&state, SHELL_MOBILE, "sync_mail_snapshot", &json!({"snapshot": baseline}));
        let res = dispatch(&state, SHELL_MOBILE, "sync_mail_snapshot", &json!({"snapshot": snapshot}));
        assert!(res.ok, "{res:?}");
        let effects = serde_json::to_value(&res.effects).unwrap();
        let notif = effects
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "notification")
            .cloned()
            .expect("notification effect");
        assert_eq!(notif["action"], "open-thread:t%2D42");
        assert_eq!(notif["profileId"], "srv-1");
        assert_eq!(notif["kind"], "verificationCode");
        let buttons = notif["buttons"].as_array().unwrap();
        assert_eq!(buttons.len(), 2);
        assert_eq!(buttons[0]["label"], "\u{590d}\u{5236}\u{9a8c}\u{8bc1}\u{7801}");
        assert_eq!(buttons[1]["label"], "\u{6807}\u{4e3a}\u{5df2}\u{8bfb}");
        assert!(buttons.iter().all(|b| b["silent"] == true));
        assert!(buttons[0]["action"].as_str().unwrap().starts_with("copy-otp:"));
        assert!(buttons[1]["action"].as_str().unwrap().starts_with("mark-read:"));
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    #[test]
    fn activate_notification_copy_open_mismatch_and_cold_path() {
        let state = activate_test_state("activate");

        let copy = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "copy-otp:654321", "profileId": "srv-1"}),
        );
        assert!(copy.ok, "{copy:?}");
        assert_eq!(copy.value.unwrap()["text"], "654321");
        assert!(copy.effects.is_empty());

        let open = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "open-thread:t%2D42", "profileId": "srv-1"}),
        );
        assert!(open.ok, "{open:?}");
        assert_eq!(open.value.unwrap()["type"], "open");
        let queued = dispatch(&state, SHELL_DESKTOP, "consume_pending_action", &json!({}));
        let action = queued.value.unwrap();
        assert_eq!(action["type"], "openThread");
        assert_eq!(action["threadId"], "t-42");

        // Mismatched profile: no pending action enqueued.
        let mismatch = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "open-thread:t%2D42", "profileId": "srv-other"}),
        );
        assert!(mismatch.ok, "{mismatch:?}");
        assert!(mismatch.effects.is_empty());
        let empty = dispatch(&state, SHELL_DESKTOP, "consume_pending_action", &json!({}));
        assert!(empty.value.unwrap().is_null());

        // Mismatched profile on mark-read: error, no request, no effects.
        let mr = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "mark-read:t-1", "profileId": "srv-other"}),
        );
        assert!(!mr.ok);
        assert!(mr.error.unwrap().contains("dm:notification_server_changed"));
        assert!(mr.effects.is_empty());

        // Invalid action string rejected.
        let bad = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "bogus", "profileId": "srv-1"}),
        );
        assert!(!bad.ok);
        assert!(bad.error.unwrap().contains("dm:notification_action_invalid"));

        // Cold open-path: nextPath returned, nothing enqueued.
        let cold = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "open-path:%2Fmail", "profileId": "srv-1", "cold": true}),
        );
        assert!(cold.ok, "{cold:?}");
        let value = cold.value.unwrap();
        assert_eq!(value["type"], "open");
        assert_eq!(value["nextPath"], "/mail");
        let empty = dispatch(&state, SHELL_DESKTOP, "consume_pending_action", &json!({}));
        assert!(empty.value.unwrap().is_null());

        // Cold start from a notification of another server: wake only, never deep-link.
        let cold_mismatch = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "open-path:%2Fmail", "profileId": "srv-other", "cold": true}),
        );
        assert!(cold_mismatch.ok, "{cold_mismatch:?}");
        let value = cold_mismatch.value.unwrap();
        assert_eq!(value["type"], "open");
        assert!(value["nextPath"].is_null());
        let empty = dispatch(&state, SHELL_DESKTOP, "consume_pending_action", &json!({}));
        assert!(empty.value.unwrap().is_null());

        // Cold open-thread on the matching server: pending action queued for the first drain.
        let cold_thread = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "open-thread:t%2D42", "profileId": "srv-1", "cold": true}),
        );
        assert!(cold_thread.ok, "{cold_thread:?}");
        assert!(cold_thread.value.unwrap()["nextPath"].is_null());
        let queued = dispatch(&state, SHELL_DESKTOP, "consume_pending_action", &json!({}));
        assert_eq!(queued.value.unwrap()["type"], "openThread");

        // Warm open-path enqueues an OpenPath pending action.
        let warm = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "open-path:%2Fmail", "profileId": "srv-1"}),
        );
        assert!(warm.ok);
        assert!(warm.value.unwrap()["nextPath"].is_null());
        let queued = dispatch(&state, SHELL_DESKTOP, "consume_pending_action", &json!({}));
        assert_eq!(queued.value.unwrap()["type"], "openPath");
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }

    fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack.windows(needle.len()).position(|w| w == needle)
    }

    async fn read_one_request(stream: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = stream.read(&mut chunk).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&buf[..pos]).to_string();
                let mut content_len = 0usize;
                for line in headers.lines() {
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("content-length:") {
                        content_len = rest.trim().parse().unwrap_or(0);
                    }
                }
                if buf.len() >= pos + 4 + content_len {
                    break;
                }
            }
            if buf.len() > 1024 * 1024 {
                break;
            }
        }
        String::from_utf8_lossy(&buf).to_string()
    }

    /// Tiny HTTP upstream: records raw requests, `200 {"updated":n}` on batch, stats unread count
    /// `unread`, or `500` on everything when `fail` is set.
    fn start_mark_read_server(
        unread: u32,
        fail: bool,
    ) -> (u16, Arc<Mutex<Vec<String>>>) {
        let std_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        std_listener.set_nonblocking(true).unwrap();
        let port = std_listener.local_addr().unwrap().port();
        let log = Arc::new(Mutex::new(Vec::<String>::new()));
        let log2 = Arc::clone(&log);
        runtime().spawn(async move {
            let listener = tokio::net::TcpListener::from_std(std_listener).unwrap();
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let log3 = Arc::clone(&log2);
                runtime().spawn(async move {
                    use tokio::io::AsyncWriteExt;
                    let raw = read_one_request(&mut stream).await;
                    log3.lock().unwrap().push(raw.clone());
                    let path = raw
                        .lines()
                        .next()
                        .unwrap_or("")
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("")
                        .to_string();
                    let (status, body) = if fail {
                        (500, "{}".to_string())
                    } else if path.starts_with("/api/v1/threads/batch") {
                        (200, json!({"updated": 2}).to_string())
                    } else if path.starts_with("/api/v1/stats") {
                        (200, json!({"inboxUnreadTotal": unread}).to_string())
                    } else {
                        (200, "{}".to_string())
                    };
                    let reason = if status == 200 { "OK" } else { "Internal Server Error" };
                    let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        (port, log)
    }

    #[test]
    fn activate_notification_mark_read_round_trip_and_failure() {
        let (port, log) = start_mark_read_server(3, false);
        let base = format!("http://127.0.0.1:{port}");
        let state = test_state("markread");
        dispatch(
            &state,
            SHELL_MOBILE,
            "save_profile",
            &json!({"input": {"id": "srv-1", "name": "A", "url": base}}),
        );
        dispatch(&state, SHELL_MOBILE, "activate_server", &json!({"profileId": "srv-1"}));
        state
            .cookies
            .apply_set_cookies_for_url(
                "srv-1",
                &format!("{base}/api/auth/login"),
                ["dm_session=test-session; Path=/; HttpOnly"],
            )
            .unwrap();

        let res = dispatch(
            &state,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "mark-read:t-1", "profileId": "srv-1"}),
        );
        assert!(res.ok, "{res:?}");
        assert_eq!(res.value.unwrap()["type"], "markRead");

        let requests = log.lock().unwrap().clone();
        let batch = requests
            .iter()
            .find(|r| r.starts_with("POST /api/v1/threads/batch"))
            .expect("batch request");
        assert!(batch.to_ascii_lowercase().contains("x-damail: 1"), "{batch}");
        assert!(batch.contains("dm_session=test-session"), "{batch}");
        assert!(batch.contains("\"threadIds\":[\"t-1\"]"), "{batch}");
        assert!(batch.contains("\"action\":\"read\""), "{batch}");
        assert!(requests.iter().any(|r| r.starts_with("GET /api/v1/stats")));

        let effects = serde_json::to_value(&res.effects).unwrap();
        let arr = effects.as_array().unwrap();
        assert!(arr.iter().any(|e| e["type"] == "badge" && e["count"] == 3), "{effects}");
        let mutated = arr
            .iter()
            .find(|e| e["type"] == "emit" && e["name"] == "desktop:mail-mutated")
            .expect("mail-mutated emit");
        assert_eq!(mutated["payload"]["reason"], "mark-read");
        assert_eq!(mutated["payload"]["threadIds"], json!(["t-1"]));
        assert_eq!(*state.unread_total.lock().unwrap(), 3);

        // Non-2xx upstream: error envelope, no effects, unread untouched.
        let (bad_port, _bad_log) = start_mark_read_server(0, true);
        let bad_base = format!("http://127.0.0.1:{bad_port}");
        let state2 = test_state("markreadfail");
        dispatch(
            &state2,
            SHELL_MOBILE,
            "save_profile",
            &json!({"input": {"id": "srv-1", "name": "A", "url": bad_base}}),
        );
        dispatch(&state2, SHELL_MOBILE, "activate_server", &json!({"profileId": "srv-1"}));
        let err = dispatch(
            &state2,
            SHELL_DESKTOP,
            "activate_notification",
            &json!({"action": "mark-read:t-1", "profileId": "srv-1"}),
        );
        assert!(!err.ok);
        assert!(err.error.unwrap().contains("dm:notification_mark_read_failed"));
        assert!(err.effects.is_empty());
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
        let _ = std::fs::remove_dir_all(state2.data_dir.parent().unwrap());
    }

    #[test]
    fn external_urls_are_validated() {
        let state = test_state("urls");
        let ok = dispatch(
            &state,
            SHELL_MOBILE,
            "open_external_url",
            &json!({"url": "https://example.com/a?b=1"}),
        );
        assert!(ok.ok);
        let bad = dispatch(
            &state,
            SHELL_DESKTOP,
            "open_external_url",
            &json!({"url": "javascript:alert(1)"}),
        );
        assert!(!bad.ok);
        assert_eq!(
            validate_external_http_url("http://192.168.1.5:8080/portal").unwrap(),
            "http://192.168.1.5:8080/portal"
        );
        let _ = std::fs::remove_dir_all(state.data_dir.parent().unwrap());
    }
}
