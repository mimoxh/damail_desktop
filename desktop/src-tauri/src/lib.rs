pub mod cli;
pub mod config;
pub mod cookie_jar;
pub mod gateway;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod mailto;
pub mod notifications;
pub mod probe;
pub mod standalone;
pub mod tray_icon;
pub mod updates;
pub mod url_guard;
pub mod win;
pub mod window_state;

use std::collections::VecDeque;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{
    ipc::CapabilityBuilder,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, Url, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use cli::parse_cli_args;
use config::{
    is_zh_locale, validate_local_data_dir, CloseBehavior, ConnectionMode, DesktopConfig,
    NotificationSettings, ServerProfile, ShortcutSettings, WindowBounds,
};
use cookie_jar::{load_desktop_store, ProfileCookieStore};
use gateway::{start_gateway, ActiveUpstream, GatewayState, TauriAssetSource};
use mailto::{parse_mailto, MailtoPayload};
use notifications::{
    build_toast_payload_for_notification, make_test_notification, parse_toast_activation,
    MailSnapshot, NotificationKind, NotificationTracker, OutgoingNotification,
    RecentNotificationEntry, RecentOtpEntry, ToastActivation,
};
use probe::{probe_damail_server_with_cookie, ServerProbeResult};
use standalone::{
    validate_standalone_port, StandaloneInfo, StandaloneManager, StandaloneStatus,
    STANDALONE_PROFILE_ID, STANDALONE_SUPPORTED, STANDALONE_UNSUPPORTED_ERR,
};
use tray_icon::{build_tray_image, TrayBadgeState};
use updates::{
    check_for_desktop_update, DesktopUpdateInfo, DESKTOP_ISSUES_URL, DESKTOP_RELEASES_URL,
    DESKTOP_REPO, UPSTREAM_REPO_URL,
};
use url_guard::{
    canonical_origin, classify_navigation, is_gateway_origin, is_oauth_start_path,
    is_safe_popup_navigation, normalize_server_url, url_origin, NavigationDecision,
};
use window_state::{
    sanitize_window_bounds, should_reveal_on_second_instance, MonitorRect, DEFAULT_HEIGHT,
    DEFAULT_WIDTH, MIN_HEIGHT, MIN_WIDTH,
};

const APP_TITLE: &str = "DaMail Desktop";
const APP_IDENTIFIER: &str = "app.damail.desktop.community";
const EMBEDDED_ICON_PNG: &[u8] = include_bytes!("../icons/icon.png");
static POPUP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Pending desktop action dispatched from tray, WinRT toast click, or `mailto:` URI into the SPA.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PendingDesktopAction {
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
struct DesktopStateResponse {
    config: DesktopConfig,
    desktop_version: String,
    desktop_repo: String,
    desktop_issues_url: String,
    desktop_releases_url: String,
    upstream_repo_url: String,
    platform: String,
    standalone_supported: bool,
    shortcut_error: Option<String>,
    recent_codes: Vec<RecentOtpEntry>,
    recent_notifications: Vec<RecentNotificationEntry>,
    unread_total: u32,
    pending_approval_total: u32,
    autostart_actual: bool,
    active_server_url: Option<String>,
    active_profile_name: Option<String>,
    standalone: StandaloneInfo,
    config_recovery_notice: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowStatePayload {
    maximized: bool,
    focused: bool,
    fullscreen: bool,
}

fn current_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        std::env::consts::OS
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileInput {
    id: Option<String>,
    name: String,
    url: String,
    #[serde(default)]
    note: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivateServerInput {
    profile_id: Option<String>,
    name: Option<String>,
    url: String,
    #[serde(default)]
    note: String,
    /// When true, clears this profile's saved DPAPI session cookie first (used by "Switch account").
    #[serde(default)]
    clear_session: bool,
    /// When switching from Standalone to Remote, stop the local engine to free RAM (defaults to true).
    #[serde(default)]
    stop_standalone: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettingsPatch {
    close_behavior: Option<CloseBehavior>,
    start_minimized: Option<bool>,
    notifications: Option<NotificationSettings>,
    shortcuts: Option<ShortcutSettings>,
    locale: Option<String>,
}

struct TrayHandles {
    status_item: MenuItem<tauri::Wry>,
    show_item: MenuItem<tauri::Wry>,
    compose_item: MenuItem<tauri::Wry>,
    check_item: MenuItem<tauri::Wry>,
    approvals_item: MenuItem<tauri::Wry>,
    dnd_item: CheckMenuItem<tauri::Wry>,
    servers_submenu: Submenu<tauri::Wry>,
    notifications_item: MenuItem<tauri::Wry>,
    connection_item: MenuItem<tauri::Wry>,
    settings_item: MenuItem<tauri::Wry>,
    about_item: MenuItem<tauri::Wry>,
    quit_item: MenuItem<tauri::Wry>,
}

struct TrayStrings {
    status_ready: &'static str,
    show: &'static str,
    compose: &'static str,
    check_now: &'static str,
    approvals: &'static str,
    toggle_dnd: &'static str,
    switch_server: &'static str,
    no_saved_servers: &'static str,
    notifications: &'static str,
    connection: &'static str,
    settings: &'static str,
    about: &'static str,
    quit: &'static str,
}

fn tray_strings(zh: bool) -> TrayStrings {
    if zh {
        TrayStrings {
            status_ready: "状态：准备就绪",
            show: "打开主窗口",
            compose: "写新邮件",
            check_now: "立即检查动态",
            approvals: "待审批发信",
            toggle_dnd: "免打扰模式",
            switch_server: "切换服务器",
            no_saved_servers: "暂无已保存服务器",
            notifications: "桌面通知...",
            connection: "服务连接...",
            settings: "桌面设置...",
            about: "关于 DaMail Desktop",
            quit: "退出 DaMail Desktop",
        }
    } else {
        TrayStrings {
            status_ready: "Status: Ready",
            show: "Open DaMail",
            compose: "New Message",
            check_now: "Check Now",
            approvals: "Pending Approvals",
            toggle_dnd: "Do Not Disturb",
            switch_server: "Switch Server",
            no_saved_servers: "No Saved Servers",
            notifications: "Desktop Notifications...",
            connection: "Server Connection...",
            settings: "Desktop Settings...",
            about: "About DaMail Desktop",
            quit: "Quit DaMail Desktop",
        }
    }
}

struct AppState {
    config: Mutex<DesktopConfig>,
    config_path: PathBuf,
    oauth_cleanup_ledger_path: PathBuf,
    webview_data_dir: PathBuf,
    config_recovery_notice: Mutex<Option<String>>,
    gateway: Arc<GatewayState>,
    cookies: Arc<ProfileCookieStore>,
    standalone: Arc<StandaloneManager>,
    /// Ephemeral runtime-only server URL override (used ONLY under `smoke-test` feature; never persisted).
    runtime_server_override: Mutex<Option<String>>,
    shortcut_error: Mutex<Option<String>>,
    tracker: Mutex<NotificationTracker>,
    pending_actions: Mutex<VecDeque<PendingDesktopAction>>,
    unread_total: Mutex<u32>,
    pending_approval_total: Mutex<u32>,
    tray_handles: Mutex<Option<TrayHandles>>,
    pending_window_bounds: Mutex<Option<WindowBounds>>,
    bounds_save_gen: AtomicU64,
    restore_maximized_on_reveal: AtomicBool,
    quitting: AtomicBool,
}

impl AppState {
    fn config(&self) -> DesktopConfig {
        self.config.lock().unwrap().clone()
    }

    fn active_server_url(&self) -> Option<String> {
        if let Some(ephemeral) = self.runtime_server_override.lock().unwrap().clone() {
            return Some(ephemeral);
        }
        let cfg = self.config();
        match cfg.mode {
            ConnectionMode::Standalone => self.standalone.running_base_url(),
            ConnectionMode::Remote => cfg.active_profile().map(|p| p.url.clone()),
        }
    }

    /// Transactionally mutate & persist `DesktopConfig`. If writing to disk fails,
    /// in-memory config remains unmodified so memory and disk never diverge.
    fn update_config(&self, f: impl FnOnce(&mut DesktopConfig)) -> Result<DesktopConfig, String> {
        let mut guard = self.config.lock().unwrap();
        let mut candidate = guard.clone();
        f(&mut candidate);
        candidate.save(&self.config_path)?;
        *guard = candidate.clone();
        Ok(candidate)
    }

    fn sync_gateway_upstream(&self) {
        if let Some(ephemeral) = self.runtime_server_override.lock().unwrap().clone() {
            self.gateway.set_active_upstream(Some(ActiveUpstream {
                profile_id: "__ephemeral__".into(),
                base_url: ephemeral,
            }));
            return;
        }
        let cfg = self.config();
        match cfg.mode {
            ConnectionMode::Standalone => {
                if let Some(base_url) = self.standalone.running_base_url() {
                    self.gateway.set_active_upstream(Some(ActiveUpstream {
                        profile_id: STANDALONE_PROFILE_ID.into(),
                        base_url,
                    }));
                    return;
                }
            }
            ConnectionMode::Remote => {
                if let Some(profile) = cfg.active_profile() {
                    self.gateway.set_active_upstream(Some(ActiveUpstream {
                        profile_id: profile.id.clone(),
                        base_url: profile.url.clone(),
                    }));
                    return;
                }
            }
        }
        self.gateway.set_active_upstream(None);
    }

    fn enqueue_action(&self, action: PendingDesktopAction) {
        let mut q = self.pending_actions.lock().unwrap();
        if q.len() >= 16 {
            q.pop_front();
        }
        q.push_back(action);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn iso_now_approx() -> String {
    format!("ts:{}", now_ms() / 1000)
}

fn app_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Strictly verify caller is the main window running on our authenticated local loopback gateway origin.
fn ensure_main_gateway_origin(window: &WebviewWindow, state: &AppState) -> Result<(), String> {
    if window.label() != "main" {
        return Err(
            "[dm:security_restricted_window] Restricted popup windows cannot invoke desktop commands"
                .into(),
        );
    }
    let current = window
        .url()
        .map_err(|_| "[dm:security_origin_unverified] Unable to verify caller window origin".to_string())?;
    let expected = state.gateway.origin();
    if is_gateway_origin(&current, &expected) {
        Ok(())
    } else {
        Err(
            "[dm:security_origin_mismatch] Caller origin does not match local desktop gateway"
                .into(),
        )
    }
}

/// Strictly verify that an incoming `MailSnapshot.server_key` matches the currently active server URL (`m-11`).
/// Discards delayed cross-server snapshots emitted right around a server switch or disconnect.
pub fn snapshot_matches_active_server(
    snapshot_server_key: &str,
    active_server_url: Option<&str>,
) -> bool {
    let Some(active_raw) = active_server_url else {
        return false;
    };
    let snap_trim = snapshot_server_key.trim();
    let active_trim = active_raw.trim();
    if snap_trim.is_empty() || active_trim.is_empty() {
        return false;
    }
    let snap_norm = normalize_server_url(snap_trim)
        .unwrap_or_else(|_| snap_trim.trim_end_matches('/').to_string());
    let active_norm = normalize_server_url(active_trim)
        .unwrap_or_else(|_| active_trim.trim_end_matches('/').to_string());
    snap_norm.eq_ignore_ascii_case(&active_norm)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingOAuthCookieEntry {
    domain: String,
    name: String,
    path: String,
}

fn load_oauth_cleanup_ledger(path: &PathBuf) -> Vec<PendingOAuthCookieEntry> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_oauth_cleanup_ledger(path: &PathBuf, entries: &[PendingOAuthCookieEntry]) {
    if entries.is_empty() {
        let _ = std::fs::remove_file(path);
        return;
    }
    if let Ok(json) = serde_json::to_vec(entries) {
        let tmp = path.with_extension("json.tmp");
        let _ = win::write_file_atomic(path, &tmp, &json);
    }
}

fn record_oauth_cleanup_targets(path: &PathBuf, domain: &str, specs: &[(String, String)]) {
    if domain.trim().is_empty() || specs.is_empty() {
        return;
    }
    let mut entries = load_oauth_cleanup_ledger(path);
    for (name, cookie_path) in specs {
        let already = entries.iter().any(|e| {
            e.domain.eq_ignore_ascii_case(domain) && e.name == *name && e.path == *cookie_path
        });
        if !already {
            entries.push(PendingOAuthCookieEntry {
                domain: domain.to_string(),
                name: name.clone(),
                path: cookie_path.clone(),
            });
        }
    }
    save_oauth_cleanup_ledger(path, &entries);
}

fn clear_oauth_cleanup_targets_for_domain(path: &PathBuf, domain: &str) {
    let mut entries = load_oauth_cleanup_ledger(path);
    let before = entries.len();
    entries.retain(|e| !e.domain.eq_ignore_ascii_case(domain));
    if entries.len() != before {
        save_oauth_cleanup_ledger(path, &entries);
    }
}

/// RAII cleanup guard for temporarily seeded OAuth cookies (`m-4`):
/// clears cookies via the live `main` WebView2 CookieManager on explicit completion,
/// popup close/destroy, OR unwind/drop, and removes the crash-recovery ledger entry.
struct OAuthCookieCleanupGuard {
    app: AppHandle,
    ledger_path: PathBuf,
    domain: String,
    cookies: Vec<(String, String)>,
    cleaned: AtomicBool,
}

impl OAuthCookieCleanupGuard {
    fn new(
        app: AppHandle,
        ledger_path: PathBuf,
        domain: String,
        cookies: Vec<(String, String)>,
    ) -> Self {
        record_oauth_cleanup_targets(&ledger_path, &domain, &cookies);
        Self {
            app,
            ledger_path,
            domain,
            cookies,
            cleaned: AtomicBool::new(false),
        }
    }

    fn cleanup_now(&self) {
        if self.cleaned.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(main_win) = self.app.get_webview_window("main") {
            win::clear_webview_cookies_for_domain(
                &main_win,
                self.domain.clone(),
                self.cookies.clone(),
            );
        }
        clear_oauth_cleanup_targets_for_domain(&self.ledger_path, &self.domain);
    }
}

impl Drop for OAuthCookieCleanupGuard {
    fn drop(&mut self) {
        self.cleanup_now();
    }
}

fn refresh_taskbar_overlay_badge(app: &AppHandle, force: bool) {
    let state = app.state::<AppState>();
    let unread = *state.unread_total.lock().unwrap();
    let pending = *state.pending_approval_total.lock().unwrap();
    let cfg = state.config();
    let zh = is_zh_locale(cfg.locale.as_deref());
    let badge_enabled = cfg.notifications.taskbar_badge && state.active_server_url().is_some();
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = window.hwnd() {
            win::set_taskbar_overlay_badge(
                hwnd.0 as isize,
                badge_enabled,
                unread,
                pending,
                force,
                zh,
            );
        }
        #[cfg(target_os = "macos")]
        {
            let _ = (force, zh);
            let label = macos::format_dock_badge_label(badge_enabled, unread, pending);
            let _ = window.set_badge_label(label);
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        let _ = (window, badge_enabled, unread, pending, force, zh);
    }
}

fn reveal_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let should_restore_max = app
            .state::<AppState>()
            .restore_maximized_on_reveal
            .swap(false, Ordering::SeqCst);
        let _ = window.unminimize();
        let _ = window.show();
        if should_restore_max {
            let _ = window.maximize();
            #[cfg(target_os = "windows")]
            if let Ok(hwnd) = window.hwnd() {
                win::apply_win11_dwm_corners(hwnd.0 as isize, true);
            }
        }
        let _ = window.set_focus();
        // `window.hide()` destroys the Windows taskbar button; re-apply overlay icon after show.
        refresh_taskbar_overlay_badge(app, true);
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        let focused = window.is_focused().unwrap_or(false);
        if visible && !minimized && focused {
            flush_window_bounds_now(app);
            win::invalidate_taskbar_overlay_cache();
            let _ = window.hide();
        } else {
            reveal_main_window(app);
        }
    }
}

fn dispatch_action(app: &AppHandle, action: PendingDesktopAction) {
    let state = app.state::<AppState>();
    state.enqueue_action(action);
    let _ = app.emit("desktop:pending-action", ());
}

fn handle_mailto_uri(app: &AppHandle, uri: &str) {
    let Some(payload) = parse_mailto(uri) else {
        return;
    };
    reveal_main_window(app);
    dispatch_action(app, PendingDesktopAction::Mailto { payload });
}

/// Spawn a zero-capability restricted popup `WebviewWindow` (`popup-<id>`) for:
/// 1. OAuth flow (`/api/oauth/:provider/start`): seeds the active profile's DPAPI `dm_session`
///    cookie into WebView2 for the remote DaMail server, opens `<remote>/api/oauth/:provider/start`,
///    and intercepts the final `<remote>/oauth/result?...` redirect back into the local loopback
///    gateway `/oauth/result?...` so `BroadcastChannel('damail.oauth')` stays same-origin with `main`!
/// 2. Same-origin inline previews (`?inline=1`): opens cleanly on the loopback gateway origin.
fn open_restricted_popup(app: &AppHandle, target_url: &Url) {
    let state = app.state::<AppState>();
    let gw_origin = state.gateway.origin();

    if is_oauth_start_path(target_url) {
        let Some(upstream) = state.gateway.active_upstream() else {
            return;
        };
        let pq = target_url
            .path()
            .to_string()
            + &target_url
                .query()
                .map(|q| format!("?{q}"))
                .unwrap_or_default();
        let remote_start_str = format!("{}{}", upstream.base_url.trim_end_matches('/'), pq);
        let Ok(remote_start_url) = Url::parse(&remote_start_str) else {
            return;
        };
        let remote_origin = canonical_origin(&remote_start_url).unwrap_or_default();
        let remote_host = remote_start_url.host_str().unwrap_or("").to_string();
        let profile_cookies = state
            .cookies
            .cookies_for_url(&upstream.profile_id, remote_start_url.as_str());
        let cleanup_specs: Vec<(String, String)> = profile_cookies
            .iter()
            .map(|c| (c.name.clone(), c.path.clone()))
            .collect();

        let id = POPUP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let label = format!("popup-{id}");
        let cleanup_guard = Arc::new(OAuthCookieCleanupGuard::new(
            app.clone(),
            state.oauth_cleanup_ledger_path.clone(),
            remote_host.clone(),
            cleanup_specs,
        ));
        let gw_for_nav = Arc::clone(&state.gateway);
        let gw_origin_for_nav = gw_origin.clone();
        let app_for_nav = app.clone();
        let app_for_new = app.clone();
        let label_for_nav = label.clone();
        let cleanup_for_nav = Arc::clone(&cleanup_guard);
        let cleanup_for_event = Arc::clone(&cleanup_guard);

        // Start on about:blank -> seed remote dm_session cookie & navigate atomically in with_webview
        if let Ok(popup) = WebviewWindowBuilder::new(
            app,
            label,
            WebviewUrl::External(Url::parse("about:blank").unwrap()),
        )
        .data_directory(state.webview_data_dir.clone())
        .title("DaMail · OAuth")
        .inner_size(640.0, 740.0)
        .min_inner_size(460.0, 520.0)
        .center()
        .on_navigation(move |nav_url| {
            if !is_safe_popup_navigation(nav_url) {
                return false;
            }
            // 1. When OAuth finishes on remote `/oauth/result?...`, clean up seeded remote
            //    cookies and bounce back to local loopback gateway so `OAuthResultPage`
            //    shares `BroadcastChannel('damail.oauth')` with `main`.
            if !remote_origin.is_empty()
                && canonical_origin(nav_url)
                    .map(|o| o.eq_ignore_ascii_case(&remote_origin))
                    .unwrap_or(false)
                && nav_url.path() == "/oauth/result"
            {
                let next = format!(
                    "/oauth/result{}",
                    nav_url
                        .query()
                        .map(|q| format!("?{q}"))
                        .unwrap_or_default()
                );
                let boot = gw_for_nav.bootstrap_url(&next);
                cleanup_for_nav.cleanup_now();
                if let (Some(win), Ok(boot_url)) = (
                    app_for_nav.get_webview_window(&label_for_nav),
                    Url::parse(&boot),
                ) {
                    let _ = win.navigate(boot_url);
                }
                return false;
            }
            // 2. If user clicks "Go to Accounts" (or any other local app route) inside the
            //    zero-capability OAuth popup, hand off navigation to `main` and close popup.
            if is_gateway_origin(nav_url, &gw_origin_for_nav)
                && nav_url.path() != "/oauth/result"
                && nav_url.path() != "/__desktop_bootstrap"
            {
                let target_path = format!(
                    "{}{}",
                    nav_url.path(),
                    nav_url
                        .query()
                        .map(|q| format!("?{q}"))
                        .unwrap_or_default()
                );
                reveal_main_window(&app_for_nav);
                dispatch_action(
                    &app_for_nav,
                    PendingDesktopAction::OpenPath { path: target_path },
                );
                cleanup_for_nav.cleanup_now();
                if let Some(win) = app_for_nav.get_webview_window(&label_for_nav) {
                    let _ = win.close();
                }
                return false;
            }
            true
        })
        .on_new_window(move |new_url, _features| {
            if matches!(new_url.scheme(), "http" | "https") {
                let _ = win::open_external_browser(new_url.as_str());
            } else if new_url.scheme() == "mailto" {
                handle_mailto_uri(&app_for_new, new_url.as_str());
            }
            NewWindowResponse::Deny
        })
        .build()
        {
            popup.on_window_event(move |event| {
                if matches!(
                    event,
                    WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                ) {
                    cleanup_for_event.cleanup_now();
                }
            });
            win::seed_webview_cookies_and_navigate(
                &popup,
                remote_host,
                profile_cookies,
                remote_start_url.to_string(),
            );
        } else {
            cleanup_guard.cleanup_now();
        }
        return;
    }

    // Regular same-origin inline preview (e.g. `?inline=1` PDF / image)
    if !is_safe_popup_navigation(target_url) {
        return;
    }
    let id = POPUP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let label = format!("popup-{id}");
    let app_handle = app.clone();
    let _ = WebviewWindowBuilder::new(app, label, WebviewUrl::External(target_url.clone()))
        .data_directory(state.webview_data_dir.clone())
        .title("DaMail")
        .inner_size(960.0, 740.0)
        .min_inner_size(480.0, 480.0)
        .center()
        .on_navigation(move |nav_url| {
            is_safe_popup_navigation(nav_url)
                && (is_gateway_origin(nav_url, &gw_origin) || nav_url.scheme() == "about")
        })
        .on_new_window(move |new_url, _features| {
            if matches!(new_url.scheme(), "http" | "https") {
                let _ = win::open_external_browser(new_url.as_str());
            } else if new_url.scheme() == "mailto" {
                handle_mailto_uri(&app_handle, new_url.as_str());
            }
            NewWindowResponse::Deny
        })
        .build();
}

/// Core HTTP client helper for silent background "Mark as Read" from a Win11 Toast button.
/// Sends `POST /api/v1/threads/batch` with `x-damail: 1` and stored session cookie, then fetches
/// fresh `GET /api/v1/stats` to retrieve the updated `inboxUnreadTotal`.
async fn execute_background_mark_read(
    base_url: &str,
    cookie_hdr: Option<&str>,
    thread_ids: &[String],
) -> Result<(Vec<String>, Option<u32>), String> {
    if thread_ids.is_empty() {
        return Ok((Vec::new(), None));
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;

    let base = base_url.trim_end_matches('/');
    let mut req = client
        .post(format!("{base}/api/v1/threads/batch"))
        .header("x-damail", "1")
        .json(&serde_json::json!({
            "threadIds": thread_ids,
            "action": "read",
        }));
    if let Some(c) = cookie_hdr {
        req = req.header(reqwest::header::COOKIE, c);
    }

    let resp = req.send().await.map_err(|e| e.to_string())?;
    let set_cookies: Vec<String> = resp
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(String::from))
        .collect();

    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }

    let mut stats_req = client
        .get(format!("{base}/api/v1/stats"))
        .header("x-damail", "1");
    if let Some(c) = cookie_hdr {
        stats_req = stats_req.header(reqwest::header::COOKIE, c);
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

/// Silently mark threads as read against the active upstream DaMail server using the
/// stored DPAPI session cookie, then immediately refresh the taskbar/tray badge and notify the SPA.
/// Never wakes or focuses the main window.
async fn mark_threads_read_in_background(app: AppHandle, thread_ids: Vec<String>) {
    if thread_ids.is_empty() {
        return;
    }
    let (base_url, profile_id, cookie_hdr) = {
        let state = app.state::<AppState>();
        let Some(upstream) = state.gateway.active_upstream() else {
            return;
        };
        let cookie = state
            .cookies
            .cookie_header_for_url(&upstream.profile_id, &upstream.base_url);
        (upstream.base_url, upstream.profile_id, cookie)
    };

    let Ok((set_cookies, next_unread)) =
        execute_background_mark_read(&base_url, cookie_hdr.as_deref(), &thread_ids).await
    else {
        return;
    };

    if !set_cookies.is_empty() {
        let state = app.state::<AppState>();
        let _ = state
            .cookies
            .apply_set_cookies_for_url(&profile_id, &base_url, &set_cookies);
    }

    if let Some(unread) = next_unread {
        let pending = *app.state::<AppState>().pending_approval_total.lock().unwrap();
        update_tray_and_badge(&app, unread, pending);
    }

    let _ = app.emit(
        "desktop:mail-mutated",
        serde_json::json!({ "reason": "mark-read", "threadIds": thread_ids }),
    );
}

fn handle_toast_activation_event(
    app: &AppHandle,
    arg: Option<String>,
    fallback_kind: &NotificationKind,
    fallback_thread_id: Option<&str>,
    fallback_route: Option<&str>,
) {
    match parse_toast_activation(arg.as_deref()) {
        Some(ToastActivation::CopyOtp(code)) => {
            // Silent background clipboard copy — MUST NOT steal focus!
            let _ = win::copy_to_clipboard(&code);
            return;
        }
        Some(ToastActivation::MarkRead(thread_ids)) => {
            // Silent background mark-read — MUST NOT steal focus!
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                mark_threads_read_in_background(handle, thread_ids).await;
            });
            return;
        }
        Some(ToastActivation::TestMarkRead) => {
            // Silent background completion for test toast — MUST NOT steal focus!
            return;
        }
        Some(ToastActivation::OpenThread(tid)) => {
            reveal_main_window(app);
            dispatch_action(app, PendingDesktopAction::OpenThread { thread_id: tid });
            return;
        }
        Some(ToastActivation::OpenPendingApprovals) => {
            reveal_main_window(app);
            dispatch_action(app, PendingDesktopAction::OpenPendingApprovals);
            return;
        }
        Some(ToastActivation::OpenPath(path)) => {
            reveal_main_window(app);
            dispatch_action(app, PendingDesktopAction::OpenPath { path });
            return;
        }
        Some(ToastActivation::OpenUnread) => {
            reveal_main_window(app);
            dispatch_action(app, PendingDesktopAction::OpenUnread);
            return;
        }
        None => {}
    }

    // Fallback when toast body clicked without launch args
    reveal_main_window(app);
    if let Some(route) = fallback_route {
        if route.starts_with('/') && !route.starts_with("//") {
            dispatch_action(
                app,
                PendingDesktopAction::OpenPath {
                    path: route.to_string(),
                },
            );
            return;
        }
    }
    match fallback_kind {
        NotificationKind::PendingApproval => {
            dispatch_action(app, PendingDesktopAction::OpenPendingApprovals);
        }
        NotificationKind::NewMail | NotificationKind::VerificationCode => {
            if let Some(tid) = fallback_thread_id {
                dispatch_action(
                    app,
                    PendingDesktopAction::OpenThread {
                        thread_id: tid.to_string(),
                    },
                );
            } else {
                dispatch_action(app, PendingDesktopAction::OpenUnread);
            }
        }
        NotificationKind::DraftFailed => {
            dispatch_action(
                app,
                PendingDesktopAction::OpenPath {
                    path: "/outbox?tab=failed".into(),
                },
            );
        }
        NotificationKind::FollowupDue => {
            dispatch_action(
                app,
                PendingDesktopAction::OpenPath {
                    path: "/mail?view=waiting".into(),
                },
            );
        }
        NotificationKind::AccountError => {
            dispatch_action(
                app,
                PendingDesktopAction::OpenPath {
                    path: "/settings/accounts".into(),
                },
            );
        }
        NotificationKind::Summary => {
            dispatch_action(app, PendingDesktopAction::OpenUnread);
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn notification_kind_hint(kind: &NotificationKind) -> &'static str {
    match kind {
        NotificationKind::NewMail => "newMail",
        NotificationKind::VerificationCode => "verificationCode",
        NotificationKind::PendingApproval => "pendingApproval",
        NotificationKind::DraftFailed => "draftFailed",
        NotificationKind::FollowupDue => "followupDue",
        NotificationKind::AccountError => "accountError",
        NotificationKind::Summary => "summary",
    }
}

#[cfg(any(target_os = "macos", test))]
fn notification_kind_from_hint(hint: &str) -> NotificationKind {
    match hint {
        "verificationCode" => NotificationKind::VerificationCode,
        "pendingApproval" => NotificationKind::PendingApproval,
        "draftFailed" => NotificationKind::DraftFailed,
        "followupDue" => NotificationKind::FollowupDue,
        "accountError" => NotificationKind::AccountError,
        "summary" => NotificationKind::Summary,
        _ => NotificationKind::NewMail,
    }
}

fn send_desktop_notification(
    app: &AppHandle,
    notif: &OutgoingNotification,
    sound_enabled: bool,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let app_handle = app.clone();
        let kind = notif.kind.clone();
        let thread_id = notif.thread_id.clone();
        let route = notif.route.clone();
        let payload = build_toast_payload_for_notification(notif, sound_enabled);

        win::show_interactive_toast(
            &app.config().identifier,
            &payload,
            move |action| {
                handle_toast_activation_event(
                    &app_handle,
                    action,
                    &kind,
                    thread_id.as_deref(),
                    route.as_deref(),
                );
            },
        )
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        let payload = build_toast_payload_for_notification(notif, sound_enabled);
        let kind_hint = notification_kind_hint(&notif.kind);
        macos::send_native_notification(
            &payload,
            kind_hint,
            notif.thread_id.as_deref(),
            notif.route.as_deref(),
        )
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, notif, sound_enabled);
        Ok(())
    }
}

fn format_tray_dynamic_labels(
    zh: bool,
    profile_name: &str,
    dnd: bool,
    unread: u32,
    pending: u32,
) -> (String, String, String, String) {
    let strings = tray_strings(zh);
    let dnd_suffix = if dnd {
        if zh {
            "（免打扰）"
        } else {
            " (Do Not Disturb)"
        }
    } else {
        ""
    };

    let tooltip = if zh {
        match (unread, pending) {
            (0, 0) => format!("{APP_TITLE} · {profile_name}{dnd_suffix}"),
            (u, 0) => format!("{APP_TITLE} · {u} 封未读{dnd_suffix}"),
            (0, p) => format!("{APP_TITLE} · {p} 封待审批发信{dnd_suffix}"),
            (u, p) => format!("{APP_TITLE} · {u} 封未读 / {p} 封待审批{dnd_suffix}"),
        }
    } else {
        match (unread, pending) {
            (0, 0) => format!("{APP_TITLE} · {profile_name}{dnd_suffix}"),
            (u, 0) => format!("{APP_TITLE} · {u} unread{dnd_suffix}"),
            (0, p) => format!("{APP_TITLE} · {p} pending approval{dnd_suffix}"),
            (u, p) => format!("{APP_TITLE} · {u} unread / {p} pending{dnd_suffix}"),
        }
    };

    let status_label = if zh {
        format!("状态：未读 {unread} · 待审批 {pending}{dnd_suffix}")
    } else {
        format!("Status: {unread} unread · {pending} pending{dnd_suffix}")
    };

    let approvals_label = if pending > 0 {
        format!("{} ({pending})", strings.approvals)
    } else {
        strings.approvals.to_string()
    };

    let window_title = if zh {
        match (unread, pending) {
            (0, 0) => APP_TITLE.to_string(),
            (u, 0) => format!("({u}) {APP_TITLE}"),
            (0, p) => format!("[待审批 {p}] {APP_TITLE}"),
            (u, p) => format!("({u} · 审批 {p}) {APP_TITLE}"),
        }
    } else {
        match (unread, pending) {
            (0, 0) => APP_TITLE.to_string(),
            (u, 0) => format!("({u}) {APP_TITLE}"),
            (0, p) => format!("[Pending {p}] {APP_TITLE}"),
            (u, p) => format!("({u} · {p} pending) {APP_TITLE}"),
        }
    };

    (tooltip, status_label, approvals_label, window_title)
}

fn populate_tray_servers_submenu(
    app: &AppHandle,
    submenu: &Submenu<tauri::Wry>,
    cfg: &DesktopConfig,
    zh: bool,
) {
    let strings = tray_strings(zh);
    let _ = submenu.set_text(strings.switch_server);
    if let Ok(existing) = submenu.items() {
        for item in existing {
            let _ = submenu.remove(&item);
        }
    }
    if cfg.profiles.is_empty() {
        if let Ok(empty_item) =
            MenuItem::with_id(app, "switch_profile_empty", strings.no_saved_servers, false, None::<&str>)
        {
            let _ = submenu.append(&empty_item);
        }
        return;
    }
    for profile in &cfg.profiles {
        let is_active = cfg.mode == ConnectionMode::Remote
            && cfg.active_profile_id.as_deref() == Some(profile.id.as_str());
        let item_id = format!("switch_profile:{}", profile.id);
        let label = if profile.name.trim().is_empty() {
            profile.url.as_str()
        } else {
            profile.name.as_str()
        };
        if let Ok(item) =
            CheckMenuItem::with_id(app, item_id, label, true, is_active, None::<&str>)
        {
            let _ = submenu.append(&item);
        }
    }
}

fn update_tray_and_badge(app: &AppHandle, unread: u32, pending: u32) {
    let state = app.state::<AppState>();
    *state.unread_total.lock().unwrap() = unread;
    *state.pending_approval_total.lock().unwrap() = pending;

    let cfg = state.config();
    let zh = is_zh_locale(cfg.locale.as_deref());
    let strings = tray_strings(zh);
    let profile_name = match cfg.mode {
        ConnectionMode::Standalone if STANDALONE_SUPPORTED => {
            if state.standalone.running_base_url().is_some() {
                if zh {
                    format!("本机服务 · 127.0.0.1:{}", cfg.standalone.port)
                } else {
                    format!("Local Service · 127.0.0.1:{}", cfg.standalone.port)
                }
            } else if zh {
                "本机服务（未启动）".into()
            } else {
                "Local Service (Stopped)".into()
            }
        }
        _ => cfg
            .active_profile()
            .map(|p| p.name.clone())
            .unwrap_or_else(|| if zh { "未连接" } else { "Disconnected" }.into()),
    };

    let (tooltip, status_label, approvals_label, title) = format_tray_dynamic_labels(
        zh,
        &profile_name,
        cfg.notifications.do_not_disturb,
        unread,
        pending,
    );

    let badge_state = if pending > 0 {
        TrayBadgeState::PendingApproval
    } else if unread > 0 {
        TrayBadgeState::Unread
    } else {
        TrayBadgeState::Normal
    };

    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_tooltip(Some(tooltip));
        let _ = tray.set_icon(Some(build_tray_image(badge_state)));
    }
    if let Some(handles) = state.tray_handles.lock().unwrap().as_ref() {
        let _ = handles.status_item.set_text(status_label);
        let _ = handles.show_item.set_text(strings.show);
        let _ = handles.compose_item.set_text(strings.compose);
        let _ = handles.check_item.set_text(strings.check_now);
        let _ = handles.approvals_item.set_text(approvals_label);
        let _ = handles.dnd_item.set_text(strings.toggle_dnd);
        let _ = handles.dnd_item.set_checked(cfg.notifications.do_not_disturb);
        populate_tray_servers_submenu(app, &handles.servers_submenu, &cfg, zh);
        let _ = handles.notifications_item.set_text(strings.notifications);
        let _ = handles.connection_item.set_text(strings.connection);
        let _ = handles.settings_item.set_text(strings.settings);
        let _ = handles.about_item.set_text(strings.about);
        let _ = handles.quit_item.set_text(strings.quit);
    }

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(&title);

        let badge_enabled =
            cfg.notifications.taskbar_badge && state.active_server_url().is_some();
        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = window.hwnd() {
            win::set_taskbar_overlay_badge(
                hwnd.0 as isize,
                badge_enabled,
                unread,
                pending,
                false,
                zh,
            );
        }
        #[cfg(target_os = "macos")]
        {
            let label = macos::format_dock_badge_label(badge_enabled, unread, pending);
            let _ = window.set_badge_label(label);
        }
    }
}

fn register_shortcut_raw(app: &AppHandle, settings: &ShortcutSettings) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    if !settings.enabled || settings.toggle_window.trim().is_empty() {
        return Ok(());
    }

    let parsed = Shortcut::from_str(settings.toggle_window.trim()).map_err(|e| {
        format!(
            "[dm:shortcut_invalid|{}|{e}] Invalid shortcut format ({})",
            settings.toggle_window, settings.toggle_window
        )
    })?;

    gs.on_shortcut(parsed, |app_handle, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            toggle_main_window(app_handle);
        }
    })
    .map_err(|e| {
        format!(
            "[dm:shortcut_occupied|{}|{e}] Failed to register global shortcut {} (may already be in use)",
            settings.toggle_window, settings.toggle_window
        )
    })?;

    Ok(())
}

