//! HarmonyOS N-API bridge for the DaMail MVP (single HAP serving both the mobile and desktop UI
//! shells from the unmodified `mobile/src` / `desktop/src` sources).
//!
//! Rust owns:
//! - the `damail-core` loopback gateway (`127.0.0.1`) + disk-backed static assets (mobile/desktop
//!   Vite builds + hidden `/__probe/` debug self-check page),
//! - remote profile configuration (`config.json`), origin-isolated cookies encrypted with the
//!   32-byte master key supplied by HarmonyOS Asset Store Kit (`DMCOOK2\0` AES-256-GCM),
//! - the full mobile (18) + desktop remote command surface consumed through the JS bridge shim,
//! - the notification tracker (`damail_core::notifications`) emitting effects for ArkTS
//!   (`@ohos.notificationManager`, clipboard, badge, JS events),
//! - a hidden mock upstream used only by the debug probe page for SSE / streaming / inline PNG
//!   assertions.
//!
//! ArkTS owns system capabilities that N-API cannot reach: Asset Store Kit master key, rawfile
//! asset copying, `notificationManager`, `pasteboard`, `DocumentViewPicker`, `want`/`startAbility`,
//! `@ohos.window` insets and lifecycle callbacks.

mod asset_cipher;
mod assets;
mod commands;
mod config;
mod mock_upstream;

#[cfg(target_env = "ohos")]
mod bridge {
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Duration;

    use napi_derive_ohos::napi;
    use napi_ohos::bindgen_prelude::Result;
    use serde_json::{json, Value};

    use crate::assets::SHELL_MOBILE;
    use crate::commands::{self, AppState, Envelope};

    static STATE: OnceLock<Mutex<Option<Arc<AppState>>>> = OnceLock::new();

