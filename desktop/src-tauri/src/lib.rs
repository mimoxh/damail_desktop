pub mod config;
pub mod mailto;
pub mod notifications;
pub mod probe;
pub mod tray_icon;
pub mod updates;
pub mod url_guard;
pub mod win;
pub mod window_state;

use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{
    ipc::CapabilityBuilder,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, Url, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

use config::{
    CloseBehavior, ConnectionMode, DesktopConfig, NotificationSettings, ServerProfile,
    ShortcutSettings, WindowBounds,
};
use mailto::{extract_mailto_from_args, parse_mailto, MailtoPayload};
use notifications::{MailSnapshot, NotificationTracker, RecentOtpEntry};
use probe::{probe_damail_server, ServerProbeResult};
use tray_icon::{build_tray_image, TrayBadgeState};
use updates::{
    check_for_desktop_update, DesktopUpdateInfo, DESKTOP_ISSUES_URL, DESKTOP_RELEASES_URL,
    DESKTOP_REPO, UPSTREAM_REPO_URL,
};
use url_guard::{
    canonical_origin, classify_navigation, is_launcher_url, is_workspace_origin_allowed,
    normalize_server_url, NavigationDecision,
};
use window_state::{sanitize_window_bounds, MonitorRect, DEFAULT_HEIGHT, DEFAULT_WIDTH, MIN_HEIGHT, MIN_WIDTH};

const APP_TITLE: &str = "DaMail Desktop";
const BRIDGE_INIT_SCRIPT: &str = include_str!("../assets/bridge.js");

/// Pending action queued by Rust (from tray, notification, or `mailto:` URI) for the WebView bridge.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PendingBridgeAction {
    Compose,
    Mailto { payload: MailtoPayload },
    OpenPendingApprovals,
    OpenThread { thread_id: String },
    CheckNow,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionDiagnostic {
    profile_id: Option<String>,
    profile_name: Option<String>,
    url: String,
    message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LauncherStateResponse {
    config: DesktopConfig,
    view: String,
    desktop_version: String,
    desktop_repo: String,
    desktop_issues_url: String,
    desktop_releases_url: String,
    upstream_repo_url: String,
    shortcut_error: Option<String>,
    diagnostic: Option<ConnectionDiagnostic>,
    recent_codes: Vec<RecentOtpEntry>,
    unread_total: u32,
    pending_approval_total: u32,
    autostart_actual: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeStatusResponse {
    desktop_version: String,
    profile_id: Option<String>,
    profile_name: Option<String>,
    server_url: Option<String>,
    notifications: NotificationSettings,
    recent_codes: Vec<RecentOtpEntry>,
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
struct DesktopSettingsPatch {
    close_behavior: Option<CloseBehavior>,
    start_minimized: Option<bool>,
    notifications: Option<NotificationSettings>,
    shortcuts: Option<ShortcutSettings>,
}

struct TrayHandles {
    status_item: MenuItem<tauri::Wry>,
    approvals_item: MenuItem<tauri::Wry>,
}

struct AppState {
    config: Mutex<DesktopConfig>,
    config_path: PathBuf,
    launcher_url: Mutex<Option<Url>>,
    launcher_view: Mutex<String>,
    diagnostic: Mutex<Option<ConnectionDiagnostic>>,
    shortcut_error: Mutex<Option<String>>,
    granted_origins: Mutex<HashSet<String>>,
    tracker: Mutex<NotificationTracker>,
    pending_actions: Mutex<VecDeque<PendingBridgeAction>>,
    unread_total: Mutex<u32>,
    pending_approval_total: Mutex<u32>,
    tray_handles: Mutex<Option<TrayHandles>>,
    quitting: AtomicBool,
}

impl AppState {
    fn config(&self) -> DesktopConfig {
        self.config.lock().unwrap().clone()
    }

    fn active_server_url(&self) -> Option<String> {
        self.config
            .lock()
            .unwrap()
            .active_profile()
            .map(|p| p.url.clone())
    }

    fn update_config(&self, f: impl FnOnce(&mut DesktopConfig)) -> Result<DesktopConfig, String> {
        let mut cfg = self.config.lock().unwrap();
        f(&mut cfg);
        cfg.save(&self.config_path)?;
        Ok(cfg.clone())
    }

    fn enqueue_action(&self, action: PendingBridgeAction) {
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

/// Strictly verify caller is the built-in local launcher UI.
fn ensure_launcher_origin(window: &WebviewWindow) -> Result<(), String> {
    let current = window
        .url()
        .map_err(|_| "无法验证调用窗口来源".to_string())?;
    if is_launcher_url(&current) {
        Ok(())
    } else {
        Err("安全策略拒绝：该命令仅允许在本地桌面设置页调用".into())
    }
}

/// Strictly verify caller is either the local launcher OR the exact origin of the active saved DaMail server.
fn ensure_workspace_origin(window: &WebviewWindow, state: &AppState) -> Result<(), String> {
    let current = window
        .url()
        .map_err(|_| "无法验证调用窗口来源".to_string())?;
    let active = state.active_server_url();
    if is_workspace_origin_allowed(&current, active.as_deref()) {
        Ok(())
    } else {
        Err("安全策略拒绝：调用方 Origin 不在已保存的 DaMail 服务器白名单内".into())
    }
}

fn reveal_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        let focused = window.is_focused().unwrap_or(false);
        if visible && !minimized && focused {
            let _ = window.hide();
        } else {
            reveal_main_window(app);
        }
    }
}

fn show_launcher(app: &AppHandle, view: &str, diagnostic: Option<ConnectionDiagnostic>) {
    let state = app.state::<AppState>();
    *state.launcher_view.lock().unwrap() = view.to_string();
    *state.diagnostic.lock().unwrap() = diagnostic;

    let url = state
        .launcher_url
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| {
            #[cfg(debug_assertions)]
            {
                Url::parse("http://localhost:1420/").expect("dev launcher url")
            }
            #[cfg(not(debug_assertions))]
            {
                Url::parse("http://tauri.localhost/").expect("prod launcher url")
            }
        });

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.navigate(url);
        let _ = app.emit("desktop:launcher-view", view.to_string());
    }
}

/// Grant narrow, origin-scoped bridge permissions and navigate the main window to the saved DaMail server.
fn navigate_to_workspace(app: &AppHandle, normalized_url: &str) -> Result<(), String> {
    let url = Url::parse(normalized_url).map_err(|_| "无效的服务器地址".to_string())?;
    let origin = canonical_origin(&url).ok_or_else(|| "无法解析服务器 Origin".to_string())?;
    let state = app.state::<AppState>();

    let first_time = state.granted_origins.lock().unwrap().insert(origin.clone());
    if first_time {
        let cap_id = format!("damail-workspace-{}", state.granted_origins.lock().unwrap().len());
        app.add_capability(
            CapabilityBuilder::new(cap_id)
                .local(false)
                .window("main")
                .remote(format!("{origin}/*"))
                .permission("core:event:allow-listen")
                .permission("core:event:allow-unlisten")
                .permission("allow-bridge-get-status")
                .permission("allow-bridge-sync-snapshot")
                .permission("allow-bridge-copy-text")
                .permission("allow-bridge-open-launcher")
                .permission("allow-bridge-consume-pending-action")
                .permission("allow-bridge-report-load-error"),
        )
        .map_err(|e| format!("注册远程安全权限失败: {e}"))?;
    }

    *state.diagnostic.lock().unwrap() = None;
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    window
        .navigate(url)
        .map_err(|e| format!("加载 DaMail 服务器页面失败: {e}"))?;
    Ok(())
}

fn dispatch_action_to_workspace(app: &AppHandle, action: PendingBridgeAction) {
    let state = app.state::<AppState>();
    state.enqueue_action(action);
    let _ = app.emit("desktop:pending-action", ());
}

fn handle_mailto_uri(app: &AppHandle, uri: &str) {
    let Some(payload) = parse_mailto(uri) else {
        return;
    };
    reveal_main_window(app);
    dispatch_action_to_workspace(app, PendingBridgeAction::Mailto { payload });
}

fn update_tray_and_badge(app: &AppHandle, unread: u32, pending: u32) {
    let state = app.state::<AppState>();
    *state.unread_total.lock().unwrap() = unread;
    *state.pending_approval_total.lock().unwrap() = pending;

    let profile_name = state
        .config()
        .active_profile()
        .map(|p| p.name.clone())
        .unwrap_or_else(|| "未连接".into());

    let tooltip = match (unread, pending) {
        (0, 0) => format!("{APP_TITLE} · {profile_name}"),
        (u, 0) => format!("{APP_TITLE} · {u} 封未读"),
        (0, p) => format!("{APP_TITLE} · {p} 封待审批发信"),
        (u, p) => format!("{APP_TITLE} · {u} 封未读 / {p} 封待审批"),
    };

    let status_label = format!("状态：未读 {unread} · 待审批 {pending}");
    let approvals_label = if pending > 0 {
        format!("待审批发信 ({pending})")
    } else {
        "待审批发信".to_string()
    };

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
        let _ = handles.approvals_item.set_text(approvals_label);
    }

    if let Some(window) = app.get_webview_window("main") {
        let title = match (unread, pending) {
            (0, 0) => APP_TITLE.to_string(),
            (u, 0) => format!("({u}) {APP_TITLE}"),
            (0, p) => format!("[待审批 {p}] {APP_TITLE}"),
            (u, p) => format!("({u} · 审批 {p}) {APP_TITLE}"),
        };
        let _ = window.set_title(&title);

        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = window.hwnd() {
            win::set_taskbar_overlay_badge(hwnd.0 as isize, unread, pending);
        }
    }
}

/// Apply or unregister the global show/hide hotkey safely (never panics on conflict).
fn apply_global_shortcut(app: &AppHandle, settings: &ShortcutSettings) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    if !settings.enabled || settings.toggle_window.trim().is_empty() {
        *app.state::<AppState>().shortcut_error.lock().unwrap() = None;
        return Ok(());
    }

    let parsed = Shortcut::from_str(settings.toggle_window.trim()).map_err(|e| {
        let msg = format!("快捷键格式无效（{}）：{e}", settings.toggle_window);
        *app.state::<AppState>().shortcut_error.lock().unwrap() = Some(msg.clone());
        msg
    })?;

    if let Err(e) = gs.on_shortcut(parsed, |app_handle, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            toggle_main_window(app_handle);
        }
    }) {
        let msg = format!(
            "全局快捷键 {} 注册失败（可能已被其他程序占用）：{e}",
            settings.toggle_window
        );
        *app.state::<AppState>().shortcut_error.lock().unwrap() = Some(msg.clone());
        return Err(msg);
    }

    *app.state::<AppState>().shortcut_error.lock().unwrap() = None;
    Ok(())
}