fn apply_global_shortcut_with_rollback(
    app: &AppHandle,
    next: &ShortcutSettings,
    previous: Option<&ShortcutSettings>,
) -> Result<(), String> {
    match register_shortcut_raw(app, next) {
        Ok(()) => {
            *app.state::<AppState>().shortcut_error.lock().unwrap() = None;
            Ok(())
        }
        Err(err) => {
            if let Some(prev) = previous {
                let _ = register_shortcut_raw(app, prev);
            }
            *app.state::<AppState>().shortcut_error.lock().unwrap() = Some(err.clone());
            Err(err)
        }
    }
}

fn emit_window_state(app: &AppHandle, window: &tauri::Window) {
    let maximized = window.is_maximized().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(true);
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = window.hwnd() {
        win::apply_win11_dwm_corners(hwnd.0 as isize, maximized);
    }
    let _ = app.emit(
        "desktop:window-state",
        WindowStatePayload {
            maximized,
            focused,
            fullscreen,
        },
    );
}

// ───────────────────────── Native Desktop Commands (Main Gateway Origin Only) ─────────────────────────

#[tauri::command]
async fn get_desktop_state(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<DesktopStateResponse, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let cfg = state.config();
    let active_server_url = state.active_server_url();
    // Non-blocking cached standalone info (`M-7`): recursive dir size runs off-thread with 5-minute TTL
    let standalone_info = state
        .standalone
        .info_cached(cfg.standalone.port, cfg.standalone.data_dir.as_deref());
    let active_profile_name = match cfg.mode {
        ConnectionMode::Standalone => Some(format!(
            "127.0.0.1:{}",
            match standalone_info.status {
                StandaloneStatus::Running { port, .. } => port,
                _ => cfg.standalone.port,
            }
        )),
        ConnectionMode::Remote => cfg.active_profile().map(|p| p.name.clone()),
    };
    let shortcut_error = state.shortcut_error.lock().unwrap().clone();
    let (recent_codes, recent_notifications) = {
        let tracker = state.tracker.lock().unwrap();
        (tracker.recent_codes(), tracker.recent_notifications())
    };
    let unread_total = *state.unread_total.lock().unwrap();
    let pending_approval_total = *state.pending_approval_total.lock().unwrap();
    let cfg_autostart = cfg.autostart;
    let app_for_autostart = app.clone();
    let autostart_actual = tokio::task::spawn_blocking(move || {
        app_for_autostart
            .autolaunch()
            .is_enabled()
            .unwrap_or(cfg_autostart)
    })
    .await
    .unwrap_or(cfg_autostart);
    let config_recovery_notice = state.config_recovery_notice.lock().unwrap().clone();

    Ok(DesktopStateResponse {
        config: cfg,
        desktop_version: app_version(&app),
        desktop_repo: DESKTOP_REPO.to_string(),
        desktop_issues_url: DESKTOP_ISSUES_URL.to_string(),
        desktop_releases_url: DESKTOP_RELEASES_URL.to_string(),
        upstream_repo_url: UPSTREAM_REPO_URL.to_string(),
        platform: current_platform_name().to_string(),
        standalone_supported: STANDALONE_SUPPORTED,
        shortcut_error,
        recent_codes,
        recent_notifications,
        unread_total,
        pending_approval_total,
        autostart_actual,
        active_server_url,
        active_profile_name,
        standalone: standalone_info,
        config_recovery_notice,
    })
}

