fn main() {
    const COMMANDS: &[&str] = &[
        // Launcher & settings commands (local launcher origin only)
        "get_launcher_state",
        "probe_server",
        "save_profile",
        "delete_profile",
        "connect_profile",
        "retry_active_profile",
        "update_desktop_settings",
        "check_desktop_updates",
        "open_external_url",
        "get_recent_codes",
        "copy_code_from_launcher",
        "set_autostart_enabled",
        "register_global_shortcut",
        // Narrow workspace bridge commands (active saved DaMail server origin only)
        "bridge_get_status",
        "bridge_sync_snapshot",
        "bridge_copy_text",
        "bridge_open_launcher",
        "bridge_consume_pending_action",
        "bridge_report_load_error",
    ];

    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS));
    tauri_build::try_build(attributes).expect("failed to configure DaMail Desktop commands");
}