// ───────────────────────── Launcher Commands (Local Origin Only) ─────────────────────────

#[tauri::command]
fn get_launcher_state(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<LauncherStateResponse, String> {
    ensure_launcher_origin(&window)?;
    if let Ok(url) = window.url() {
        *state.launcher_url.lock().unwrap() = Some(url);
    }
    let cfg = state.config();
    let view = state.launcher_view.lock().unwrap().clone();
    let diagnostic = state.diagnostic.lock().unwrap().clone();
    let shortcut_error = state.shortcut_error.lock().unwrap().clone();
    let recent_codes = state.tracker.lock().unwrap().recent_codes();
    let unread_total = *state.unread_total.lock().unwrap();
    let pending_approval_total = *state.pending_approval_total.lock().unwrap();
    let autostart_actual = app.autolaunch().is_enabled().unwrap_or(cfg.autostart);

    Ok(LauncherStateResponse {
        config: cfg,
        view,
        desktop_version: app_version(&app),
        desktop_repo: DESKTOP_REPO.to_string(),
        desktop_issues_url: DESKTOP_ISSUES_URL.to_string(),
        desktop_releases_url: DESKTOP_RELEASES_URL.to_string(),
        upstream_repo_url: UPSTREAM_REPO_URL.to_string(),
        shortcut_error,
        diagnostic,
        recent_codes,
        unread_total,
        pending_approval_total,
        autostart_actual,
    })
}

#[tauri::command]
async fn probe_server(window: WebviewWindow, url: String) -> Result<ServerProbeResult, String> {
    ensure_launcher_origin(&window)?;
    Ok(probe_damail_server(&url).await)
}

#[tauri::command]
fn save_profile(
    window: WebviewWindow,
    state: State<'_, AppState>,
    input: ProfileInput,
) -> Result<DesktopConfig, String> {
    ensure_launcher_origin(&window)?;
    let normalized = normalize_server_url(&input.url)?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err("请填写服务器配置名称".into());
    }

    let id = input
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("srv-{}", now_ms()));

    state.update_config(|cfg| {
        let prev = cfg.profiles.iter().find(|p| p.id == id).cloned();
        let profile = ServerProfile {
            id: id.clone(),
            name: name.to_string(),
            url: normalized,
            note: input.note.trim().to_string(),
            last_connected_at: prev.as_ref().and_then(|p| p.last_connected_at.clone()),
            last_status: prev.as_ref().and_then(|p| p.last_status.clone()),
        };
        cfg.upsert_profile(profile);
        if cfg.active_profile_id.is_none() {
            cfg.active_profile_id = Some(id);
        }
    })
}