/// Strictly resolve a saved profile's `Cookie` header for probing `target_url`.
/// NEVER attaches a profile's cookies unless `target_url` shares the exact same `origin`
/// as that profile's saved URL (blocks cross-origin credential leakage when editing a server URL).
pub fn resolve_probe_cookie_header(
    cfg: &DesktopConfig,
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
            profile.id.as_str()
        }
        None => cfg
            .profiles
            .iter()
            .find(|p| p.url.eq_ignore_ascii_case(&normalized))
            .map(|p| p.id.as_str())?,
    };

    cookies.cookie_header_for_url(matched_pid, &normalized)
}

/// Update or insert a profile while strictly clearing the profile's stored cookies
/// whenever its `origin` changes (returns `true` if origin changed).
pub fn apply_save_profile_origin_guard(
    cfg: &mut DesktopConfig,
    cookies: &ProfileCookieStore,
    id: String,
    name: String,
    normalized_url: String,
    note: String,
) -> Result<bool, String> {
    let prev = cfg.profiles.iter().find(|p| p.id == id).cloned();
    let origin_changed = prev
        .as_ref()
        .map(|p| match (url_origin(&p.url), url_origin(&normalized_url)) {
            (Some(o1), Some(o2)) => !o1.eq_ignore_ascii_case(&o2),
            _ => !p.url.eq_ignore_ascii_case(&normalized_url),
        })
        .unwrap_or(false);

    if origin_changed {
        cookies.clear_profile(&id)?;
    }

    let profile = ServerProfile {
        id: id.clone(),
        name,
        url: normalized_url,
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
    cfg.upsert_profile(profile);
    if cfg.active_profile_id.is_none() {
        cfg.active_profile_id = Some(id);
    }
    Ok(origin_changed)
}

#[tauri::command]
async fn probe_server(
    window: WebviewWindow,
    state: State<'_, AppState>,
    url: String,
    profile_id: Option<String>,
) -> Result<ServerProbeResult, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let cfg = state.config();
    let cookie_hdr = resolve_probe_cookie_header(&cfg, &state.cookies, &url, profile_id.as_deref());
    Ok(probe_damail_server_with_cookie(&url, cookie_hdr.as_deref()).await)
}

