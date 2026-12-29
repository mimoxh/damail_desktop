pub mod config;
pub mod mobile_download;
pub mod mobile_notify;
pub mod mobile_storage;

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use damail_core::cookie_jar::ProfileCookieStore;
use damail_core::gateway::{
    start_gateway, ActiveUpstream, GatewayAliveInfo, GatewayState, StaticAssetSource,
    MOBILE_DEFAULT_GATEWAY_PORT,
};
use damail_core::mailto::{parse_mailto, MailtoPayload};
use damail_core::notifications::{
    make_mobile_test_notification, MailSnapshot, NotificationSettings, NotificationTracker,
    RecentNotificationEntry, RecentOtpEntry, ServerProfile,
};
use damail_core::probe::{probe_damail_server_with_cookie, ServerProbeResult};
use damail_core::time::local_minute_of_day;
use damail_core::updates::{
    check_for_mobile_update, DesktopUpdateInfo, DESKTOP_ISSUES_URL, DESKTOP_RELEASES_URL,
    DESKTOP_REPO,
};
use damail_core::url_guard::{
    classify_navigation, normalize_server_url, url_origin, validate_external_http_url,
    NavigationDecision,
};
use serde::{Deserialize, Serialize};
use tauri::{
    ipc::CapabilityBuilder, AppHandle, Emitter, Manager, State, Url, WebviewUrl,
    WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;

use crate::config::MobileConfig;
use crate::mobile_download::download_and_open;
use crate::mobile_notify::{show_mobile_notification, write_clipboard_text};
use crate::mobile_storage::load_mobile_cookie_store;

const MOBILE_COMMANDS: &[&str] = &[
    "get_mobile_state",
    "probe_server",
    "save_profile",
    "delete_profile",
    "activate_server",
    "disconnect_server",
    "clear_active_session",
    "update_mobile_settings",
    "check_mobile_updates",
    "open_external_url",
    "copy_text",
    "sync_mail_snapshot",
    "send_test_notification",
    "consume_pending_action",
    "ensure_gateway_alive",
    "download_attachment",
    "dispatch_mailto",
    "dismiss_config_recovery_notice",
];

struct TauriAssetSource {
    app: AppHandle,
}

impl StaticAssetSource for TauriAssetSource {
    fn get(&self, path: &str) -> Option<(Vec<u8>, String)> {
        let clean = path.trim_start_matches('/');
        let key = if clean.is_empty() { "index.html" } else { clean };
        let asset = self.app.asset_resolver().get(key.to_string())?;
        Some((asset.bytes, asset.mime_type))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PendingMobileAction {
    Compose,
    Mailto { payload: MailtoPayload },
    OpenPendingApprovals,
    OpenThread { thread_id: String },
    OpenUnread,
    OpenPath { path: String },
    SwitchServer,
    CheckNow,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MobileStateResponse {
    config: MobileConfig,
    app_version: String,
    repo: String,
    issues_url: String,
    releases_url: String,
    platform: String,
    active_server_url: Option<String>,
    active_profile_name: Option<String>,
    unread_total: u32,
    pending_approval_total: u32,
    recent_codes: Vec<RecentOtpEntry>,
    recent_notifications: Vec<RecentNotificationEntry>,
    config_recovery_notice: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveProfileInput {
    id: Option<String>,
    name: String,
    url: String,
    #[serde(default)]
    note: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateMobileSettingsInput {
    notifications: Option<NotificationSettings>,
    locale: Option<String>,
}

struct MobileAppState {
    config_path: PathBuf,
    config: Mutex<MobileConfig>,
    config_recovery_notice: Mutex<Option<String>>,
    cookies: Arc<ProfileCookieStore>,
    gateway: Arc<GatewayState>,
    notifications: Mutex<NotificationTracker>,
    unread_total: Mutex<u32>,
    pending_approval_total: Mutex<u32>,
    pending_actions: Mutex<VecDeque<PendingMobileAction>>,
}

impl MobileAppState {
    fn config_snapshot(&self) -> MobileConfig {
        self.config.lock().unwrap().clone()
    }

    fn save_config_locked(&self, cfg: &MobileConfig) -> Result<(), String> {
        cfg.save(&self.config_path)
    }

    fn sync_gateway_upstream(&self, cfg: &MobileConfig) {
        let upstream = cfg.active_profile().map(|p| ActiveUpstream {
            profile_id: p.id.clone(),
            base_url: p.url.clone(),
        });
        self.gateway.set_active_upstream(upstream);
    }

    fn enqueue_action(&self, app: &AppHandle, action: PendingMobileAction) {
        self.pending_actions.lock().unwrap().push_back(action);
        let _ = app.emit("mobile:pending-action", ());
    }

    fn reset_notification_state(&self) {
        self.notifications.lock().unwrap().reset();
        *self.unread_total.lock().unwrap() = 0;
        *self.pending_approval_total.lock().unwrap() = 0;
    }

    fn build_state_response(&self) -> MobileStateResponse {
        let cfg = self.config_snapshot();
        let active_profile = cfg.active_profile().cloned();
        let tracker = self.notifications.lock().unwrap();
        let recent_codes = tracker.recent_codes();
        let recent_notifications = tracker.recent_notifications();
        drop(tracker);

        MobileStateResponse {
            active_server_url: active_profile.as_ref().map(|p| p.url.clone()),
            active_profile_name: active_profile.as_ref().map(|p| p.name.clone()),
            config: cfg,
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            repo: DESKTOP_REPO.to_string(),
            issues_url: DESKTOP_ISSUES_URL.to_string(),
            releases_url: DESKTOP_RELEASES_URL.to_string(),
            platform: current_mobile_platform().to_string(),
            unread_total: *self.unread_total.lock().unwrap(),
            pending_approval_total: *self.pending_approval_total.lock().unwrap(),
            recent_codes,
            recent_notifications,
            config_recovery_notice: self.config_recovery_notice.lock().unwrap().clone(),
        }
    }
}

fn current_mobile_platform() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "mobile"
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn generate_profile_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 8];
    rand::rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(16);
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    format!("srv-{hex}")
}

fn grant_gateway_capability(app: &AppHandle, id: &str, origin: &str) -> Result<(), String> {
    let mut builder = CapabilityBuilder::new(id)
        .local(false)
        .window("main")
        .remote(format!("{origin}/*"))
        .permission("core:default")
        .permission("core:event:allow-listen")
        .permission("core:event:allow-unlisten");
    for cmd in MOBILE_COMMANDS {
        builder = builder.permission(format!("allow-{}", cmd.replace('_', "-")));
    }
    app.add_capability(builder)
        .map_err(|e| format!("[dm:capability_failed|{e}] Failed to authorize loopback gateway"))
}

fn resolve_profile_cookie_for_probe(
    cookies: &ProfileCookieStore,
    profile_id: Option<&str>,
    normalized_url: &str,
) -> Option<String> {
    let pid = profile_id?.trim();
    if pid.is_empty() {
        return None;
    }
    cookies.cookie_header_for_url(pid, normalized_url)
}

#[tauri::command]
fn get_mobile_state(state: State<'_, MobileAppState>) -> MobileStateResponse {
    state.build_state_response()
}

#[tauri::command]
async fn probe_server(
    url: String,
    profile_id: Option<String>,
    state: State<'_, MobileAppState>,
) -> Result<ServerProbeResult, String> {
    let cookie_header = match normalize_server_url(&url) {
        Ok(normalized) => resolve_profile_cookie_for_probe(
            &state.cookies,
            profile_id.as_deref(),
            &normalized,
        ),
        Err(_) => None,
    };
    Ok(probe_damail_server_with_cookie(&url, cookie_header.as_deref()).await)
}

#[tauri::command]
fn save_profile(
    input: SaveProfileInput,
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<ServerProfile, String> {
    let normalized = normalize_server_url(&input.url)?;
    let name = {
        let trimmed = input.name.trim();
        if trimmed.is_empty() {
            Url::parse(&normalized)
                .ok()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_else(|| normalized.clone())
        } else {
            trimmed.to_string()
        }
    };

    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(generate_profile_id);

    let mut cfg = state.config.lock().unwrap();
    let prev_origin = cfg
        .profiles
        .iter()
        .find(|p| p.id == id)
        .and_then(|p| url_origin(&p.url));
    let new_origin = url_origin(&normalized);
    let origin_changed = match (&prev_origin, &new_origin) {
        (Some(a), Some(b)) => !a.eq_ignore_ascii_case(b),
        _ => false,
    };

    let existing = cfg.profiles.iter().find(|p| p.id == id).cloned();
    let profile = ServerProfile {
        id: id.clone(),
        name,
        url: normalized,
        note: input.note.trim().to_string(),
        last_connected_at: existing.as_ref().and_then(|p| p.last_connected_at.clone()),
        last_status: existing.as_ref().and_then(|p| p.last_status.clone()),
    };

    cfg.upsert_profile(profile.clone());
    state.save_config_locked(&cfg)?;

    let is_active = cfg.active_profile_id.as_deref() == Some(id.as_str());
    let cfg_clone = cfg.clone();
    drop(cfg);

    if origin_changed {
        let _ = state.cookies.clear_profile(&id);
        if is_active {
            state.reset_notification_state();
        }
    }
    if is_active {
        state.sync_gateway_upstream(&cfg_clone);
    }

    let _ = app.emit("mobile:state-changed", ());
    Ok(profile)
}

#[tauri::command]
fn delete_profile(
    profile_id: String,
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<(), String> {
    let mut cfg = state.config.lock().unwrap();
    let was_active = cfg.active_profile_id.as_deref() == Some(profile_id.as_str());
    cfg.remove_profile(&profile_id);
    state.save_config_locked(&cfg)?;
    let cfg_clone = cfg.clone();
    drop(cfg);

    let _ = state.cookies.clear_profile(&profile_id);
    if was_active {
        state.reset_notification_state();
        state.sync_gateway_upstream(&cfg_clone);
    }
    let _ = app.emit("mobile:state-changed", ());
    Ok(())
}

#[tauri::command]
fn activate_server(
    profile_id: String,
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<MobileStateResponse, String> {
    let mut cfg = state.config.lock().unwrap();
    let Some(profile) = cfg.profiles.iter_mut().find(|p| p.id == profile_id) else {
        return Err("[dm:profile_not_found] Server profile not found".into());
    };
    profile.last_connected_at = Some(now_ms().to_string());
    profile.last_status = Some("connected".into());
    let switched = cfg.active_profile_id.as_deref() != Some(profile_id.as_str());
    cfg.active_profile_id = Some(profile_id);
    state.save_config_locked(&cfg)?;
    let cfg_clone = cfg.clone();
    drop(cfg);

    if switched {
        state.reset_notification_state();
    }
    state.sync_gateway_upstream(&cfg_clone);
    let _ = app.emit("mobile:state-changed", ());
    Ok(state.build_state_response())
}

#[tauri::command]
fn disconnect_server(
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<MobileStateResponse, String> {
    let mut cfg = state.config.lock().unwrap();
    cfg.active_profile_id = None;
    state.save_config_locked(&cfg)?;
    let cfg_clone = cfg.clone();
    drop(cfg);

    state.reset_notification_state();
    state.sync_gateway_upstream(&cfg_clone);
    let _ = app.emit("mobile:state-changed", ());
    Ok(state.build_state_response())
}

#[tauri::command]
fn clear_active_session(
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<(), String> {
    let active_id = state.config.lock().unwrap().active_profile_id.clone();
    if let Some(id) = active_id {
        let _ = state.cookies.clear_profile(&id);
    }
    state.gateway.bump_upstream_generation();
    state.reset_notification_state();
    let _ = app.emit("mobile:state-changed", ());
    Ok(())
}

#[tauri::command]
fn update_mobile_settings(
    input: UpdateMobileSettingsInput,
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<MobileStateResponse, String> {
    let mut cfg = state.config.lock().unwrap();
    if let Some(notifs) = input.notifications {
        cfg.notifications = notifs;
    }
    if let Some(locale) = input.locale {
        let trimmed = locale.trim();
        if !trimmed.is_empty() {
            cfg.locale = Some(trimmed.to_string());
        }
    }
    state.save_config_locked(&cfg)?;
    drop(cfg);

    let _ = app.emit("mobile:state-changed", ());
    Ok(state.build_state_response())
}

#[tauri::command]
async fn check_mobile_updates() -> DesktopUpdateInfo {
    check_for_mobile_update(env!("CARGO_PKG_VERSION")).await
}

#[tauri::command]
fn open_external_url(url: String, app: AppHandle) -> Result<(), String> {
    let safe_url = validate_external_http_url(&url)?;
    app.opener()
        .open_url(safe_url, None::<&str>)
        .map_err(|e| format!("[dm:browser_open_failed|{e}] Unable to open system browser"))
}

#[tauri::command]
fn copy_text(text: String, app: AppHandle) -> Result<(), String> {
    write_clipboard_text(&app, &text)
}

#[tauri::command]
fn sync_mail_snapshot(
    snapshot: MailSnapshot,
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<(), String> {
    let cfg = state.config_snapshot();
    let active_url = cfg.active_profile().map(|p| p.url.as_str());
    if active_url != Some(snapshot.server_key.as_str()) {
        return Ok(());
    }

    *state.unread_total.lock().unwrap() = snapshot.unread_total;
    *state.pending_approval_total.lock().unwrap() = snapshot.pending_approval_total;

    let outcome = {
        let mut tracker = state.notifications.lock().unwrap();
        tracker.process_snapshot(&snapshot, &cfg.notifications, now_ms(), local_minute_of_day())
    };

    if let Some(code) = outcome.auto_copy_code {
        let _ = write_clipboard_text(&app, &code);
    }

    for notif in &outcome.notifications {
        let _ = show_mobile_notification(&app, notif, cfg.notifications.sound_enabled);
    }

    Ok(())
}

#[tauri::command]
fn send_test_notification(
    kind: String,
    locale: Option<String>,
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<(), String> {
    let cfg = state.config_snapshot();
    let effective_locale = locale.or(cfg.locale.clone());
    let notif = make_mobile_test_notification(&kind, effective_locale.as_deref());
    show_mobile_notification(&app, &notif, cfg.notifications.sound_enabled)
}

#[tauri::command]
fn consume_pending_action(state: State<'_, MobileAppState>) -> Option<PendingMobileAction> {
    state.pending_actions.lock().unwrap().pop_front()
}

#[tauri::command]
async fn ensure_gateway_alive(
    next_path: Option<String>,
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<GatewayAliveInfo, String> {
    let path = next_path.as_deref().unwrap_or("/");
    let info = state.gateway.ensure_alive(path).await?;
    if info.restarted {
        let cap_id = format!("mobile-gateway-{}", info.port);
        let _ = grant_gateway_capability(&app, &cap_id, &info.url);

        let mut cfg = state.config.lock().unwrap();
        if cfg.gateway_port != Some(info.port) {
            cfg.gateway_port = Some(info.port);
            let _ = state.save_config_locked(&cfg);
        }
    }
    Ok(info)
}

#[tauri::command]
async fn download_attachment(
    url: String,
    app: AppHandle,
    state: State<'_, MobileAppState>,
) -> Result<String, String> {
    let Some(upstream) = state.gateway.active_upstream() else {
        return Err("[dm:gateway_no_server] No active DaMail server configured".into());
    };
    download_and_open(
        &app,
        &state.gateway,
        state.gateway.http_client(),
        &state.cookies,
        &upstream,
        &url,
    )
    .await
}

#[tauri::command]
fn dispatch_mailto(uri: String, app: AppHandle, state: State<'_, MobileAppState>) -> Result<(), String> {
    let Some(payload) = parse_mailto(&uri) else {
        return Err("[dm:mailto_invalid] Invalid mailto link".into());
    };
    state.enqueue_action(&app, PendingMobileAction::Mailto { payload });
    Ok(())
}

#[tauri::command]
fn dismiss_config_recovery_notice(state: State<'_, MobileAppState>) {
    *state.config_recovery_notice.lock().unwrap() = None;
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let data_dir = std::env::var_os("DAMAIL_MOBILE_DATA_DIR")
                .map(PathBuf::from)
                .or_else(|| app.path().app_data_dir().ok())
                .unwrap_or_else(|| PathBuf::from("."));
            let _ = std::fs::create_dir_all(&data_dir);

            let config_path = data_dir.join("mobile-config.json");
            let (mut cfg, recovery_notice) = MobileConfig::load_with_recovery(&config_path);
            let cookies = Arc::new(load_mobile_cookie_store(&data_dir));

            let dev_origin = if cfg!(debug_assertions) && cfg!(desktop) {
                Some("http://127.0.0.1:1422".to_string())
            } else {
                None
            };

            let assets = Arc::new(TauriAssetSource {
                app: app.handle().clone(),
            });
            let preferred_port = cfg.gateway_port.or(Some(MOBILE_DEFAULT_GATEWAY_PORT));
            let gateway = tauri::async_runtime::block_on(start_gateway(
                Arc::clone(&cookies),
                assets,
                dev_origin,
                preferred_port,
            ))
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            if cfg.gateway_port != Some(gateway.port()) {
                cfg.gateway_port = Some(gateway.port());
                let _ = cfg.save(&config_path);
            }

            if let Some(active) = cfg.active_profile() {
                gateway.set_active_upstream(Some(ActiveUpstream {
                    profile_id: active.id.clone(),
                    base_url: active.url.clone(),
                }));
            }

            let gateway_origin = gateway.origin();
            let bootstrap_url = Url::parse(&gateway.mobile_bootstrap_url("/"))
                .expect("valid loopback gateway bootstrap URL");

            grant_gateway_capability(app.handle(), "mobile-gateway", &gateway_origin)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            app.manage(MobileAppState {
                config_path,
                config: Mutex::new(cfg),
                config_recovery_notice: Mutex::new(recovery_notice),
                cookies: Arc::clone(&cookies),
                gateway: Arc::clone(&gateway),
                notifications: Mutex::new(NotificationTracker::default()),
                unread_total: Mutex::new(0),
                pending_approval_total: Mutex::new(0),
                pending_actions: Mutex::new(VecDeque::new()),
            });

            let nav_app = app.handle().clone();
            let nav_gateway = Arc::clone(&gateway);
            let nav_cookies = Arc::clone(&cookies);

            #[allow(unused_mut)]
            let mut win_builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(bootstrap_url))
                    .on_navigation(move |target| {
                        let current_origin = nav_gateway.origin();
                        match classify_navigation(target, &current_origin, false) {
                            NavigationDecision::AllowInWebview => true,
                            NavigationDecision::DownloadInWebview(dl_url) => {
                                let app_clone = nav_app.clone();
                                let gw_clone = Arc::clone(&nav_gateway);
                                let cookies_clone = Arc::clone(&nav_cookies);
                                tauri::async_runtime::spawn(async move {
                                    if let Some(upstream) = gw_clone.active_upstream() {
                                        let _ = download_and_open(
                                            &app_clone,
                                            &gw_clone,
                                            gw_clone.http_client(),
                                            &cookies_clone,
                                            &upstream,
                                            &dl_url,
                                        )
                                        .await;
                                    }
                                });
                                false
                            }
                            NavigationDecision::OpenSameOriginPopup(url_str) => {
                                // On mobile, same-origin OAuth popups open cleanly in the system browser
                                let _ = nav_app.opener().open_url(url_str, None::<&str>);
                                false
                            }
                            NavigationDecision::OpenExternal(ext_url) => {
                                if let Ok(safe) = validate_external_http_url(&ext_url) {
                                    let _ = nav_app.opener().open_url(safe, None::<&str>);
                                }
                                false
                            }
                            NavigationDecision::HandleMailto(uri) => {
                                if let Some(payload) = parse_mailto(&uri) {
                                    if let Some(state) = nav_app.try_state::<MobileAppState>() {
                                        state.enqueue_action(
                                            &nav_app,
                                            PendingMobileAction::Mailto { payload },
                                        );
                                    }
                                }
                                false
                            }
                            NavigationDecision::BlockDangerous(_) => false,
                        }
                    });

            #[cfg(desktop)]
            {
                win_builder = win_builder.title("DaMail Mobile").inner_size(390.0, 844.0);
            }

            win_builder.build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_mobile_state,
            probe_server,
            save_profile,
            delete_profile,
            activate_server,
            disconnect_server,
            clear_active_session,
            update_mobile_settings,
            check_mobile_updates,
            open_external_url,
            copy_text,
            sync_mail_snapshot,
            send_test_notification,
            consume_pending_action,
            ensure_gateway_alive,
            download_attachment,
            dispatch_mailto,
            dismiss_config_recovery_notice,
        ])
        .run(tauri::generate_context!())
        .expect("error while running DaMail Mobile");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use tempfile::tempdir;

    #[test]
    fn mobile_commands_stay_in_exact_sync_with_build_rs() {
        let build_rs = include_str!("../build.rs");
        let mut from_build = BTreeSet::new();
        for line in build_rs.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('"') && trimmed.ends_with("\",") {
                let cmd = &trimmed[1..trimmed.len() - 2];
                from_build.insert(cmd.to_string());
            }
        }
        let from_lib: BTreeSet<String> = MOBILE_COMMANDS.iter().map(|s| (*s).to_string()).collect();
        assert_eq!(from_build, from_lib, "build.rs COMMANDS and lib.rs MOBILE_COMMANDS must match");
    }

    #[test]
    fn probe_with_changed_origin_never_leaks_previous_profile_cookie() {
        let dir = tempdir().unwrap();
        let cookies = load_mobile_cookie_store(dir.path());
        cookies
            .apply_set_cookies_for_url(
                "srv-1",
                "https://server-a.example/api/auth/login",
                ["dm_session=secret_a; Path=/; HttpOnly; Secure; Max-Age=3600"],
            )
            .unwrap();

        // Same origin gets cookie
        assert_eq!(
            resolve_profile_cookie_for_probe(
                &cookies,
                Some("srv-1"),
                "https://server-a.example"
            )
            .as_deref(),
            Some("dm_session=secret_a")
        );

        // Edited profile pointing to Server B MUST NOT receive Server A's dm_session!
        assert!(resolve_profile_cookie_for_probe(
            &cookies,
            Some("srv-1"),
            "https://server-b.example"
        )
        .is_none());
    }

    #[test]
    fn mobile_state_json_fields_match_camel_case_contract() {
        let resp = MobileStateResponse {
            config: MobileConfig::default(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            repo: DESKTOP_REPO.into(),
            issues_url: DESKTOP_ISSUES_URL.into(),
            releases_url: DESKTOP_RELEASES_URL.into(),
            platform: "android".into(),
            active_server_url: None,
            active_profile_name: None,
            unread_total: 0,
            pending_approval_total: 0,
            recent_codes: vec![],
            recent_notifications: vec![],
            config_recovery_notice: None,
        };
        let v = serde_json::to_value(&resp).unwrap();
        for key in [
            "config",
            "appVersion",
            "repo",
            "issuesUrl",
            "releasesUrl",
            "platform",
            "activeServerUrl",
            "activeProfileName",
            "unreadTotal",
            "pendingApprovalTotal",
        ] {
            assert!(v.get(key).is_some(), "missing camelCase field: {key}");
        }
        assert_eq!(v["repo"], "mimoxh/damail_desktop");
        assert!(v["issuesUrl"].as_str().unwrap().contains("mimoxh/damail_desktop"));
    }
}