#[tauri::command]
fn delete_profile(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
) -> Result<DesktopConfig, String> {
    ensure_launcher_origin(&window)?;
    state.update_config(|cfg| {
        cfg.remove_profile(&id);
    })
}

#[tauri::command]
async fn connect_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
) -> Result<ServerProbeResult, String> {
    ensure_launcher_origin(&window)?;
    let profile = state
        .config()
        .profiles
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| "未找到指定的服务器配置".to_string())?;

    let probe = probe_damail_server(&profile.url).await;
    if !probe.ok {
        let err_msg = probe
            .error
            .clone()
            .unwrap_or_else(|| "无法连接到目标 DaMail 服务器".into());
        let _ = state.update_config(|cfg| {
            if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == id) {
                p.last_status = Some(format!("error: {err_msg}"));
            }
        });
        *state.diagnostic.lock().unwrap() = Some(ConnectionDiagnostic {
            profile_id: Some(profile.id.clone()),
            profile_name: Some(profile.name.clone()),
            url: profile.url.clone(),
            message: err_msg,
        });
        return Ok(probe);
    }

    // Reset notification baseline cleanly when switching active server
    let switched = state.config().active_profile_id.as_deref() != Some(id.as_str());
    if switched {
        state.tracker.lock().unwrap().reset();
    }

    let _ = state.update_config(|cfg| {
        cfg.mode = ConnectionMode::Remote;
        cfg.active_profile_id = Some(id.clone());
        if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == id) {
            p.url = probe.normalized_url.clone();
            p.last_connected_at = Some(iso_now_approx());
            p.last_status = Some(format!("ok ({}ms)", probe.latency_ms));
        }
    });

    navigate_to_workspace(&app, &probe.normalized_url)?;
    update_tray_and_badge(&app, 0, 0);
    Ok(probe)
}