#[tauri::command]
fn save_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    input: ProfileInput,
) -> Result<DesktopConfig, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let normalized = normalize_server_url(&input.url)?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err("[dm:profile_name_required] Please enter a server name".into());
    }
    let id = input
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("srv-{}", now_ms()));

    let prev_cfg = state.config();
    let prev = prev_cfg.profiles.iter().find(|p| p.id == id).cloned();
    let origin_changed = prev
        .as_ref()
        .map(|p| match (url_origin(&p.url), url_origin(&normalized)) {
            (Some(o1), Some(o2)) => !o1.eq_ignore_ascii_case(&o2),
            _ => !p.url.eq_ignore_ascii_case(&normalized),
        })
        .unwrap_or(false);

    let cfg = state.update_config(|cfg| {
        let profile = ServerProfile {
            id: id.clone(),
            name: name.to_string(),
            url: normalized.clone(),
            note: input.note.trim().to_string(),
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
        cfg.upsert_profile(profile);
        if cfg.active_profile_id.is_none() {
            cfg.active_profile_id = Some(id.clone());
        }
    })?;

    if origin_changed {
        state.cookies.clear_profile(&id)?;
        if cfg.mode == ConnectionMode::Remote && cfg.active_profile_id.as_deref() == Some(id.as_str()) {
            state.tracker.lock().unwrap().reset();
            state.gateway.bump_upstream_generation();
            update_tray_and_badge(&app, 0, 0);
        }
    }
    state.sync_gateway_upstream();
    let unread = *state.unread_total.lock().unwrap();
    let pending = *state.pending_approval_total.lock().unwrap();
    update_tray_and_badge(&app, unread, pending);
    let _ = app.emit("desktop:state-changed", ());
    Ok(cfg)
}

#[tauri::command]
fn delete_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
) -> Result<DesktopConfig, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let was_active = state.config().active_profile_id.as_deref() == Some(id.as_str());
    let _ = state.cookies.clear_profile(&id);
    let cfg = state.update_config(|cfg| {
        cfg.remove_profile(&id);
    })?;
    let active_changed_or_empty = was_active || cfg.active_profile_id.is_none();
    if active_changed_or_empty {
        *state.runtime_server_override.lock().unwrap() = None;
        state.tracker.lock().unwrap().reset();
    }
    state.sync_gateway_upstream();
    if active_changed_or_empty {
        update_tray_and_badge(&app, 0, 0);
    } else {
        let unread = *state.unread_total.lock().unwrap();
        let pending = *state.pending_approval_total.lock().unwrap();
        update_tray_and_badge(&app, unread, pending);
    }
    let _ = app.emit("desktop:state-changed", ());
    Ok(cfg)
}

/// Probe, save/upsert, and activate a DaMail server node in the loopback proxy gateway
/// without reloading the WebView (zero white-screen, seamless React SPA transition).
#[tauri::command]
async fn activate_server(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    input: ActivateServerInput,
) -> Result<ServerProbeResult, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let normalized_req = normalize_server_url(&input.url)?;

    let snapshot_cfg = state.config();
    let existing_profile = input
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|pid| snapshot_cfg.profiles.iter().find(|p| p.id == pid).cloned())
        .or_else(|| {
            snapshot_cfg
                .profiles
                .iter()
                .find(|p| p.url.eq_ignore_ascii_case(&normalized_req))
                .cloned()
        });
    let existing_id = existing_profile.as_ref().map(|p| p.id.clone());

    let origin_changed = existing_profile
        .as_ref()
        .map(|p| match (url_origin(&p.url), url_origin(&normalized_req)) {
            (Some(o1), Some(o2)) => !o1.eq_ignore_ascii_case(&o2),
            _ => !p.url.eq_ignore_ascii_case(&normalized_req),
        })
        .unwrap_or(false);

    if input.clear_session || origin_changed {
        if let Some(ref pid) = existing_id {
            let _ = state.cookies.clear_profile(pid);
        }
        state.gateway.bump_upstream_generation();
    }

    let cookie_hdr = if input.clear_session || origin_changed {
        None
    } else {
        resolve_probe_cookie_header(
            &snapshot_cfg,
            &state.cookies,
            &normalized_req,
            existing_id.as_deref(),
        )
    };
    let probe = probe_damail_server_with_cookie(&normalized_req, cookie_hdr.as_deref()).await;
    if !probe.ok {
        return Ok(probe);
    }

    let target_id = existing_id.unwrap_or_else(|| format!("srv-{}", now_ms()));
    let derived_name = input
        .name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .or_else(|| existing_profile.as_ref().map(|p| p.name.clone()))
        .unwrap_or_else(|| {
            Url::parse(&probe.normalized_url)
                .ok()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_else(|| "DaMail Server".into())
        });

    let final_origin_changed = existing_profile
        .as_ref()
        .map(|p| match (url_origin(&p.url), url_origin(&probe.normalized_url)) {
            (Some(o1), Some(o2)) => !o1.eq_ignore_ascii_case(&o2),
            _ => !p.url.eq_ignore_ascii_case(&probe.normalized_url),
        })
        .unwrap_or(false);

    let prev_cfg = state.config();
    let was_standalone = prev_cfg.mode == ConnectionMode::Standalone;
    let switched = was_standalone
        || prev_cfg.active_profile_id.as_deref() != Some(target_id.as_str());

    // Persist config BEFORE mutating runtime state so disk write errors never leave memory/disk diverged
    state.update_config(|cfg| {
        cfg.mode = ConnectionMode::Remote;
        cfg.active_profile_id = Some(target_id.clone());
        let note = if input.note.trim().is_empty() {
            cfg.profiles
                .iter()
                .find(|p| p.id == target_id)
                .map(|p| p.note.clone())
                .unwrap_or_default()
        } else {
            input.note.trim().to_string()
        };
        cfg.upsert_profile(ServerProfile {
            id: target_id.clone(),
            name: derived_name,
            url: probe.normalized_url.clone(),
            note,
            last_connected_at: Some(iso_now_approx()),
            last_status: Some(format!("ok ({}ms)", probe.latency_ms)),
        });
    })?;

    if final_origin_changed {
        let _ = state.cookies.clear_profile(&target_id);
    }
    *state.runtime_server_override.lock().unwrap() = None;
    if switched || input.clear_session || final_origin_changed {
        state.tracker.lock().unwrap().reset();
    }

    state.sync_gateway_upstream();
    if was_standalone && input.stop_standalone.unwrap_or(true) {
        let _ = state.standalone.stop().await;
    }
    update_tray_and_badge(&app, 0, 0);
    let _ = app.emit("desktop:state-changed", ());
    Ok(probe)
}

#[tauri::command]
fn disconnect_server(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    clear_session: Option<bool>,
) -> Result<DesktopConfig, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let prev = state.config();
    if clear_session.unwrap_or(false) {
        match prev.mode {
            ConnectionMode::Standalone => {
                let _ = state.cookies.clear_profile(STANDALONE_PROFILE_ID);
            }
            ConnectionMode::Remote => {
                if let Some(pid) = prev.active_profile_id {
                    let _ = state.cookies.clear_profile(&pid);
                }
            }
        }
    }
    *state.runtime_server_override.lock().unwrap() = None;
    state.tracker.lock().unwrap().reset();
    let cfg = state.update_config(|cfg| {
        if cfg.mode == ConnectionMode::Remote {
            cfg.active_profile_id = None;
        }
    })?;
    if cfg.mode == ConnectionMode::Standalone {
        state.gateway.bump_upstream_generation();
    } else {
        state.sync_gateway_upstream();
    }
    update_tray_and_badge(&app, 0, 0);
    let _ = app.emit("desktop:state-changed", ());
    Ok(cfg)
}

/// Clear expired/revoked DPAPI session cookies for the active server profile without
/// removing the active profile selection, and cancel any lingering SSE streams.
#[tauri::command]
fn clear_active_session(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), String> {
    ensure_main_gateway_origin(&window, &state)?;
    if let Some(upstream) = state.gateway.active_upstream() {
        let _ = state.cookies.clear_profile(&upstream.profile_id);
    } else if let Some(pid) = state.config().active_profile_id {
        let _ = state.cookies.clear_profile(&pid);
    }
    state.gateway.bump_upstream_generation();
    state.tracker.lock().unwrap().reset();
    update_tray_and_badge(&app, 0, 0);
    let _ = app.emit("desktop:state-changed", ());
    Ok(())
}

#[tauri::command]
fn update_desktop_settings(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    patch: DesktopSettingsPatch,
) -> Result<DesktopConfig, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let prev_shortcuts = state.config().shortcuts;

    if let Some(ref next_shortcuts) = patch.shortcuts {
        apply_global_shortcut_with_rollback(&app, next_shortcuts, Some(&prev_shortcuts))?;
    }

    let next_cfg = state.update_config(|cfg| {
        if let Some(cb) = patch.close_behavior {
            cfg.close_behavior = cb;
        }
        if let Some(sm) = patch.start_minimized {
            cfg.start_minimized = sm;
        }
        if let Some(notifs) = patch.notifications {
            cfg.notifications = notifs;
        }
        if let Some(sc) = patch.shortcuts {
            cfg.shortcuts = sc;
        }
        if let Some(loc) = patch.locale.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cfg.locale = Some(loc.to_string());
        }
    })?;

    // Sync tray DND checkmark, tooltip, and Windows 11 taskbar badge immediately
    let unread = *state.unread_total.lock().unwrap();
    let pending = *state.pending_approval_total.lock().unwrap();
    update_tray_and_badge(&app, unread, pending);
    Ok(next_cfg)
}

#[tauri::command]
fn set_autostart_enabled(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<bool, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let manager = app.autolaunch();
    if enabled {
        manager
            .enable()
            .map_err(|e| format!("[dm:autostart_enable_failed|{e}] Failed to enable launch at startup"))?;
    } else {
        manager
            .disable()
            .map_err(|e| format!("[dm:autostart_disable_failed|{e}] Failed to disable launch at startup"))?;
    }
    let actual = manager.is_enabled().unwrap_or(enabled);
    if let Err(err) = state.update_config(|cfg| {
        cfg.autostart = actual;
    }) {
        // Best-effort rollback autostart registry state if persisting config failed
        if enabled {
            let _ = manager.disable();
        } else {
            let _ = manager.enable();
        }
        return Err(format!("[dm:autostart_save_failed|{err}] Failed to save startup setting"));
    }
    Ok(actual)
}

#[tauri::command]
fn register_global_shortcut(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    enabled: bool,
    shortcut: String,
) -> Result<ShortcutSettings, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let prev = state.config().shortcuts;
    let next = ShortcutSettings {
        enabled,
        toggle_window: shortcut.trim().to_string(),
    };
    apply_global_shortcut_with_rollback(&app, &next, Some(&prev))?;
    state.update_config(|cfg| {
        cfg.shortcuts = next.clone();
    })?;
    Ok(next)
}

#[tauri::command]
async fn check_desktop_updates(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<DesktopUpdateInfo, String> {
    ensure_main_gateway_origin(&window, &state)?;
    Ok(check_for_desktop_update(&app_version(&app)).await)
}

#[tauri::command]
fn open_external_url(
    window: WebviewWindow,
    state: State<'_, AppState>,
    url: String,
) -> Result<(), String> {
    ensure_main_gateway_origin(&window, &state)?;
    win::open_external_browser(&url)
}

#[tauri::command]
fn copy_text(
    window: WebviewWindow,
    state: State<'_, AppState>,
    text: String,
    auto_clear_secs: Option<u64>,
) -> Result<(), String> {
    ensure_main_gateway_origin(&window, &state)?;
    win::copy_to_clipboard(&text)?;
    if let Some(secs) = auto_clear_secs.filter(|&s| s > 0 && s <= 300) {
        let expected = text;
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
            let _ = tokio::task::spawn_blocking(move || {
                win::clear_clipboard_if_matches(&expected);
            })
            .await;
        });
    }
    Ok(())
}

#[tauri::command]
fn dismiss_config_recovery_notice(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), String> {
    ensure_main_gateway_origin(&window, &state)?;
    *state.config_recovery_notice.lock().unwrap() = None;
    Ok(())
}

