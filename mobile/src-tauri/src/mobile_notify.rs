//! Mobile local notification & clipboard bridge built on `damail-core::notifications`
//! (`tauri-plugin-notification` + `tauri-plugin-clipboard-manager`).

use damail_core::notifications::OutgoingNotification;
use tauri::AppHandle;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_notification::{NotificationExt, PermissionState};

/// Ensure system notification permission is granted (requesting it when still in Prompt state).
pub fn ensure_notification_permission(app: &AppHandle) -> Result<(), String> {
    let state = app
        .notification()
        .permission_state()
        .map_err(|e| format!("[dm:notify_permission_failed|{e}] Unable to check notification permission"))?;

    match state {
        PermissionState::Granted => Ok(()),
        PermissionState::Denied => Err(
            "[dm:notify_permission_denied] Notification permission is disabled in system settings"
                .into(),
        ),
        PermissionState::Prompt | PermissionState::PromptWithRationale => {
            let next = app.notification().request_permission().map_err(|e| {
                format!("[dm:notify_permission_failed|{e}] Unable to request notification permission")
            })?;
            if matches!(next, PermissionState::Granted) {
                Ok(())
            } else {
                Err(
                    "[dm:notify_permission_denied] Notification permission was not granted"
                        .into(),
                )
            }
        }
    }
}

/// Dispatch a single `OutgoingNotification` via the native mobile notification channel.
pub fn show_mobile_notification(
    app: &AppHandle,
    notif: &OutgoingNotification,
    sound_enabled: bool,
) -> Result<(), String> {
    ensure_notification_permission(app)?;

    let mut builder = app
        .notification()
        .builder()
        .title(&notif.title)
        .body(&notif.body);

    if let Some(ref summary) = notif.attribution {
        builder = builder.summary(summary);
    }
    if sound_enabled {
        builder = builder.sound("default");
    }

    builder
        .show()
        .map_err(|e| format!("[dm:notify_show_failed|{e}] Failed to show system notification"))
}

/// Write UTF-8 text (e.g. an auto-copied or user-tapped verification code) to the OS clipboard.
pub fn write_clipboard_text(app: &AppHandle, text: &str) -> Result<(), String> {
    app.clipboard()
        .write_text(text.to_string())
        .map_err(|e| format!("[dm:clipboard_failed|{e}] Failed to copy to clipboard"))
}