    fn slot() -> &'static Mutex<Option<Arc<AppState>>> {
        STATE.get_or_init(|| Mutex::new(None))
    }

    fn current() -> Option<Arc<AppState>> {
        slot().lock().unwrap().clone()
    }

    fn err_json(message: impl Into<String>) -> String {
        json!({ "ok": false, "error": message.into() }).to_string()
    }

    /// Start the gateway + host state with the Asset-issued 32-byte master key (64 hex chars).
    /// Returns JSON: `{ ok, port, origin, bootstrapUrl, shell }` or `{ ok:false, error }`.
    #[napi]
    pub fn harmony_start(
        data_dir: String,
        web_assets_dir: String,
        preferred_port: Option<u32>,
        master_key_hex: String,
        initial_shell: Option<String>,
    ) -> String {
        let shell = initial_shell.unwrap_or_else(|| SHELL_MOBILE.to_string());
        match AppState::new(
            data_dir.into(),
            web_assets_dir.into(),
            preferred_port.map(|p| p as u16),
            &master_key_hex,
            &shell,
        ) {
            Ok(state) => {
                let info = json!({
                    "ok": true,
                    "port": state.gateway.port(),
                    "origin": state.gateway.origin(),
                    "bootstrapUrl": state.gateway.mobile_bootstrap_url("/"),
                    "shell": state.assets.shell(),
                });
                *slot().lock().unwrap() = Some(state);
                info.to_string()
            }
            Err(error) => err_json(error),
        }
    }

    /// Dispatch one Tauri-style command. Returns an `Envelope` JSON string:
    /// `{ ok, value?, error?, effects? }`.
    #[napi]
    pub fn harmony_invoke(command: String, shell: String, args_json: String) -> String {
        dispatch_envelope_json(command, shell, args_json)
    }

    fn dispatch_envelope_json(command: String, shell: String, args_json: String) -> String {
        let args: Value = serde_json::from_str(&args_json).unwrap_or(Value::Null);
        let Some(state) = current() else {
            return serde_json::to_string(&Envelope::err(
                "[dm:gateway_not_started] Local gateway has not been started",
            ))
            .unwrap();
        };
        let envelope = commands::dispatch(&state, &shell, &command, &args);
        serde_json::to_string(&envelope)
            .unwrap_or_else(|_| r#"{"ok":false,"error":"[dm:serialize_failed] Failed to encode response"}"#.to_string())
    }

    struct InvokeTask {
        command: String,
        shell: String,
        args_json: String,
    }

    impl napi_ohos::Task for InvokeTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> Result<Self::Output> {
            Ok(dispatch_envelope_json(
                self.command.clone(),
                self.shell.clone(),
                self.args_json.clone(),
            ))
        }

        fn resolve(&mut self, _env: napi_ohos::Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(output)
        }
    }

    /// Async variant of `harmony_invoke`: the dispatch runs on a libuv worker thread so network
    /// round-trips (background mark-read, probing) never block the ArkTS UI thread.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn harmony_invoke_async(
        command: String,
        shell: String,
        args_json: String,
    ) -> napi_ohos::bindgen_prelude::AsyncTask<InvokeTask> {
        napi_ohos::bindgen_prelude::AsyncTask::new(InvokeTask {
            command,
            shell,
            args_json,
        })
    }

    /// Switch the active UI shell (`mobile` | `desktop`), leave probe mode and issue a fresh
    /// one-time bootstrap URL for `next_path`.
    #[napi]
    pub fn harmony_switch_shell(shell: String, next_path: Option<String>) -> String {
        let Some(state) = current() else {
            return err_json("[dm:gateway_not_started] Local gateway has not been started");
        };
        let next = next_path.unwrap_or_else(|| "/".to_string());
        let active = state.assets.set_shell(&shell);
        state.exit_probe_mode();
        let bootstrap = state.gateway.mobile_bootstrap_url(&next);
        json!({
            "ok": true,
            "shell": active,
            "port": state.gateway.port(),
            "bootstrapUrl": bootstrap,
        })
        .to_string()
    }

    /// Set active shell without issuing a bootstrap URL (used before starting the gateway).
    #[napi]
    pub fn harmony_set_shell(shell: String) -> String {
        match current() {
            Some(state) => json!({ "ok": true, "shell": state.assets.set_shell(&shell) }).to_string(),
            None => err_json("[dm:gateway_not_started] Local gateway has not been started"),
        }
    }

    #[napi]
    pub fn harmony_bootstrap_url(next_path: Option<String>) -> String {
        let Some(state) = current() else {
            return err_json("[dm:gateway_not_started] Local gateway has not been started");
        };
        let next = next_path.unwrap_or_else(|| "/".to_string());
        json!({
            "ok": true,
            "bootstrapUrl": state.gateway.mobile_bootstrap_url(&next),
            "shell": state.assets.shell(),
        })
        .to_string()
    }

    #[napi]
    pub fn harmony_enter_probe_mode() -> String {
        let Some(state) = current() else {
            return err_json("[dm:gateway_not_started] Local gateway has not been started");
        };
        match state.enter_probe_mode() {
            Ok(()) => json!({ "ok": true }).to_string(),
            Err(error) => err_json(error),
        }
    }

    #[napi]
    pub fn harmony_exit_probe_mode() -> String {
        if let Some(state) = current() {
            state.exit_probe_mode();
        }
        json!({ "ok": true }).to_string()
    }

    /// Probe helper: verify / re-arm the gateway listener (used by ArkTS `onForeground` and the
    /// hidden probe). Returns `GatewayAliveInfo` JSON (`{url, port, restarted, bootstrapUrl?}`).
    #[napi]
    pub fn harmony_ensure_alive(next_path: Option<String>) -> String {
        let Some(state) = current() else {
            return json!({ "error": "[dm:gateway_not_started] Local gateway has not been started" }).to_string();
        };
        let path = next_path.unwrap_or_else(|| "/".to_string());
        match commands::runtime().block_on(state.gateway.ensure_alive(&path)) {
            Ok(info) => serde_json::to_value(info).unwrap_or_else(|_| json!({})).to_string(),
            Err(error) => json!({ "error": error }).to_string(),
        }
    }

    /// Probe helper: abort the gateway accept loop without discarding state so `ensure_alive`
    /// deterministically rebinds (enabled by damail-core's empty `test-hooks` feature).
    #[napi]
    pub fn harmony_simulate_drop() -> String {
        let Some(state) = current() else {
            return json!({ "ok": false, "error": "gateway not started" }).to_string();
        };
        commands::runtime().block_on(state.gateway.simulate_listener_drop());
        json!({ "ok": true }).to_string()
    }

    /// Health probe of `/__mobile_health` without rebinding. Returns `{running, healthy, port, origin, detail}`.
    #[napi]
    pub fn harmony_health() -> String {
        let Some(state) = current() else {
            return json!({ "running": false, "healthy": false, "port": 0, "origin": "", "detail": "not started" }).to_string();
        };
        let port = state.gateway.port();
        let origin = state.gateway.origin();
        let (healthy, detail) = commands::runtime().block_on(async {
            let client = match damail_core::reqwest::Client::builder()
                .timeout(Duration::from_millis(1500))
                .redirect(damail_core::reqwest::redirect::Policy::none())
                .build()
            {
                Ok(client) => client,
                Err(err) => return (false, format!("client init failed: {err}")),
            };
            match client
                .get(format!("{origin}/__mobile_health"))
                .header("Cookie", format!("dm_gw_auth={}", state.gateway.gateway_secret))
                .send()
                .await
            {
                Ok(resp) => (resp.status().is_success(), format!("HTTP {}", resp.status().as_u16())),
                Err(err) => (false, format!("health probe failed: {err}")),
            }
        });
        json!({
            "running": true,
            "healthy": healthy,
            "port": port,
            "origin": origin,
            "detail": detail,
        })
        .to_string()
    }

    /// Prepare an authenticated attachment download into the sandbox cache directory.
    #[napi]
    pub fn harmony_prepare_download(url: String) -> String {
        let Some(state) = current() else {
            return err_json("[dm:gateway_not_started] Local gateway has not been started");
        };
        match commands::prepare_download(&state, &url) {
            Ok(info) => json!({ "ok": true, "info": info }).to_string(),
            Err(error) => err_json(error),
        }
    }

    /// Validate an external http(s) URL with `damail_core::url_guard`.
    #[napi]
    pub fn harmony_validate_external_url(url: String) -> String {
        match damail_core::url_guard::validate_external_http_url(&url) {
            Ok(safe) => json!({ "ok": true, "url": safe }).to_string(),
            Err(error) => err_json(error),
        }
    }

    /// Stop the gateway accept task + hidden mock upstream and drop host state.
    #[napi]
    pub fn harmony_stop() -> String {
        if let Some(state) = slot().lock().unwrap().take() {
            if let Some(mock) = state.mock_upstream.lock().unwrap().take() {
                mock.stop();
            }
            commands::runtime().block_on(state.gateway.simulate_listener_drop());
            json!({ "ok": true }).to_string()
        } else {
            json!({ "ok": false, "error": "gateway not started" }).to_string()
        }
    }

    /// Raw dispatch for unit-level smoke tests from ArkTS (`harmony_invoke` alias kept separate so
    /// instrumentation clearly distinguishes synthetic commands).
    #[napi]
    pub fn harmony_root_health() -> Result<String> {
        Ok(harmony_health())
    }
}