#[tauri::command]
fn sync_mail_snapshot(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    snapshot: MailSnapshot,
) -> Result<Vec<RecentOtpEntry>, String> {
    ensure_main_gateway_origin(&window, &state)?;
    // Discard stale cross-server snapshots emitted right around a server switch or disconnect (`m-11`)
    let active_url = state.active_server_url();
    if !snapshot_matches_active_server(&snapshot.server_key, active_url.as_deref()) {
        return Ok(state.tracker.lock().unwrap().recent_codes());
    }
    update_tray_and_badge(&app, snapshot.unread_total, snapshot.pending_approval_total);

    let prefs = state.config().notifications;
    let local_min = win::local_minute_of_day();
    let prev_history_len = state.tracker.lock().unwrap().recent_notifications().len();
    let prev_codes_len = state.tracker.lock().unwrap().recent_codes().len();
    let outcome = {
        let mut tracker = state.tracker.lock().unwrap();
        tracker.process_snapshot(&snapshot, &prefs, now_ms(), local_min)
    };

    if let Some(code) = outcome.auto_copy_code {
        let _ = win::copy_to_clipboard(&code);
    }

    for notif in &outcome.notifications {
        if let Err(err) = send_desktop_notification(&app, notif, prefs.sound_enabled) {
            eprintln!("[damail-desktop] desktop notification failed: {err}");
        }
    }

    let (codes, next_history_len) = {
        let tracker = state.tracker.lock().unwrap();
        (tracker.recent_codes(), tracker.recent_notifications().len())
    };
    if !outcome.notifications.is_empty()
        || outcome.baseline_seeded
        || next_history_len != prev_history_len
        || codes.len() != prev_codes_len
    {
        let _ = app.emit("desktop:state-changed", ());
    }

    Ok(codes)
}

#[tauri::command]
fn send_test_notification(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    kind: String,
    locale: Option<String>,
) -> Result<RecentNotificationEntry, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let prefs = state.config().notifications;
    let notif = make_test_notification(&kind, locale.as_deref());
    let ts = now_ms();
    // Always bypass DND/quiet hours so user can immediately verify Toast, sound, copy & mark-read
    send_desktop_notification(&app, &notif, prefs.sound_enabled)?;
    let recorded = {
        let mut tracker = state.tracker.lock().unwrap();
        tracker.record_notification(&notif, ts, false);
        tracker
            .recent_notifications()
            .into_iter()
            .next()
            .expect("just recorded test notification")
    };
    let _ = app.emit("desktop:state-changed", ());
    Ok(recorded)
}