#[tauri::command]
async fn retry_active_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<ServerProbeResult, String> {
    ensure_launcher_origin(&window)?;
    let active_id = state
        .config()
        .active_profile_id
        .ok_or_else(|| "当前没有激活的服务器配置".to_string())?;
    connect_profile(app, window, state, active_id).await
}

#[tauri::command]
fn update_desktop_settings(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    patch: DesktopSettingsPatch,
) -> Result<DesktopConfig, String> {
    ensure_launcher_origin(&window)?;
    let updated = state.update_config(|cfg| {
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
    })?;

    let _ = apply_global_shortcut(&app, &updated.shortcuts);
    Ok(updated)
}

#[tauri::command]
fn set_autostart_enabled(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<bool, String> {
    ensure_launcher_origin(&window)?;
    let manager = app.autolaunch();
    if enabled {
        manager
            .enable()
            .map_err(|e| format!("启用开机自启失败: {e}"))?;
    } else {
        manager
            .disable()
            .map_err(|e| format!("关闭开机自启失败: {e}"))?;
    }
    let actual = manager.is_enabled().unwrap_or(enabled);
    let _ = state.update_config(|cfg| {
        cfg.autostart = actual;
    });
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
    ensure_launcher_origin(&window)?;
    let next = ShortcutSettings {
        enabled,
        toggle_window: shortcut.trim().to_string(),
    };
    apply_global_shortcut(&app, &next)?;
    state.update_config(|cfg| {
        cfg.shortcuts = next.clone();
    })?;
    Ok(next)
}

#[tauri::command]
async fn check_desktop_updates(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<DesktopUpdateInfo, String> {
    ensure_launcher_origin(&window)?;
    Ok(check_for_desktop_update(&app_version(&app)).await)
}

#[tauri::command]
fn open_external_url(window: WebviewWindow, url: String) -> Result<(), String> {
    ensure_launcher_origin(&window)?;
    win::open_external_browser(&url)
}

#[tauri::command]
fn get_recent_codes(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Vec<RecentOtpEntry>, String> {
    ensure_launcher_origin(&window)?;
    Ok(state.tracker.lock().unwrap().recent_codes())
}

#[tauri::command]
fn copy_code_from_launcher(window: WebviewWindow, text: String) -> Result<(), String> {
    ensure_launcher_origin(&window)?;
    win::copy_to_clipboard(&text)
}

// ───────────────────────── Workspace Bridge Commands (Strict Origin Allowlist) ─────────────────────────

#[tauri::command]
fn bridge_get_status(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<BridgeStatusResponse, String> {
    ensure_workspace_origin(&window, &state)?;
    let cfg = state.config();
    let active = cfg.active_profile().cloned();
    let recent_codes = state.tracker.lock().unwrap().recent_codes();
    Ok(BridgeStatusResponse {
        desktop_version: app_version(&app),
        profile_id: active.as_ref().map(|p| p.id.clone()),
        profile_name: active.as_ref().map(|p| p.name.clone()),
        server_url: active.map(|p| p.url),
        notifications: cfg.notifications,
        recent_codes,
    })
}

#[tauri::command]
fn bridge_sync_snapshot(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    snapshot: MailSnapshot,
) -> Result<Vec<RecentOtpEntry>, String> {
    ensure_workspace_origin(&window, &state)?;
    update_tray_and_badge(&app, snapshot.unread_total, snapshot.pending_approval_total);

    let prefs = state.config().notifications;
    let outcome = {
        let mut tracker = state.tracker.lock().unwrap();
        tracker.process_snapshot(&snapshot, &prefs, now_ms())
    };

    if let Some(code) = outcome.auto_copy_code {
        let _ = win::copy_to_clipboard(&code);
    }

    for notif in outcome.notifications {
        let _ = app
            .notification()
            .builder()
            .title(notif.title)
            .body(notif.body)
            .show();
    }

    Ok(state.tracker.lock().unwrap().recent_codes())
}

#[tauri::command]
fn bridge_copy_text(
    window: WebviewWindow,
    state: State<'_, AppState>,
    text: String,
) -> Result<(), String> {
    ensure_workspace_origin(&window, &state)?;
    win::copy_to_clipboard(&text)
}

#[tauri::command]
fn bridge_open_launcher(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    view: Option<String>,
) -> Result<(), String> {
    ensure_workspace_origin(&window, &state)?;
    let target_view = match view.as_deref() {
        Some("settings") => "settings",
        Some("about") => "about",
        _ => "servers",
    };
    show_launcher(&app, target_view, None);
    Ok(())
}

#[tauri::command]
fn bridge_consume_pending_action(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<PendingBridgeAction>, String> {
    ensure_workspace_origin(&window, &state)?;
    Ok(state.pending_actions.lock().unwrap().pop_front())
}

#[tauri::command]
fn bridge_report_load_error(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    message: String,
) -> Result<(), String> {
    ensure_workspace_origin(&window, &state)?;
    let active = state.config().active_profile().cloned();
    show_launcher(
        &app,
        "servers",
        Some(ConnectionDiagnostic {
            profile_id: active.as_ref().map(|p| p.id.clone()),
            profile_name: active.as_ref().map(|p| p.name.clone()),
            url: active.map(|p| p.url).unwrap_or_default(),
            message,
        }),
    );
    Ok(())
}

// ───────────────────────── Tray & Window Lifecycle ─────────────────────────

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let status_item = MenuItem::with_id(app, "status", "状态：准备就绪", false, None::<&str>)?;
    let sep0 = PredefinedMenuItem::separator(app)?;
    let show_item = MenuItem::with_id(app, "show", "打开主窗口", true, None::<&str>)?;
    let compose_item = MenuItem::with_id(app, "compose", "写新邮件", true, None::<&str>)?;
    let check_item = MenuItem::with_id(app, "check_now", "立即检查动态", true, None::<&str>)?;
    let approvals_item = MenuItem::with_id(app, "approvals", "待审批发信", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let settings_item = MenuItem::with_id(app, "settings", "连接与桌面设置...", true, None::<&str>)?;
    let about_item = MenuItem::with_id(app, "about", "关于 DaMail Desktop", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 DaMail Desktop", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &status_item,
            &sep0,
            &show_item,
            &compose_item,
            &check_item,
            &approvals_item,
            &sep1,
            &settings_item,
            &about_item,
            &sep2,
            &quit_item,
        ],
    )?;

    *app.state::<AppState>().tray_handles.lock().unwrap() = Some(TrayHandles {
        status_item,
        approvals_item,
    });

    TrayIconBuilder::with_id("main-tray")
        .icon(build_tray_image(TrayBadgeState::Normal))
        .menu(&menu)
        .tooltip(APP_TITLE)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => reveal_main_window(app),
            "compose" => {
                reveal_main_window(app);
                dispatch_action_to_workspace(app, PendingBridgeAction::Compose);
            }
            "check_now" => {
                dispatch_action_to_workspace(app, PendingBridgeAction::CheckNow);
            }
            "approvals" => {
                reveal_main_window(app);
                dispatch_action_to_workspace(app, PendingBridgeAction::OpenPendingApprovals);
            }
            "settings" => {
                show_launcher(app, "settings", None);
                reveal_main_window(app);
            }
            "about" => {
                show_launcher(app, "about", None);
                reveal_main_window(app);
            }
            "quit" => {
                app.state::<AppState>().quitting.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                reveal_main_window(tray.app_handle());
            }
            _ => {}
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

fn persist_current_window_bounds(window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let Ok(size) = window.inner_size() else {
        return;
    };
    if size.width < MIN_WIDTH || size.height < MIN_HEIGHT {
        return;
    }
    let state = window.state::<AppState>();
    let _ = state.update_config(|cfg| {
        if maximized {
            if let Some(existing) = cfg.window_bounds.as_mut() {
                existing.maximized = true;
            } else {
                cfg.window_bounds = Some(WindowBounds {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    maximized: true,
                });
            }
        } else {
            cfg.window_bounds = Some(WindowBounds {
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                maximized: false,
            });
        }
    });
}

fn extract_arg_value(args: &[String], flag: &str) -> Option<String> {
    let prefix = format!("{flag}=");
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if let Some(rest) = arg.strip_prefix(&prefix) {
            return Some(rest.to_string());
        }
        if arg == flag {
            return iter.next().cloned();
        }
    }
    None
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let raw_args: Vec<String> = std::env::args().collect();
    let start_minimized_cli = win::has_minimized_flag(&raw_args);
    let cli_server_override = win::extract_server_override(&raw_args);
    let initial_mailto = extract_mailto_from_args(&raw_args);
    let smoke_exit_ms = extract_arg_value(&raw_args, "--smoke-exit-after-ms")
        .and_then(|v| v.parse::<u64>().ok());
    let smoke_report_path = extract_arg_value(&raw_args, "--smoke-report");

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            reveal_main_window(app);
            if let Some(mailto) = extract_mailto_from_args(&args) {
                dispatch_action_to_workspace(app, PendingBridgeAction::Mailto { payload: mailto });
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_launcher_state,
            probe_server,
            save_profile,
            delete_profile,
            connect_profile,
            retry_active_profile,
            update_desktop_settings,
            check_desktop_updates,
            open_external_url,
            get_recent_codes,
            copy_code_from_launcher,
            set_autostart_enabled,
            register_global_shortcut,
            bridge_get_status,
            bridge_sync_snapshot,
            bridge_copy_text,
            bridge_open_launcher,
            bridge_consume_pending_action,
            bridge_report_load_error,
        ])
        .setup(move |app| {
            let config_path = app.path().app_config_dir()?.join("desktop-config.json");
            let mut cfg = DesktopConfig::load(&config_path);

            // Optional CLI --server override (useful for enterprise shortcuts or smoke test)
            if let Some(raw_override) = cli_server_override.clone() {
                if let Ok(normalized) = normalize_server_url(&raw_override) {
                    let id = "cli-override".to_string();
                    cfg.upsert_profile(ServerProfile {
                        id: id.clone(),
                        name: "命令行指定服务器".into(),
                        url: normalized,
                        note: "由 --server 参数启动".into(),
                        last_connected_at: None,
                        last_status: None,
                    });
                    cfg.mode = ConnectionMode::Remote;
                    cfg.active_profile_id = Some(id);
                }
            }

            let saved_bounds = cfg.window_bounds.clone();
            let shortcut_cfg = cfg.shortcuts.clone();
            let active_profile_on_boot = if cfg.mode == ConnectionMode::Remote {
                cfg.active_profile().cloned()
            } else {
                None
            };

            let app_state = AppState {
                config: Mutex::new(cfg),
                config_path,
                launcher_url: Mutex::new(None),
                launcher_view: Mutex::new("servers".into()),
                diagnostic: Mutex::new(None),
                shortcut_error: Mutex::new(None),
                granted_origins: Mutex::new(HashSet::new()),
                tracker: Mutex::new(NotificationTracker::default()),
                pending_actions: Mutex::new(VecDeque::new()),
                unread_total: Mutex::new(0),
                pending_approval_total: Mutex::new(0),
                tray_handles: Mutex::new(None),
                quitting: AtomicBool::new(false),
            };

            if let Some(mailto) = initial_mailto.clone() {
                app_state.enqueue_action(PendingBridgeAction::Mailto { payload: mailto });
            }

            app.manage(app_state);

            let app_handle_nav = app.handle().clone();
            let app_handle_new = app.handle().clone();

            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title(APP_TITLE)
                .inner_size(DEFAULT_WIDTH as f64, DEFAULT_HEIGHT as f64)
                .min_inner_size(MIN_WIDTH as f64, MIN_HEIGHT as f64)
                .visible(!start_minimized_cli)
                .disable_drag_drop_handler()
                .initialization_script(BRIDGE_INIT_SCRIPT)
                .on_navigation(move |target_url| {
                    let active = app_handle_nav.state::<AppState>().active_server_url();
                    match classify_navigation(target_url, active.as_deref(), false) {
                        NavigationDecision::AllowInWebview => true,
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
                    let active = app_handle_new.state::<AppState>().active_server_url();
                    match classify_navigation(&target_url, active.as_deref(), true) {
                        NavigationDecision::AllowInWebview => NewWindowResponse::Allow,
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

            // Restore window bounds with multi-monitor off-screen protection
            if let Some(bounds) = saved_bounds {
                let monitors = collect_monitor_rects(&window);
                let safe = sanitize_window_bounds(&bounds, &monitors);
                let _ = window.set_size(PhysicalSize::new(safe.width, safe.height));
                let _ = window.set_position(PhysicalPosition::new(safe.x, safe.y));
                if safe.maximized && !start_minimized_cli {
                    let _ = window.maximize();
                }
            } else {
                let _ = window.center();
            }

            build_tray(app)?;

            // Register global shortcut gracefully (never panic on collision)
            let _ = apply_global_shortcut(app.handle(), &shortcut_cfg);

            // Auto-probe & connect to active remote profile on startup without white-screen risk
            let boot_handle = app.handle().clone();
            let smoke_report_for_boot = smoke_report_path.clone();
            let smoke_probe_holder = std::sync::Arc::new(Mutex::new(None::<ServerProbeResult>));
            let smoke_probe_boot = std::sync::Arc::clone(&smoke_probe_holder);
            tauri::async_runtime::spawn(async move {
                if let Some(profile) = active_profile_on_boot {
                    let probe = probe_damail_server(&profile.url).await;
                    if probe.ok {
                        let _ = navigate_to_workspace(&boot_handle, &probe.normalized_url);
                    } else {
                        let err = probe
                            .error
                            .clone()
                            .unwrap_or_else(|| "服务器暂时无法访问".into());
                        show_launcher(
                            &boot_handle,
                            "servers",
                            Some(ConnectionDiagnostic {
                                profile_id: Some(profile.id.clone()),
                                profile_name: Some(profile.name.clone()),
                                url: profile.url.clone(),
                                message: err,
                            }),
                        );
                    }
                    *smoke_probe_boot.lock().unwrap() = Some(probe);
                }

                if let Some(report_path) = smoke_report_for_boot {
                    let state = boot_handle.state::<AppState>();
                    let report = serde_json::json!({
                        "stage": "boot",
                        "version": app_version(&boot_handle),
                        "probe": *smoke_probe_boot.lock().unwrap(),
                        "shortcutError": *state.shortcut_error.lock().unwrap(),
                        "hasTray": boot_handle.tray_by_id("main-tray").is_some(),
                        "unreadTotal": *state.unread_total.lock().unwrap(),
                        "pendingApprovalTotal": *state.pending_approval_total.lock().unwrap(),
                        "recentCodes": state.tracker.lock().unwrap().recent_codes(),
                    });
                    let _ = std::fs::write(&report_path, serde_json::to_string_pretty(&report).unwrap_or_default());
                }
            });

            if let Some(ms) = smoke_exit_ms {
                let exit_handle = app.handle().clone();
                let smoke_report_for_exit = smoke_report_path.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                    if let Some(report_path) = smoke_report_for_exit {
                        let state = exit_handle.state::<AppState>();
                        let report = serde_json::json!({
                            "stage": "exit",
                            "version": app_version(&exit_handle),
                            "probe": *smoke_probe_holder.lock().unwrap(),
                            "shortcutError": *state.shortcut_error.lock().unwrap(),
                            "hasTray": exit_handle.tray_by_id("main-tray").is_some(),
                            "unreadTotal": *state.unread_total.lock().unwrap(),
                            "pendingApprovalTotal": *state.pending_approval_total.lock().unwrap(),
                            "recentCodes": state.tracker.lock().unwrap().recent_codes(),
                        });
                        let _ = std::fs::write(&report_path, serde_json::to_string_pretty(&report).unwrap_or_default());
                    }
                    exit_handle.state::<AppState>().quitting.store(true, Ordering::SeqCst);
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
                    let state = window.state::<AppState>();
                    let quitting = state.quitting.load(Ordering::SeqCst);
                    let close_behavior = state.config().close_behavior;
                    persist_current_window_bounds(window);
                    if !quitting && close_behavior == CloseBehavior::MinimizeToTray {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    persist_current_window_bounds(window);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building DaMail Desktop");

    app.run(|_app, _event| {});
}
