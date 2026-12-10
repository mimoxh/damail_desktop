fn main() {
    const COMMANDS: &[&str] = &[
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

    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS));
    tauri_build::try_build(attributes).expect("failed to configure DaMail Mobile commands");
}