#[tauri::command]
fn consume_pending_action(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<PendingDesktopAction>, String> {
    ensure_main_gateway_origin(&window, &state)?;
    Ok(state.pending_actions.lock().unwrap().pop_front())
}

// ───────────────────────── Windows 11 Caption Controls ─────────────────────────

#[tauri::command]
fn window_minimize(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), String> {
    ensure_main_gateway_origin(&window, &state)?;
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let is_max = window.is_maximized().unwrap_or(false);
    if is_max {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    let next = !is_max;
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = window.hwnd() {
        win::apply_win11_dwm_corners(hwnd.0 as isize, next);
    }
    if let Some(bounds) = capture_window_bounds(&window.as_ref().window()) {
        *state.pending_window_bounds.lock().unwrap() = Some(WindowBounds {
            maximized: next,
            ..bounds
        });
        flush_window_bounds_now(&app);
    }
    let _ = app.emit(
        "desktop:window-state",
        WindowStatePayload {
            maximized: next,
            focused: window.is_focused().unwrap_or(true),
            fullscreen: window.is_fullscreen().unwrap_or(false),
        },
    );
    Ok(next)
}

#[tauri::command]
fn window_close(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), String> {
    ensure_main_gateway_origin(&window, &state)?;
    flush_window_bounds_now(&app);
    if state.config().close_behavior == CloseBehavior::MinimizeToTray {
        win::invalidate_taskbar_overlay_cache();
        window.hide().map_err(|e| e.to_string())
    } else {
        state.quitting.store(true, Ordering::SeqCst);
        app.exit(0);
        Ok(())
    }
}

#[tauri::command]
fn window_state(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<WindowStatePayload, String> {
    ensure_main_gateway_origin(&window, &state)?;
    Ok(WindowStatePayload {
        maximized: window.is_maximized().unwrap_or(false),
        focused: window.is_focused().unwrap_or(true),
        fullscreen: window.is_fullscreen().unwrap_or(false),
    })
}

// ───────────────────────── Standalone Local Engine Commands ─────────────────────────

#[tauri::command]
async fn standalone_get_info(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<StandaloneInfo, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let cfg = state.config();
    Ok(state
        .standalone
        .info_async(cfg.standalone.port, cfg.standalone.data_dir.as_deref())
        .await)
}

#[tauri::command]
fn standalone_get_logs(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    ensure_main_gateway_origin(&window, &state)?;
    Ok(state.standalone.logs())
}

#[tauri::command]
async fn standalone_start(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    port: Option<u16>,
) -> Result<StandaloneStatus, String> {
    ensure_main_gateway_origin(&window, &state)?;
    if !STANDALONE_SUPPORTED {
        return Err(STANDALONE_UNSUPPORTED_ERR.into());
    }
    let cfg = state.config();
    let target_port = match port {
        Some(p) => validate_standalone_port(p)?,
        None => cfg.standalone.port,
    };

    // Start FIRST before persisting new port so a port conflict / boot failure never corrupts config.json
    let start_res = state
        .standalone
        .start(target_port, cfg.standalone.data_dir.as_deref())
        .await;
    match start_res {
        Ok(status) => {
            if cfg.standalone.port != target_port {
                state.update_config(|c| {
                    c.standalone.port = target_port;
                })?;
            }
            state.sync_gateway_upstream();
            let unread = *state.unread_total.lock().unwrap();
            let pending = *state.pending_approval_total.lock().unwrap();
            update_tray_and_badge(&app, unread, pending);
            let _ = app.emit("desktop:state-changed", ());
            Ok(status)
        }
        Err(err) => {
            let _ = app.emit("desktop:state-changed", ());
            Err(err)
        }
    }
}

#[tauri::command]
async fn standalone_stop(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<StandaloneStatus, String> {
    ensure_main_gateway_origin(&window, &state)?;
    let status = state.standalone.stop().await;
    if state.config().mode == ConnectionMode::Standalone {
        state.tracker.lock().unwrap().reset();
        state.sync_gateway_upstream();
        update_tray_and_badge(&app, 0, 0);
    }
    let _ = app.emit("desktop:state-changed", ());
    Ok(status)
}

#[tauri::command]
async fn standalone_restart(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    port: Option<u16>,
) -> Result<StandaloneStatus, String> {
    ensure_main_gateway_origin(&window, &state)?;
    if !STANDALONE_SUPPORTED {
        return Err(STANDALONE_UNSUPPORTED_ERR.into());
    }
    let cfg = state.config();
    let target_port = match port {
        Some(p) => validate_standalone_port(p)?,
        None => cfg.standalone.port,
    };

    // Restart FIRST before persisting new port; on failure, original config port remains intact
    // and standalone status is explicitly `Error` (never silently left in `Stopped`).
    let restart_res = state
        .standalone
        .restart(target_port, cfg.standalone.data_dir.as_deref())
        .await;
    state.sync_gateway_upstream();
    match restart_res {
        Ok(status) => {
            if cfg.standalone.port != target_port {
                state.update_config(|c| {
                    c.standalone.port = target_port;
                })?;
            }
            let unread = *state.unread_total.lock().unwrap();
            let pending = *state.pending_approval_total.lock().unwrap();
            update_tray_and_badge(&app, unread, pending);
            let _ = app.emit("desktop:state-changed", ());
            Ok(status)
        }
        Err(err) => {
            if state.config().mode == ConnectionMode::Standalone {
                state.tracker.lock().unwrap().reset();
                update_tray_and_badge(&app, 0, 0);
            }
            let _ = app.emit("desktop:state-changed", ());
            Err(err)
        }
    }
}

#[tauri::command]
async fn probe_standalone(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<ServerProbeResult, String> {
    ensure_main_gateway_origin(&window, &state)?;
    if !STANDALONE_SUPPORTED {
        return Ok(failed_standalone_probe(
            state.config().standalone.port,
            STANDALONE_UNSUPPORTED_ERR.into(),
        ));
    }
    let Some(base_url) = state.standalone.running_base_url() else {
        let port = state.config().standalone.port;
        return Ok(ServerProbeResult {
            ok: false,
            normalized_url: format!("http://127.0.0.1:{port}"),
            redirected_url: None,
            is_damail: false,
            latency_ms: 0,
            needs_setup: None,
            logged_in: false,
            username: None,
            http_status: None,
            error: Some("[dm:standalone_not_running] Local service is not running".into()),
        });
    };
    let cookie_hdr = state
        .cookies
        .cookie_header_for_url(STANDALONE_PROFILE_ID, &base_url);
    Ok(probe_damail_server_with_cookie(&base_url, cookie_hdr.as_deref()).await)
}

fn failed_standalone_probe(port: u16, error: String) -> ServerProbeResult {
    ServerProbeResult {
        ok: false,
        normalized_url: format!("http://127.0.0.1:{port}"),
        redirected_url: None,
        is_damail: false,
        latency_ms: 0,
        needs_setup: None,
        logged_in: false,
        username: None,
        http_status: None,
        error: Some(error),
    }
}

#[tauri::command]
async fn activate_standalone(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    port: Option<u16>,
    clear_session: Option<bool>,
) -> Result<ServerProbeResult, String> {
    ensure_main_gateway_origin(&window, &state)?;
    if !STANDALONE_SUPPORTED {
        return Ok(failed_standalone_probe(
            port.unwrap_or(state.config().standalone.port),
            STANDALONE_UNSUPPORTED_ERR.into(),
        ));
    }

    let prev_cfg = state.config();
    let target_port = match port {
        Some(p) => match validate_standalone_port(p) {
            Ok(valid) => valid,
            Err(err) => return Ok(failed_standalone_probe(prev_cfg.standalone.port, err)),
        },
        None => prev_cfg.standalone.port,
    };

    let clear = clear_session.unwrap_or(false);
    if clear {
        let _ = state.cookies.clear_profile(STANDALONE_PROFILE_ID);
        state.gateway.bump_upstream_generation();
    }

    let switched = prev_cfg.mode != ConnectionMode::Standalone;

    // Unified structured error semantics: operational failures return `Ok(ServerProbeResult { ok: false, error })`
    // and never persist an untested port into `config.json`.
    let status = match state
        .standalone
        .start(target_port, prev_cfg.standalone.data_dir.as_deref())
        .await
    {
        Ok(st) => st,
        Err(err) => {
            let _ = app.emit("desktop:state-changed", ());
            return Ok(failed_standalone_probe(target_port, err));
        }
    };

    let Some(base_url) = status.running_base_url() else {
        let _ = app.emit("desktop:state-changed", ());
        return Ok(failed_standalone_probe(
            target_port,
            "[dm:standalone_failed_to_enter_running] Local service failed to enter running state"
                .into(),
        ));
    };

    let cookie_hdr = state
        .cookies
        .cookie_header_for_url(STANDALONE_PROFILE_ID, &base_url);
    let probe = probe_damail_server_with_cookie(&base_url, cookie_hdr.as_deref()).await;
    if !probe.ok {
        return Ok(probe);
    }

    // Persist port + mode ONLY after both engine start and health probe succeed
    if let Err(err) = state.update_config(|cfg| {
        cfg.standalone.port = target_port;
        cfg.mode = ConnectionMode::Standalone;
    }) {
        return Ok(failed_standalone_probe(
            target_port,
            format!("[dm:standalone_save_config_failed|{err}] Failed to save local service config"),
        ));
    }

    *state.runtime_server_override.lock().unwrap() = None;
    if switched || clear {
        state.tracker.lock().unwrap().reset();
    }

    state.sync_gateway_upstream();
    update_tray_and_badge(&app, 0, 0);
    let _ = app.emit("desktop:state-changed", ());
    Ok(probe)
}

#[tauri::command]
fn standalone_update_port(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    port: u16,
) -> Result<DesktopConfig, String> {
    ensure_main_gateway_origin(&window, &state)?;
    if !STANDALONE_SUPPORTED {
        return Err(STANDALONE_UNSUPPORTED_ERR.into());
    }
    let valid = validate_standalone_port(port)?;
    let cfg = state.update_config(|cfg| {
        cfg.standalone.port = valid;
    })?;
    let _ = app.emit("desktop:state-changed", ());
    Ok(cfg)
}

#[tauri::command]
fn standalone_export_master_key(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<String, String> {
    ensure_main_gateway_origin(&window, &state)?;
    if !STANDALONE_SUPPORTED {
        return Err(STANDALONE_UNSUPPORTED_ERR.into());
    }
    let cfg = state.config();
    state
        .standalone
        .export_master_key(cfg.standalone.data_dir.as_deref())
}

#[tauri::command]
fn standalone_import_master_key(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    key: String,
) -> Result<(), String> {
    ensure_main_gateway_origin(&window, &state)?;
    if !STANDALONE_SUPPORTED {
        return Err(STANDALONE_UNSUPPORTED_ERR.into());
    }
    let cfg = state.config();
    state
        .standalone
        .import_master_key(cfg.standalone.data_dir.as_deref(), &key)?;
    let _ = app.emit("desktop:state-changed", ());
    Ok(())
}

#[tauri::command]
fn standalone_open_data_dir(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), String> {
    ensure_main_gateway_origin(&window, &state)?;
    if !STANDALONE_SUPPORTED {
        return Err(STANDALONE_UNSUPPORTED_ERR.into());
    }
    let cfg = state.config();
    let dir = state
        .standalone
        .resolve_data_dir(cfg.standalone.data_dir.as_deref());
    win::open_folder_in_explorer(&dir)
}

// ───────────────────────── Tray & Window Bounds Debounce ─────────────────────────

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let initial_cfg = app.state::<AppState>().config();
    let initial_dnd = initial_cfg.notifications.do_not_disturb;
    let initial_zh = is_zh_locale(initial_cfg.locale.as_deref());
    let strings = tray_strings(initial_zh);
    let status_item = MenuItem::with_id(app, "status", strings.status_ready, false, None::<&str>)?;
    let sep0 = PredefinedMenuItem::separator(app)?;
    let show_item = MenuItem::with_id(app, "show", strings.show, true, None::<&str>)?;
    let compose_item = MenuItem::with_id(app, "compose", strings.compose, true, None::<&str>)?;
    let check_item = MenuItem::with_id(app, "check_now", strings.check_now, true, None::<&str>)?;
    let approvals_item = MenuItem::with_id(app, "approvals", strings.approvals, true, None::<&str>)?;
    let dnd_item =
        CheckMenuItem::with_id(app, "toggle_dnd", strings.toggle_dnd, true, initial_dnd, None::<&str>)?;
    let servers_submenu = Submenu::with_id(app, "servers_submenu", strings.switch_server, true)?;
    populate_tray_servers_submenu(app.handle(), &servers_submenu, &initial_cfg, initial_zh);
    let sep1 = PredefinedMenuItem::separator(app)?;
    let notifications_item =
        MenuItem::with_id(app, "notifications", strings.notifications, true, None::<&str>)?;
    let connection_item =
        MenuItem::with_id(app, "connection", strings.connection, true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "settings", strings.settings, true, None::<&str>)?;
    let about_item = MenuItem::with_id(app, "about", strings.about, true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", strings.quit, true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &status_item,
            &sep0,
            &show_item,
            &compose_item,
            &check_item,
            &approvals_item,
            &dnd_item,
            &servers_submenu,
            &sep1,
            &notifications_item,
            &connection_item,
            &settings_item,
            &about_item,
            &sep2,
            &quit_item,
        ],
    )?;

    *app.state::<AppState>().tray_handles.lock().unwrap() = Some(TrayHandles {
        status_item,
        show_item,
        compose_item,
        check_item,
        approvals_item,
        dnd_item,
        servers_submenu,
        notifications_item,
        connection_item,
        settings_item,
        about_item,
        quit_item,
    });

    let mut tray_builder = TrayIconBuilder::with_id("main-tray")
        .icon(build_tray_image(TrayBadgeState::Normal))
        .menu(&menu)
        .tooltip(APP_TITLE);

    #[cfg(target_os = "macos")]
    {
        tray_builder = tray_builder.show_menu_on_left_click(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        tray_builder = tray_builder.show_menu_on_left_click(false);
    }

    tray_builder
        .on_menu_event(|app, event| {
            let id = event.id.as_ref();
            if let Some(profile_id) = id.strip_prefix("switch_profile:") {
                let target_id = profile_id.to_string();
                let state = app.state::<AppState>();
                let exists = state.config().profiles.iter().any(|p| p.id == target_id);
                if exists {
                    if let Err(err) = state.update_config(|cfg| {
                        cfg.mode = ConnectionMode::Remote;
                        cfg.active_profile_id = Some(target_id.clone());
                    }) {
                        eprintln!("[damail-desktop] failed to switch server from tray: {err}");
                        let _ = app.emit("desktop:config-save-error", err);
                    } else {
                        *state.runtime_server_override.lock().unwrap() = None;
                        state.tracker.lock().unwrap().reset();
                        state.sync_gateway_upstream();
                        update_tray_and_badge(app, 0, 0);
                        let _ = app.emit("desktop:state-changed", ());
                        reveal_main_window(app);
                    }
                }
                return;
            }
            match id {
                "show" => reveal_main_window(app),
                "compose" => {
                    reveal_main_window(app);
                    dispatch_action(app, PendingDesktopAction::Compose);
                }
                "check_now" => {
                    dispatch_action(app, PendingDesktopAction::CheckNow);
                }
                "approvals" => {
                    reveal_main_window(app);
                    dispatch_action(app, PendingDesktopAction::OpenPendingApprovals);
                }
                "toggle_dnd" => {
                    let state = app.state::<AppState>();
                    if let Err(err) = state.update_config(|cfg| {
                        cfg.notifications.do_not_disturb = !cfg.notifications.do_not_disturb;
                    }) {
                        eprintln!("[damail-desktop] failed to save DND toggle: {err}");
                        let _ = app.emit("desktop:config-save-error", err);
                    }
                    let unread = *state.unread_total.lock().unwrap();
                    let pending = *state.pending_approval_total.lock().unwrap();
                    update_tray_and_badge(app, unread, pending);
                    let _ = app.emit("desktop:state-changed", ());
                }
                "notifications" => {
                    reveal_main_window(app);
                    dispatch_action(
                        app,
                        PendingDesktopAction::OpenDesktopSettings {
                            tab: Some("notifications".into()),
                        },
                    );
                }
                "connection" => {
                    reveal_main_window(app);
                    dispatch_action(
                        app,
                        PendingDesktopAction::OpenDesktopSettings {
                            tab: Some("connection".into()),
                        },
                    );
                }
                "settings" => {
                    reveal_main_window(app);
                    dispatch_action(
                        app,
                        PendingDesktopAction::OpenDesktopSettings {
                            tab: Some("desktop".into()),
                        },
                    );
                }
                "about" => {
                    reveal_main_window(app);
                    dispatch_action(
                        app,
                        PendingDesktopAction::OpenDesktopSettings {
                            tab: Some("about".into()),
                        },
                    );
                }
                "quit" => {
                    flush_window_bounds_now(app);
                    app.state::<AppState>().quitting.store(true, Ordering::SeqCst);
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            #[cfg(not(target_os = "macos"))]
            match event {
                TrayIconEvent::Click {
                    button: tauri::tray::MouseButton::Left,
                    button_state: tauri::tray::MouseButtonState::Up,
                    ..
                }
                | TrayIconEvent::DoubleClick {
                    button: tauri::tray::MouseButton::Left,
                    ..
                } => {
                    reveal_main_window(tray.app_handle());
                }
                _ => {}
            }
            #[cfg(target_os = "macos")]
            let _ = (tray, event);
        })
        .build(app)?;

    Ok(())
}

fn collect_monitor_rects(window: &WebviewWindow) -> Vec<MonitorRect> {
    window
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let pos = m.position();
            let size = m.size();
            MonitorRect {
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
            }
        })
        .collect()
}

fn capture_window_bounds(window: &tauri::Window) -> Option<WindowBounds> {
    if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return None;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let pos = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width < MIN_WIDTH || size.height < MIN_HEIGHT {
        return None;
    }
    Some(WindowBounds {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized,
    })
}

fn flush_window_bounds_now(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Some(bounds) = state.pending_window_bounds.lock().unwrap().take() else {
        return;
    };
    if let Err(err) = state.update_config(|cfg| {
        if bounds.maximized {
            if let Some(existing) = cfg.window_bounds.as_mut() {
                existing.maximized = true;
            } else {
                cfg.window_bounds = Some(bounds);
            }
        } else {
            cfg.window_bounds = Some(bounds);
        }
    }) {
        eprintln!("[damail-desktop] failed to persist window bounds: {err}");
    }
}

fn schedule_persist_window_bounds(window: &tauri::Window) {
    let Some(bounds) = capture_window_bounds(window) else {
        return;
    };
    let state = window.state::<AppState>();
    *state.pending_window_bounds.lock().unwrap() = Some(bounds);
    let gen = state.bounds_save_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        if handle
            .state::<AppState>()
            .bounds_save_gen
            .load(Ordering::SeqCst)
            == gen
        {
            flush_window_bounds_now(&handle);
        }
    });
}

fn resolve_validated_env_data_dir() -> Option<PathBuf> {
    let raw = std::env::var_os("DAMAIL_DESKTOP_DATA_DIR")?;
    if raw.is_empty() {
        return None;
    }
    match validate_local_data_dir(&raw) {
        Ok(valid) => Some(valid),
        Err(reason) => {
            eprintln!(
                "[damail-desktop] ignoring invalid DAMAIL_DESKTOP_DATA_DIR ({reason}); using default local app data dir"
            );
            None
        }
    }
}

fn resolve_headless_config_dir() -> Option<PathBuf> {
    resolve_validated_env_data_dir()
        .or_else(|| win::resolve_roaming_app_config_dir(APP_IDENTIFIER))
}

fn run_headless_shutdown_engine() -> i32 {
    let Some(config_dir) = resolve_headless_config_dir() else {
        return 0;
    };
    let config_path = config_dir.join("desktop-config.json");
    let cfg = DesktopConfig::load_readonly(&config_path);
    standalone::shutdown_engine_headless(&config_dir, cfg.standalone.data_dir.as_deref())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let raw_args: Vec<String> = std::env::args().collect();
    let parsed_cli = parse_cli_args(&raw_args);

    // Headless CLI branch invoked by NSIS PREINSTALL / PREUNINSTALL hooks:
    // never opens a GUI window or registers single-instance lock.
    if parsed_cli.shutdown_engine {
        let code = run_headless_shutdown_engine();
        std::process::exit(code);
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let incoming = parse_cli_args(&args);
            if incoming.shutdown_engine {
                return;
            }
            let start_min_pref = app.state::<AppState>().config().start_minimized;
            if should_reveal_on_second_instance(
                incoming.minimized,
                incoming.autostart,
                start_min_pref,
                incoming.mailto.is_some(),
            ) {
                reveal_main_window(app);
            }
            if let Some(mailto) = incoming.mailto {
                dispatch_action(app, PendingDesktopAction::Mailto { payload: mailto });
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_desktop_state,
            probe_server,
            save_profile,
            delete_profile,
            activate_server,
            disconnect_server,
            clear_active_session,
            update_desktop_settings,
            set_autostart_enabled,
            register_global_shortcut,
            check_desktop_updates,
            open_external_url,
            copy_text,
            dismiss_config_recovery_notice,
            sync_mail_snapshot,
            send_test_notification,
            consume_pending_action,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_state,
            standalone_get_info,
            standalone_get_logs,
            standalone_start,
            standalone_stop,
            standalone_restart,
            activate_standalone,
            probe_standalone,
            standalone_update_port,
            standalone_export_master_key,
            standalone_import_master_key,
            standalone_open_data_dir,
        ])
        .setup(move |app| {
            // Register portable per-user HKCU AppUserModelId + icon so WinRT Toast works even uninstalled
            let icon_cache = app
                .path()
                .app_local_data_dir()
                .ok()
                .map(|dir| {
                    let _ = std::fs::create_dir_all(&dir);
                    let icon_file = dir.join("damail-desktop-icon.png");
                    if !icon_file.exists() {
                        let _ = std::fs::write(&icon_file, EMBEDDED_ICON_PNG);
                    }
                    icon_file
                });
            win::ensure_portable_aumid(
                &app.config().identifier,
                APP_TITLE,
                icon_cache.as_deref(),
            );

            let config_dir =
                resolve_validated_env_data_dir().unwrap_or(app.path().app_config_dir()?);
            let config_path = config_dir.join("desktop-config.json");
            #[cfg(target_os = "macos")]
            let cookies_path = config_dir.join("cookies.dat");
            #[cfg(not(target_os = "macos"))]
            let cookies_path = config_dir.join("cookies.dpapi");
            let oauth_cleanup_ledger_path = config_dir.join("oauth-pending-cleanup.json");
            let webview_data_dir = config_dir.join("webview2");
            #[cfg(not(target_os = "macos"))]
            let _ = std::fs::create_dir_all(&webview_data_dir);

            let load_res = DesktopConfig::load_with_recovery(&config_path);
            let mut cfg = load_res.config;
            // On platforms without embedded standalone runtime (e.g. macOS), gracefully normalize legacy `standalone` mode to `remote`.
            if !STANDALONE_SUPPORTED && cfg.mode == ConnectionMode::Standalone {
                cfg.mode = ConnectionMode::Remote;
            }
            let config_recovery_notice = load_res.recovered_from_corrupt.map(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .map(String::from)
                    .unwrap_or_else(|| p.to_string_lossy().into_owned())
            });
            let cookies = Arc::new(load_desktop_store(cookies_path));
            let start_hidden =
                parsed_cli.minimized || (parsed_cli.autostart && cfg.start_minimized);

            #[cfg(feature = "smoke-test")]
            let runtime_override = parsed_cli
                .server_override
                .as_deref()
                .and_then(|u| normalize_server_url(u).ok());
            #[cfg(not(feature = "smoke-test"))]
            let runtime_override: Option<String> = None;

            let saved_bounds = cfg.window_bounds.clone();
            let shortcut_cfg = cfg.shortcuts.clone();

            // Start local loopback gateway reusing persisted preferred port (falls back to :0 on EADDRINUSE)
            let dev_origin = if cfg!(debug_assertions) {
                Some("http://127.0.0.1:1420".to_string())
            } else {
                None
            };
            let assets = Arc::new(TauriAssetSource::new(app.handle().clone()));
            let gateway = tauri::async_runtime::block_on(start_gateway(
                Arc::clone(&cookies),
                assets,
                dev_origin,
                cfg.gateway_port,
            ))
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            // Persist bound gateway port so subsequent launches reuse the same origin and preserve localStorage
            if cfg.gateway_port != Some(gateway.port()) {
                cfg.gateway_port = Some(gateway.port());
                if let Err(err) = cfg.save(&config_path) {
                    eprintln!("[damail-desktop] failed to persist gateway port: {err}");
                }
            }

            let gateway_origin = gateway.origin();
            let bootstrap_url = Url::parse(&gateway.bootstrap_url("/"))
                .expect("valid loopback gateway bootstrap URL");

            // Grant Tauri IPC capabilities STRICTLY to `main` window on our loopback gateway origin
            app.add_capability(
                CapabilityBuilder::new("desktop-gateway")
                    .local(false)
                    .window("main")
                    .remote(format!("{gateway_origin}/*"))
                    .permission("core:window:allow-start-dragging")
                    .permission("core:window:allow-internal-toggle-maximize")
                    .permission("core:event:allow-listen")
                    .permission("core:event:allow-unlisten")
                    .permission("allow-get-desktop-state")
                    .permission("allow-probe-server")
                    .permission("allow-save-profile")
                    .permission("allow-delete-profile")
                    .permission("allow-activate-server")
                    .permission("allow-disconnect-server")
                    .permission("allow-clear-active-session")
                    .permission("allow-update-desktop-settings")
                    .permission("allow-set-autostart-enabled")
                    .permission("allow-register-global-shortcut")
                    .permission("allow-check-desktop-updates")
                    .permission("allow-open-external-url")
                    .permission("allow-copy-text")
                    .permission("allow-dismiss-config-recovery-notice")
                    .permission("allow-sync-mail-snapshot")
                    .permission("allow-send-test-notification")
                    .permission("allow-consume-pending-action")
                    .permission("allow-window-minimize")
                    .permission("allow-window-toggle-maximize")
                    .permission("allow-window-close")
                    .permission("allow-window-state")
                    .permission("allow-standalone-get-info")
                    .permission("allow-standalone-get-logs")
                    .permission("allow-standalone-start")
                    .permission("allow-standalone-stop")
                    .permission("allow-standalone-restart")
                    .permission("allow-activate-standalone")
                    .permission("allow-probe-standalone")
                    .permission("allow-standalone-update-port")
                    .permission("allow-standalone-export-master-key")
                    .permission("allow-standalone-import-master-key")
                    .permission("allow-standalone-open-data-dir"),
            )?;

            let standalone_dir = config_dir.join("standalone");
            let resource_dir = app.path().resource_dir().ok();
            let standalone = Arc::new(StandaloneManager::new(standalone_dir, resource_dir));
            let app_handle_status = app.handle().clone();
            standalone.set_status_callback(Arc::new(move |status| {
                // Sync gateway upstream BEFORE notifying frontend so cold-start Running
                // or restart-error transitions never race against stale upstream routing.
                if let Some(app_state) = app_handle_status.try_state::<AppState>() {
                    if matches!(
                        status,
                        StandaloneStatus::Running { .. }
                            | StandaloneStatus::Stopped
                            | StandaloneStatus::Error { .. }
                    ) {
                        app_state.sync_gateway_upstream();
                    }
                }
                let _ = app_handle_status.emit("desktop:standalone-status", status);
                let _ = app_handle_status.emit("desktop:state-changed", ());
            }));
            let app_handle_size = app.handle().clone();
            standalone.set_size_updated_callback(Arc::new(move || {
                let _ = app_handle_size.emit("desktop:state-changed", ());
            }));

            let should_autostart_standalone = STANDALONE_SUPPORTED
                && cfg.mode == ConnectionMode::Standalone
                && runtime_override.is_none();
            let standalone_autostart_port = cfg.standalone.port;
            let standalone_autostart_dir = cfg.standalone.data_dir.clone();
            let startup_oauth_sweep_targets: Vec<(String, String, String)> = {
                let mut entries: Vec<(String, String, String)> =
                    load_oauth_cleanup_ledger(&oauth_cleanup_ledger_path)
                        .into_iter()
                        .map(|e| (e.domain, e.name, e.path))
                        .collect();
                for profile in &cfg.profiles {
                    if let Ok(parsed) = Url::parse(&profile.url) {
                        if let Some(host) = parsed.host_str() {
                            entries.push((host.to_string(), "dm_session".into(), "/".into()));
                        }
                    }
                }
                entries
            };
            let restore_max_on_reveal = saved_bounds
                .as_ref()
                .map(|b| b.maximized && start_hidden)
                .unwrap_or(false);

            let app_state = AppState {
                config: Mutex::new(cfg),
                config_path,
                oauth_cleanup_ledger_path: oauth_cleanup_ledger_path.clone(),
                webview_data_dir: webview_data_dir.clone(),
                config_recovery_notice: Mutex::new(config_recovery_notice),
                gateway: Arc::clone(&gateway),
                cookies,
                standalone: Arc::clone(&standalone),
                runtime_server_override: Mutex::new(runtime_override),
                shortcut_error: Mutex::new(None),
                tracker: Mutex::new(NotificationTracker::default()),
                pending_actions: Mutex::new(VecDeque::new()),
                unread_total: Mutex::new(0),
                pending_approval_total: Mutex::new(0),
                tray_handles: Mutex::new(None),
                pending_window_bounds: Mutex::new(None),
                bounds_save_gen: AtomicU64::new(0),
                restore_maximized_on_reveal: AtomicBool::new(restore_max_on_reveal),
                quitting: AtomicBool::new(false),
            };
            app_state.sync_gateway_upstream();

            if let Some(mailto) = parsed_cli.mailto.clone() {
                app_state.enqueue_action(PendingDesktopAction::Mailto { payload: mailto });
            }

            app.manage(app_state);

            // Auto-start standalone local engine on cold launch when Standalone mode was active
            if should_autostart_standalone {
                let boot_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let state = boot_handle.state::<AppState>();
                    let start_res = state
                        .standalone
                        .start(
                            standalone_autostart_port,
                            standalone_autostart_dir.as_deref(),
                        )
                        .await;
                    if start_res.is_ok() {
                        state.sync_gateway_upstream();
                        update_tray_and_badge(&boot_handle, 0, 0);
                    }
                    let _ = boot_handle.emit("desktop:state-changed", ());
                });
            }

            let gw_origin_nav = gateway_origin.clone();
            let gw_origin_new = gateway_origin.clone();
            let app_handle_nav = app.handle().clone();
            let app_handle_new = app.handle().clone();

            // Configure main window style per OS:
            // - Windows: frameless native window (`decorations: false` + `shadow: true` + Win11 DWM rounded corners)
            // - macOS: immersive native traffic lights overlaid on our custom titlebar (`TitleBarStyle::Overlay` + `hidden_title(true)`)
            let mut main_builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(bootstrap_url),
            )
            .title(APP_TITLE)
            .inner_size(DEFAULT_WIDTH as f64, DEFAULT_HEIGHT as f64)
            .min_inner_size(MIN_WIDTH as f64, MIN_HEIGHT as f64)
            .visible(!start_hidden)
            .disable_drag_drop_handler();

            #[cfg(target_os = "macos")]
            {
                main_builder = main_builder
                    .decorations(true)
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }
            #[cfg(not(target_os = "macos"))]
            {
                main_builder = main_builder
                    .data_directory(webview_data_dir)
                    .decorations(false)
                    .shadow(true);
            }

            let window = main_builder
                .on_navigation(move |target_url| {
                match classify_navigation(target_url, &gw_origin_nav, false) {
                    NavigationDecision::AllowInWebview => true,
                    NavigationDecision::DownloadInWebview(_) => true,
                    NavigationDecision::OpenSameOriginPopup(_) => {
                        open_restricted_popup(&app_handle_nav, target_url);
                        false
                    }
                    NavigationDecision::OpenExternal(url) => {
                        let _ = win::open_external_browser(&url);
                        false
                    }
                    NavigationDecision::HandleMailto(uri) => {
                        handle_mailto_uri(&app_handle_nav, &uri);
                        false
                    }
                    NavigationDecision::BlockDangerous(_) => false,
                }
            })
            .on_new_window(move |target_url, _features| {
                match classify_navigation(&target_url, &gw_origin_new, true) {
                    NavigationDecision::AllowInWebview => NewWindowResponse::Allow,
                    NavigationDecision::DownloadInWebview(url) => {
                        if let (Some(main_win), Ok(parsed)) =
                            (app_handle_new.get_webview_window("main"), Url::parse(&url))
                        {
                            let _ = main_win.navigate(parsed);
                        }
                        NewWindowResponse::Deny
                    }
                    NavigationDecision::OpenSameOriginPopup(_) => {
                        open_restricted_popup(&app_handle_new, &target_url);
                        NewWindowResponse::Deny
                    }
                    NavigationDecision::OpenExternal(url) => {
                        let _ = win::open_external_browser(&url);
                        NewWindowResponse::Deny
                    }
                    NavigationDecision::HandleMailto(uri) => {
                        handle_mailto_uri(&app_handle_new, &uri);
                        NewWindowResponse::Deny
                    }
                    NavigationDecision::BlockDangerous(_) => NewWindowResponse::Deny,
                }
            })
            .build()?;

            #[cfg_attr(not(target_os = "windows"), allow(unused_mut, unused_variables, unused_assignments))]
            let mut initially_maximized = false;
            if let Some(bounds) = saved_bounds {
                let monitors = collect_monitor_rects(&window);
                let safe = sanitize_window_bounds(&bounds, &monitors);
                let _ = window.set_size(PhysicalSize::new(safe.width, safe.height));
                let _ = window.set_position(PhysicalPosition::new(safe.x, safe.y));
                if safe.maximized && !start_hidden {
                    let _ = window.maximize();
                    initially_maximized = true;
                }
            } else {
                let _ = window.center();
            }

            #[cfg(target_os = "windows")]
            if let Ok(hwnd) = window.hwnd() {
                win::apply_win11_dwm_corners(hwnd.0 as isize, initially_maximized);
            }

            // Unconditionally sweep any leftover OAuth session cookies from prior crashes (`m-4`)
            if !startup_oauth_sweep_targets.is_empty() {
                win::clear_webview_cookies_batch(&window, startup_oauth_sweep_targets);
            }
            save_oauth_cleanup_ledger(&oauth_cleanup_ledger_path, &[]);

            build_tray(app)?;
            update_tray_and_badge(app.handle(), 0, 0);
            let _ = apply_global_shortcut_with_rollback(app.handle(), &shortcut_cfg, None);

            #[cfg(target_os = "macos")]
            {
                let notif_app = app.handle().clone();
                macos::init_notification_delegate(move |act| {
                    let kind = notification_kind_from_hint(&act.kind_hint);
                    handle_toast_activation_event(
                        &notif_app,
                        act.action_arg,
                        &kind,
                        act.thread_id.as_deref(),
                        act.route.as_deref(),
                    );
                });
            }

            #[cfg(feature = "smoke-test")]
            if let Some(ms) = parsed_cli.smoke_exit_after_ms {
                let exit_handle = app.handle().clone();
                let smoke_report_for_exit = parsed_cli.smoke_report_path.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                    if let Some(report_path) = smoke_report_for_exit {
                        let state = exit_handle.state::<AppState>();
                        let report = serde_json::json!({
                            "stage": "exit",
                            "version": app_version(&exit_handle),
                            "gatewayOrigin": state.gateway.origin(),
                            "activeServerUrl": state.active_server_url(),
                            "hasTray": exit_handle.tray_by_id("main-tray").is_some(),
                            "unreadTotal": *state.unread_total.lock().unwrap(),
                            "pendingApprovalTotal": *state.pending_approval_total.lock().unwrap(),
                            "recentCodes": state.tracker.lock().unwrap().recent_codes(),
                        });
                        let _ = std::fs::write(
                            &report_path,
                            serde_json::to_string_pretty(&report).unwrap_or_default(),
                        );
                    }
                    exit_handle
                        .state::<AppState>()
                        .quitting
                        .store(true, Ordering::SeqCst);
                    exit_handle.exit(0);
                });
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if let Some(bounds) = capture_window_bounds(window) {
                        *window
                            .state::<AppState>()
                            .pending_window_bounds
                            .lock()
                            .unwrap() = Some(bounds);
                    }
                    flush_window_bounds_now(window.app_handle());
                    let state = window.state::<AppState>();
                    let quitting = state.quitting.load(Ordering::SeqCst);
                    let close_behavior = state.config().close_behavior;
                    if !quitting && close_behavior == CloseBehavior::MinimizeToTray {
                        api.prevent_close();
                        win::invalidate_taskbar_overlay_cache();
                        let _ = window.hide();
                    }
                }
                WindowEvent::Moved(_) => {
                    schedule_persist_window_bounds(window);
                }
                WindowEvent::Resized(_) => {
                    schedule_persist_window_bounds(window);
                    emit_window_state(window.app_handle(), window);
                }
                WindowEvent::Focused(_) => {
                    emit_window_state(window.app_handle(), window);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building DaMail Desktop");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } => {
            flush_window_bounds_now(app_handle);
            app_handle.state::<AppState>().quitting.store(true, Ordering::SeqCst);
        }
        RunEvent::Exit => {
            flush_window_bounds_now(app_handle);
            app_handle.state::<AppState>().standalone.stop_blocking_for_exit();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                reveal_main_window(app_handle);
            } else if let Some(win) = app_handle.get_webview_window("main") {
                let _ = win.set_focus();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            for url in urls {
                if url.scheme().eq_ignore_ascii_case("mailto") {
                    handle_mailto_uri(app_handle, url.as_str());
                }
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn background_mark_read_posts_real_upstream_contract_and_refreshes_stats() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let mut seen_batch = false;
            let mut seen_stats = false;
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                let lower = req_str.to_ascii_lowercase();
                assert!(lower.contains("x-damail: 1"), "missing x-damail header");
                assert!(
                    lower.contains("cookie: dm_session=test-cookie"),
                    "missing session cookie"
                );
                if req_str.starts_with("POST /api/v1/threads/batch ") {
                    assert!(req_str.contains("\"action\":\"read\""));
                    assert!(req_str.contains("\"th-42\""));
                    seen_batch = true;
                    let body = r#"{"updated":1}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if req_str.starts_with("GET /api/v1/stats ") {
                    seen_stats = true;
                    let body = r#"{"inboxUnreadTotal":3}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
            assert!(seen_batch && seen_stats);
        });

        let base = format!("http://{addr}");
        let (_cookies, unread) = execute_background_mark_read(
            &base,
            Some("dm_session=test-cookie"),
            &["th-42".to_string()],
        )
        .await
        .unwrap();
        assert_eq!(unread, Some(3));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn same_profile_id_changed_origin_never_sends_old_cookie_during_probe() {
        let dir = tempfile::tempdir().unwrap();
        let cookies = load_desktop_store(dir.path().join("cookies.dpapi"));
        cookies
            .apply_set_cookies_for_url(
                "srv-1",
                "http://127.0.0.1:41001/api/auth/login",
                ["dm_session=secret-old-host; Path=/; HttpOnly; Max-Age=3600"],
            )
            .unwrap();

        let mut cfg = DesktopConfig::default();
        cfg.upsert_profile(ServerProfile {
            id: "srv-1".into(),
            name: "Old Corp".into(),
            url: "http://127.0.0.1:41001".into(),
            note: String::new(),
            last_connected_at: None,
            last_status: Some("ok (10ms)".into()),
        });

        // Probing the SAME origin attaches cookie
        assert_eq!(
            resolve_probe_cookie_header(&cfg, &cookies, "http://127.0.0.1:41001", Some("srv-1"))
                .as_deref(),
            Some("dm_session=secret-old-host")
        );

        // Start a real mock server on a DIFFERENT port (different origin) and probe with same profile_id
        let new_host_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let new_port = new_host_listener.local_addr().unwrap().port();
        let new_url = format!("http://127.0.0.1:{new_port}");

        let new_host_srv = tokio::spawn(async move {
            let (mut sock, _) = new_host_listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(
                !req.contains("cookie:") && !req.contains("secret-old-host"),
                "cross-origin probe leaked old Cookie header: {req}"
            );
            let body = r#"{"needsSetup":false,"user":null}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let hdr = resolve_probe_cookie_header(&cfg, &cookies, &new_url, Some("srv-1"));
        assert!(hdr.is_none(), "different origin must not resolve old profile cookie");
        let probe = probe_damail_server_with_cookie(&new_url, hdr.as_deref()).await;
        assert!(probe.ok);
        new_host_srv.await.unwrap();
    }

    #[test]
    fn save_profile_clears_cookie_jar_when_origin_changes_but_keeps_when_same_origin() {
        let dir = tempfile::tempdir().unwrap();
        let cookies = load_desktop_store(dir.path().join("cookies.dpapi"));
        cookies
            .apply_set_cookies_for_url(
                "srv-1",
                "https://mail-a.example/api/auth/login",
                ["dm_session=tok-a; Path=/; HttpOnly; Secure; Max-Age=3600"],
            )
            .unwrap();

        let mut cfg = DesktopConfig::default();
        cfg.upsert_profile(ServerProfile {
            id: "srv-1".into(),
            name: "Mail A".into(),
            url: "https://mail-a.example".into(),
            note: String::new(),
            last_connected_at: Some("ts:100".into()),
            last_status: Some("ok (12ms)".into()),
        });

        // 1. Same origin edit (rename + subpath) preserves cookies and last_status
        let changed1 = apply_save_profile_origin_guard(
            &mut cfg,
            &cookies,
            "srv-1".into(),
            "Mail A Renamed".into(),
            "https://mail-a.example/app".into(),
            "note".into(),
        )
        .unwrap();
        assert!(!changed1);
        assert_eq!(
            cookies
                .cookie_header_for_url("srv-1", "https://mail-a.example/app/api/v1/stats")
                .as_deref(),
            Some("dm_session=tok-a")
        );
        assert_eq!(cfg.profiles[0].last_status.as_deref(), Some("ok (12ms)"));

        // 2. Origin change clears cookies and resets last_status / last_connected_at
        let changed2 = apply_save_profile_origin_guard(
            &mut cfg,
            &cookies,
            "srv-1".into(),
            "Mail B".into(),
            "https://mail-b.example".into(),
            String::new(),
        )
        .unwrap();
        assert!(changed2);
        assert!(cookies.cookie_header_for("srv-1").is_none());
        assert!(cfg.profiles[0].last_status.is_none());
        assert!(cfg.profiles[0].last_connected_at.is_none());
    }

    #[test]
    fn snapshot_matches_active_server_rejects_stale_cross_server_snapshots() {
        assert!(snapshot_matches_active_server(
            "https://mail.a.example/",
            Some("https://mail.a.example")
        ));
        assert!(snapshot_matches_active_server(
            "http://127.0.0.1:8787",
            Some("http://127.0.0.1:8787/")
        ));
        assert!(!snapshot_matches_active_server(
            "https://mail.a.example",
            Some("https://mail.b.example")
        ));
        assert!(!snapshot_matches_active_server(
            "http://127.0.0.1:8787",
            Some("http://127.0.0.1:8788")
        ));
        assert!(!snapshot_matches_active_server("https://mail.a.example", None));
        assert!(!snapshot_matches_active_server("", Some("https://mail.a.example")));
    }

    #[test]
    fn tauri_commands_build_rs_capabilities_and_autogenerated_permissions_stay_in_exact_sync() {
        use std::collections::BTreeSet;

        let build_rs = include_str!("../build.rs");
        let lib_rs = include_str!("lib.rs");

        // 1. Parse `const COMMANDS: &[&str] = &[ ... ];` in build.rs
        let build_block = build_rs
            .split("const COMMANDS: &[&str] = &[")
            .nth(1)
            .and_then(|s| s.split("];").next())
            .expect("COMMANDS array in build.rs");
        let build_cmds: BTreeSet<String> = build_block
            .lines()
            .filter_map(|line| {
                let t = line.trim().trim_end_matches(',');
                t.strip_prefix('"')?.strip_suffix('"').map(String::from)
            })
            .collect();

        // 2. Parse `tauri::generate_handler![ ... ]` in lib.rs
        let handler_block = lib_rs
            .split("tauri::generate_handler![")
            .nth(1)
            .and_then(|s| s.split("])").next())
            .expect("generate_handler! block in lib.rs");
        let handler_cmds: BTreeSet<String> = handler_block
            .lines()
            .filter_map(|line| {
                let t = line.trim().trim_end_matches(',');
                if t.is_empty() || t.starts_with("//") {
                    None
                } else {
                    Some(t.to_string())
                }
            })
            .collect();

        // 3. Parse `.permission("allow-...")` custom command permissions in desktop-gateway capability
        let cap_block = lib_rs
            .split("CapabilityBuilder::new(\"desktop-gateway\")")
            .nth(1)
            .and_then(|s| s.split(")?;").next())
            .expect("desktop-gateway CapabilityBuilder in lib.rs");
        let cap_cmds: BTreeSet<String> = cap_block
            .lines()
            .filter_map(|line| {
                let start = line.find(".permission(\"allow-")?;
                let rest = &line[start + ".permission(\"allow-".len()..];
                let end = rest.find('"')?;
                Some(rest[..end].replace('-', "_"))
            })
            .collect();

        // 4. Enumerate `permissions/autogenerated/*.toml`
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let perm_dir = manifest_dir.join("permissions").join("autogenerated");
        let perm_cmds: BTreeSet<String> = std::fs::read_dir(&perm_dir)
            .expect("permissions/autogenerated directory")
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                name.strip_suffix(".toml").map(String::from)
            })
            .collect();

        assert!(!build_cmds.is_empty());
        assert_eq!(
            build_cmds, handler_cmds,
            "build.rs COMMANDS and lib.rs generate_handler! must match 1:1"
        );
        assert_eq!(
            handler_cmds, cap_cmds,
            "lib.rs generate_handler! and desktop-gateway capability allow-* permissions must match 1:1"
        );
        assert_eq!(
            build_cmds, perm_cmds,
            "build.rs COMMANDS and permissions/autogenerated/*.toml files must match 1:1"
        );
    }

    #[test]
    fn rust_serde_json_fields_match_typescript_types_contract() {
        use std::collections::BTreeSet;

        let ts = include_str!("../../src/types.ts");
        let extract_ts_interface_fields = |iface_name: &str| -> BTreeSet<String> {
            let marker = format!("export interface {iface_name} {{");
            let body = ts
                .split(&marker)
                .nth(1)
                .and_then(|s| s.split("\n}").next())
                .unwrap_or_else(|| panic!("interface {iface_name} not found in desktop/src/types.ts"));
            body.lines()
                .filter_map(|line| {
                    let t = line.trim();
                    if t.is_empty() || t.starts_with("//") || t.starts_with('*') || t.starts_with("/*") {
                        return None;
                    }
                    let key = t.split(':').next()?.trim().trim_end_matches('?');
                    if key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !key.is_empty() {
                        Some(key.to_string())
                    } else {
                        None
                    }
                })
                .collect()
        };
        let json_keys = |val: &serde_json::Value| -> BTreeSet<String> {
            val.as_object()
                .expect("expected JSON object")
                .keys()
                .cloned()
                .collect()
        };

        // 1. DesktopStateResponse <-> DesktopState
        let sample_state = DesktopStateResponse {
            config: DesktopConfig::default(),
            desktop_version: env!("CARGO_PKG_VERSION").into(),
            desktop_repo: DESKTOP_REPO.into(),
            desktop_issues_url: DESKTOP_ISSUES_URL.into(),
            desktop_releases_url: DESKTOP_RELEASES_URL.into(),
            upstream_repo_url: UPSTREAM_REPO_URL.into(),
            platform: current_platform_name().into(),
            standalone_supported: STANDALONE_SUPPORTED,
            shortcut_error: None,
            recent_codes: Vec::new(),
            recent_notifications: Vec::new(),
            unread_total: 0,
            pending_approval_total: 0,
            autostart_actual: false,
            active_server_url: None,
            active_profile_name: None,
            standalone: StandaloneInfo {
                status: StandaloneStatus::Stopped,
                runtime_available: true,
                runtime_error: None,
                configured_port: 8787,
                data_dir: String::new(),
                data_size_bytes: 0,
                mcp_url: "http://127.0.0.1:8787/mcp".into(),
                has_master_key: false,
            },
            config_recovery_notice: None,
        };
        assert_eq!(
            json_keys(&serde_json::to_value(&sample_state).unwrap()),
            extract_ts_interface_fields("DesktopState")
        );

        // 2. StandaloneInfo <-> StandaloneInfo
        assert_eq!(
            json_keys(&serde_json::to_value(&sample_state.standalone).unwrap()),
            extract_ts_interface_fields("StandaloneInfo")
        );

        // 3. DesktopConfig <-> DesktopConfig (excluding Rust-only persisted `windowBounds`)
        let mut cfg_keys = json_keys(&serde_json::to_value(&sample_state.config).unwrap());
        cfg_keys.remove("windowBounds");
        assert_eq!(cfg_keys, extract_ts_interface_fields("DesktopConfig"));

        // 4. ServerProbeResult <-> ServerProbeResult (include redirectedUrl)
        let sample_probe = ServerProbeResult {
            ok: true,
            normalized_url: "https://mail.example.com".into(),
            redirected_url: Some("https://mail2.example.com".into()),
            is_damail: true,
            latency_ms: 10,
            needs_setup: Some(false),
            logged_in: false,
            username: None,
            http_status: Some(200),
            error: None,
        };
        assert_eq!(
            json_keys(&serde_json::to_value(&sample_probe).unwrap()),
            extract_ts_interface_fields("ServerProbeResult")
        );

        // 5. DesktopUpdateInfo <-> DesktopUpdateInfo
        let sample_update = DesktopUpdateInfo {
            current_version: env!("CARGO_PKG_VERSION").into(),
            repo: DESKTOP_REPO.into(),
            latest_version: None,
            has_update: false,
            release_url: None,
            release_notes: None,
            published_at: None,
            error: None,
        };
        assert_eq!(
            json_keys(&serde_json::to_value(&sample_update).unwrap()),
            extract_ts_interface_fields("DesktopUpdateInfo")
        );

        // 6. MailSnapshot <-> MailSnapshot
        let sample_snap = MailSnapshot::default();
        assert_eq!(
            json_keys(&serde_json::to_value(&sample_snap).unwrap()),
            extract_ts_interface_fields("MailSnapshot")
        );

        // 7. WindowStatePayload <-> WindowStatePayload
        let sample_win = WindowStatePayload {
            maximized: false,
            focused: true,
            fullscreen: false,
        };
        assert_eq!(
            json_keys(&serde_json::to_value(&sample_win).unwrap()),
            extract_ts_interface_fields("WindowStatePayload")
        );
    }

    #[test]
    fn tray_menu_strings_and_dynamic_labels_are_fully_bilingual_with_zero_cjk_in_english() {
        let zh_s = tray_strings(true);
        let en_s = tray_strings(false);
        assert_eq!(zh_s.quit, "退出 DaMail Desktop");
        assert_eq!(en_s.quit, "Quit DaMail Desktop");

        let en_all = [
            en_s.status_ready,
            en_s.show,
            en_s.compose,
            en_s.check_now,
            en_s.approvals,
            en_s.toggle_dnd,
            en_s.switch_server,
            en_s.no_saved_servers,
            en_s.notifications,
            en_s.connection,
            en_s.settings,
            en_s.about,
            en_s.quit,
        ];
        for text in en_all {
            assert!(
                !text.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c)),
                "English tray label must contain zero CJK: {text}"
            );
        }

        let (tip, status, approvals, title) =
            format_tray_dynamic_labels(false, "Local Service · 127.0.0.1:8787", true, 3, 2);
        for text in [&tip, &status, &approvals, &title] {
            assert!(
                !text.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c)),
                "English dynamic tray/title label must contain zero CJK: {text}"
            );
        }
        assert!(tip.contains("3 unread") && tip.contains("Do Not Disturb"));
        assert!(approvals.contains("(2)"));
    }

    #[test]
    fn notification_kind_hint_roundtrips_all_variants() {
        for kind in [
            NotificationKind::NewMail,
            NotificationKind::VerificationCode,
            NotificationKind::PendingApproval,
            NotificationKind::DraftFailed,
            NotificationKind::FollowupDue,
            NotificationKind::AccountError,
            NotificationKind::Summary,
        ] {
            let hint = notification_kind_hint(&kind);
            assert_eq!(notification_kind_from_hint(hint), kind);
        }
    }
}
