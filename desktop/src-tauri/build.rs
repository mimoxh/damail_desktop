fn main() {
    const COMMANDS: &[&str] = &[
        "get_desktop_state",
        "probe_server",
        "save_profile",
        "delete_profile",
        "activate_server",
        "disconnect_server",
        "clear_active_session",
        "update_desktop_settings",
        "set_autostart_enabled",
        "register_global_shortcut",
        "check_desktop_updates",
        "open_external_url",
        "copy_text",
        "sync_mail_snapshot",
        "send_test_notification",
        "clear_recent_notifications",
        "consume_pending_action",
        "window_minimize",
        "window_toggle_maximize",
        "window_close",
        "window_state",
    ];

    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS));
    tauri_build::try_build(attributes).expect("failed to configure DaMail Desktop commands");
}
