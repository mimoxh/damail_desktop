//! Local loopback HTTP/SSE reverse-proxy gateway (`127.0.0.1`).
//!
//! Shared by Desktop (Windows & macOS) and Mobile (Android & iOS):
//! - Serves the locally bundled React + Ant Design 6 DaMail frontend from embedded assets
//!   (or proxies to Vite in debug dev mode).
//! - Protects every route with a per-launch random `HttpOnly; SameSite=Strict` gateway cookie
//!   (`dm_gw_auth`) bootstrapped once via `/__desktop_bootstrap` or `/__mobile_bootstrap`,
//!   plus strict `Host`, `Origin`, and `Sec-Fetch-Site` enforcement.
//! - Streams `/api/*`, `/healthz`, and `/mcp/*` transparently to the active DaMail server,
//!   including zero-buffered SSE (`GET /api/v1/events`) with no total read timeout,
//!   streaming AI Assistant POST (`/api/admin/assistant/chat`), and authenticated attachment downloads,
//!   injecting & capturing per-profile origin-bound encrypted cookies.
//! - Provides mobile background-resume self-healing (`ensure_alive`) when iOS/Android OS suspends
//!   or reclaims the local TCP listener socket.

use std::collections::HashSet;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{stream, StreamExt, TryStreamExt};
use http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{combinators::BoxBody, BodyExt, Full, LengthLimitError, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::service::service_fn;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as ServerBuilder;
use rand::Rng;
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::{watch, Semaphore};
use tokio::task::JoinHandle;

use crate::cookie_jar::ProfileCookieStore;

pub const GATEWAY_COOKIE_NAME: &str = "dm_gw_auth";
pub const MAX_PROXY_BODY_BYTES: usize = 128 * 1024 * 1024; // 128 MiB
/// Default preferred loopback port for Desktop (outside Windows ephemeral 49152-65535 range).
pub const DEFAULT_GATEWAY_PORT: u16 = 43871;
/// Default preferred loopback port for Mobile.
pub const MOBILE_DEFAULT_GATEWAY_PORT: u16 = 43873;

const MAX_CONCURRENT_CONNECTIONS: usize = 256;
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(100);
const PROXY_REQUEST_TIMEOUT: Duration = Duration::from_secs(180);
const SSE_IDLE_KEEPALIVE: Duration = Duration::from_secs(25);
const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

/// Hardened Content-Security-Policy applied to embedded frontend HTML served over the loopback gateway.
/// Supports React 19 + Ant Design 6 CSS-in-JS, Tauri v2 IPC (`ipc: http://ipc.localhost https://ipc.localhost`),
/// same-origin API/SSE, sandboxed `srcDoc` email previews, GitHub release/star metadata, and IP geo lookup,
/// while blocking inline script execution (`script-src 'self'`) and framing (`frame-ancestors 'none'`).
pub const GATEWAY_FRONTEND_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost https://api.github.com https://ipwho.is; frame-src 'self' blob: data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

type GatewayBody = BoxBody<Bytes, std::io::Error>;

#[derive(Debug, Clone)]
pub struct ActiveUpstream {
    pub profile_id: String,
    pub base_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayAliveInfo {
    pub url: String,
    pub port: u16,
    pub restarted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap_url: Option<String>,
}

pub trait StaticAssetSource: Send + Sync + 'static {
    fn get(&self, path: &str) -> Option<(Vec<u8>, String)>;
}

pub struct GatewayState {
    port: AtomicU16,
    pub gateway_secret: String,
    boot_tokens: Mutex<HashSet<String>>,
    active_upstream: Mutex<Option<ActiveUpstream>>,
    upstream_gen_tx: watch::Sender<u64>,
    cookies: Arc<ProfileCookieStore>,
    assets: Arc<dyn StaticAssetSource>,
    http_client: reqwest::Client,
    dev_frontend_origin: Option<String>,
    accept_task: Mutex<Option<JoinHandle<()>>>,
    rebind_lock: tokio::sync::Mutex<()>,
}

impl GatewayState {
    pub fn port(&self) -> u16 {
        self.port.load(Ordering::Acquire)
    }

    pub fn host_header(&self) -> String {
        format!("127.0.0.1:{}", self.port())
    }

    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port())
    }

    pub fn issue_boot_token(&self) -> String {
        let token = random_hex(24);
        self.boot_tokens.lock().unwrap().insert(token.clone());
        token
    }

    pub fn bootstrap_url(&self, next_path: &str) -> String {
        let token = self.issue_boot_token();
        let safe_next = sanitize_next_path(next_path);
        format!(
            "http://127.0.0.1:{}/__desktop_bootstrap?token={}&next={}",
            self.port(),
            token,
            percent_encoding::utf8_percent_encode(
                &safe_next,
                percent_encoding::NON_ALPHANUMERIC
            )
        )
    }

    pub fn mobile_bootstrap_url(&self, next_path: &str) -> String {
        let token = self.issue_boot_token();
        let safe_next = sanitize_next_path(next_path);
        format!(
            "http://127.0.0.1:{}/__mobile_bootstrap?token={}&next={}",
            self.port(),
            token,
            percent_encoding::utf8_percent_encode(
                &safe_next,
                percent_encoding::NON_ALPHANUMERIC
            )
        )
    }

    pub fn bump_upstream_generation(&self) {
        self.upstream_gen_tx.send_modify(|g| {
            *g = g.wrapping_add(1);
        });
    }

    pub fn subscribe_upstream_gen(&self) -> watch::Receiver<u64> {
        self.upstream_gen_tx.subscribe()
    }

    pub fn set_active_upstream(&self, upstream: Option<ActiveUpstream>) {
        let changed = {
            let mut guard = self.active_upstream.lock().unwrap();
            let diff = match (&*guard, &upstream) {
                (None, None) => false,
                (Some(a), Some(b)) => a.profile_id != b.profile_id || a.base_url != b.base_url,
                _ => true,
            };
            *guard = upstream;
            diff
        };
        if changed {
            self.bump_upstream_generation();
        }
    }

    pub fn active_upstream(&self) -> Option<ActiveUpstream> {
        self.active_upstream.lock().unwrap().clone()
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http_client
    }

    fn consume_boot_token(&self, token: &str) -> bool {
        self.boot_tokens.lock().unwrap().remove(token)
    }

    async fn probe_local_health(&self) -> bool {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let port = self.port();
        if port == 0 {
            return false;
        }
        let secret = self.gateway_secret.clone();
        let probe = async move {
            let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .ok()?;
            let req = format!(
                "GET /__mobile_health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: {GATEWAY_COOKIE_NAME}={secret}\r\nSec-Fetch-Site: same-origin\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(req.as_bytes()).await.ok()?;
            let mut buf = [0u8; 128];
            let n = stream.read(&mut buf).await.ok()?;
            let head = String::from_utf8_lossy(&buf[..n]);
            Some(head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200"))
        };
        tokio::time::timeout(HEALTH_PROBE_TIMEOUT, probe)
            .await
            .ok()
            .flatten()
            .unwrap_or(false)
    }

    /// Verify the loopback gateway listener is still alive (essential after mobile OS background suspend).
    /// If the listener socket was reclaimed by the OS, cleanly rebinds and returns `restarted = true`
    /// along with a fresh bootstrap URL.
    pub async fn ensure_alive(
        self: &Arc<Self>,
        next_path: &str,
    ) -> Result<GatewayAliveInfo, String> {
        if self.probe_local_health().await {
            let port = self.port();
            return Ok(GatewayAliveInfo {
                url: self.origin(),
                port,
                restarted: false,
                bootstrap_url: None,
            });
        }

        let _guard = self.rebind_lock.lock().await;
        if self.probe_local_health().await {
            let port = self.port();
            return Ok(GatewayAliveInfo {
                url: self.origin(),
                port,
                restarted: false,
                bootstrap_url: None,
            });
        }

        // Stop stale accept task before attempting to rebind the previous port
        let old_handle = self.accept_task.lock().unwrap().take();
        if let Some(handle) = old_handle {
            handle.abort();
            let _ = handle.await;
        }

        let prev_port = self.port();
        let (listener, new_port) = bind_gateway_listener(Some(prev_port)).await?;
        self.port.store(new_port, Ordering::Release);
        spawn_accept_loop(Arc::clone(self), listener);

        let bootstrap = self.mobile_bootstrap_url(next_path);
        Ok(GatewayAliveInfo {
            url: self.origin(),
            port: new_port,
            restarted: true,
            bootstrap_url: Some(bootstrap),
        })
    }

    /// Probe/test helper: simulate the mobile OS reclaiming the listening TCP socket during
    /// background sleep so `ensure_alive` can be exercised end-to-end (used by the HarmonyOS
    /// probe bridge behind the `test-hooks` feature; the existing unit tests also rely on it).
    #[cfg(any(test, feature = "test-hooks"))]
    pub async fn simulate_listener_drop(&self) {
        let old_handle = self.accept_task.lock().unwrap().take();
        if let Some(handle) = old_handle {
            handle.abort();
            let _ = handle.await;
        }
    }
}

fn random_hex(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    rand::rng().fill_bytes(&mut buf);
    let mut out = String::with_capacity(bytes_len * 2);
    for b in buf {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn sanitize_next_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('/') && !trimmed.starts_with("//") && !trimmed.contains('\\') {
        trimmed.to_string()
    } else {
        "/".to_string()
    }
}

fn full_body(data: impl Into<Bytes>) -> GatewayBody {
    Full::new(data.into())
        .map_err(|never| match never {})
        .boxed()
}

fn json_response(status: StatusCode, body: &str) -> Response<GatewayBody> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(full_body(body.to_string()))
        .unwrap()
}

fn text_response(status: StatusCode, body: &str) -> Response<GatewayBody> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(full_body(body.to_string()))
        .unwrap()
}

/// Constant-time ASCII byte equality to avoid timing leaks on gateway cookie verification.
fn ct_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.as_bytes().iter().zip(b.as_bytes().iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Verify the `Host` header strictly matches `127.0.0.1:<gateway_port>` (blocks DNS rebinding).
pub fn verify_gateway_host(headers: &HeaderMap, expected_host: &str) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    host.trim().eq_ignore_ascii_case(expected_host)
}

/// Verify that the request targets our exact loopback `Host`, carries the valid `HttpOnly`
/// gateway cookie, and is strictly same-origin (explicitly rejects both `cross-site` and
/// `same-site` to prevent cross-port cookie sharing on `127.0.0.1`).
pub fn verify_gateway_request(
    headers: &HeaderMap,
    expected_host: &str,
    expected_origin: &str,
    secret: &str,
) -> bool {
    if !verify_gateway_host(headers, expected_host) {
        return false;
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !origin.trim().eq_ignore_ascii_case(expected_origin) {
            return false;
        }
    }
    if let Some(site) = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = site.trim();
        if !trimmed.eq_ignore_ascii_case("same-origin") && !trimmed.eq_ignore_ascii_case("none") {
            return false;
        }
    }
    let Some(cookie_header) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    for pair in cookie_header.split(';') {
        if let Some((k, v)) = pair.trim().split_once('=') {
            if k.trim() == GATEWAY_COOKIE_NAME && ct_eq(v.trim(), secret) {
                return true;
            }
        }
    }
    false
}

fn parse_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(
                    percent_encoding::percent_decode_str(v)
                        .decode_utf8_lossy()
                        .into_owned(),
                );
            }
        }
    }
    None
}

fn is_hop_by_hop_header(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "cookie"
            | "origin"
            | "referer"
            | "content-length"
    )
}

fn is_proxied_path(path: &str) -> bool {
    path == "/healthz"
        || path == "/api"
        || path.starts_with("/api/")
        || path == "/mcp"
        || path.starts_with("/mcp/")
}

/// Streaming / long-poll requests that must not be cut by the 180s total JSON proxy timeout.
/// `/mcp` is always exempt: v0.8.0 `wait_for_email` long-polls (up to 30s per call) and future
/// MCP tools may hold a request open longer than `PROXY_REQUEST_TIMEOUT`.
fn proxy_is_streaming_request(path: &str, headers: &HeaderMap) -> bool {
    path == "/api/v1/events"
        || path == "/api/admin/assistant/chat"
        || path == "/mcp"
        || path.starts_with("/mcp/")
        || headers
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.contains("text/event-stream"))
            .unwrap_or(false)
}

/// Total request timeout for a proxied upstream call (`None` = no total timeout: SSE/streaming/MCP).
fn proxy_request_timeout(path: &str, headers: &HeaderMap) -> Option<Duration> {
    if proxy_is_streaming_request(path, headers) {
        None
    } else {
        Some(PROXY_REQUEST_TIMEOUT)
    }
}

async fn handle_request(
    req: Request<Incoming>,
    state: Arc<GatewayState>,
) -> Result<Response<GatewayBody>, Infallible> {
    let path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();

    let expected_host = state.host_header();
    let expected_origin = state.origin();

    // 1. One-time bootstrap handshake sets HttpOnly SameSite=Strict gateway session cookie
    if path == "/__desktop_bootstrap" || path == "/__mobile_bootstrap" {
        if !verify_gateway_host(req.headers(), &expected_host) {
            return Ok(text_response(StatusCode::FORBIDDEN, "Forbidden"));
        }
        let token = parse_query_param(&query, "token").unwrap_or_default();
        if !state.consume_boot_token(&token) {
            return Ok(text_response(StatusCode::FORBIDDEN, "Forbidden"));
        }
        let next = parse_query_param(&query, "next")
            .map(|n| sanitize_next_path(&n))
            .unwrap_or_else(|| "/".to_string());
        let set_cookie = format!(
            "{GATEWAY_COOKIE_NAME}={}; Path=/; HttpOnly; SameSite=Strict",
            state.gateway_secret
        );
        return Ok(Response::builder()
            .status(StatusCode::FOUND)
            .header(header::SET_COOKIE, set_cookie)
            .header(header::LOCATION, next)
            .header(header::CACHE_CONTROL, "no-store")
            .body(full_body(""))
            .unwrap());
    }

    // 2. Enforce exact Host + gateway cookie + strict same-origin policy on every other request
    if !verify_gateway_request(
        req.headers(),
        &expected_host,
        &expected_origin,
        &state.gateway_secret,
    ) {
        return Ok(text_response(
            StatusCode::FORBIDDEN,
            "Forbidden: DaMail loopback gateway only accepts authenticated WebView requests",
        ));
    }

    // 3. Authenticated internal health endpoint for mobile resume liveness checks
    if path == "/__mobile_health" {
        return Ok(json_response(
            StatusCode::OK,
            &format!(r#"{{"ok":true,"port":{}}}"#, state.port()),
        ));
    }

    // 4. Reverse-proxy /api/*, /healthz, and /mcp/* to active DaMail server
    if is_proxied_path(&path) {
        return Ok(proxy_to_upstream(req, &state).await);
    }

    // 5. Serve built-in static SPA assets (or dev Vite server in debug mode)
    Ok(serve_frontend_asset(req, &state).await)
}

async fn proxy_to_upstream(req: Request<Incoming>, state: &GatewayState) -> Response<GatewayBody> {
    let path = req.uri().path().to_string();
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| path.clone());

    let Some(upstream) = state.active_upstream() else {
        if path == "/api/auth/status" {
            return json_response(
                StatusCode::OK,
                r#"{"needsSetup":false,"user":null,"desktopNoServer":true}"#,
            );
        }
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            r#"{"error":"[dm:gateway_no_server] No active DaMail server configured"}"#,
        );
    };

    let target_url = format!("{}{}", upstream.base_url.trim_end_matches('/'), path_and_query);
    let method = req.method().clone();
    let req_headers = req.headers().clone();

    let mut gen_rx = state.subscribe_upstream_gen();
    let request_gen = *gen_rx.borrow_and_update();

    let is_event_stream_path = path == "/api/v1/events";
    let is_sse = proxy_is_streaming_request(&path, &req_headers);

    if let Some(cl) = req_headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<usize>().ok())
    {
        if cl > MAX_PROXY_BODY_BYTES {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                r#"{"error":"[dm:gateway_body_too_large] Request body exceeds 128 MiB limit"}"#,
            );
        }
    }

    let body_bytes = if matches!(method, Method::GET | Method::HEAD) {
        Bytes::new()
    } else {
        match Limited::new(req.into_body(), MAX_PROXY_BODY_BYTES)
            .collect()
            .await
        {
            Ok(collected) => collected.to_bytes(),
            Err(e) => {
                if e.downcast_ref::<LengthLimitError>().is_some() {
                    return json_response(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        r#"{"error":"[dm:gateway_body_too_large] Request body exceeds 128 MiB limit"}"#,
                    );
                }
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &serde_json::json!({ "error": format!("[dm:gateway_proxy_failed|{e}] Failed to read request body") }).to_string(),
                );
            }
        }
    };

    let Ok(req_method) = reqwest::Method::from_bytes(method.as_str().as_bytes()) else {
        return json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            r#"{"error":"unsupported method"}"#,
        );
    };

    let mut builder = state.http_client.request(req_method, &target_url);
    if let Some(timeout) = proxy_request_timeout(&path, &req_headers) {
        builder = builder.timeout(timeout);
    }

    for (name, val) in &req_headers {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop_header(&lower) {
            continue;
        }
        builder = builder.header(name.as_str(), val.as_bytes());
    }

    if let Some(cookie_hdr) = state
        .cookies
        .cookie_header_for_url(&upstream.profile_id, &target_url)
    {
        builder = builder.header(header::COOKIE, cookie_hdr);
    }

    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes);
    }

    let upstream_resp = if is_sse {
        tokio::select! {
            res = builder.send() => match res {
                Ok(r) => r,
                Err(err) => {
                    let msg = if err.is_timeout() {
                        "[dm:gateway_timeout] Timed out connecting to DaMail server".to_string()
                    } else if err.is_connect() {
                        "[dm:gateway_unreachable] Unable to connect to DaMail server".to_string()
                    } else {
                        format!("[dm:gateway_proxy_failed|{err}] Proxy request failed")
                    };
                    return json_response(
                        StatusCode::BAD_GATEWAY,
                        &serde_json::json!({ "error": msg }).to_string(),
                    );
                }
            },
            _ = gen_rx.changed() => {
                return text_response(StatusCode::SERVICE_UNAVAILABLE, "Upstream switched");
            }
        }
    } else {
        match builder.send().await {
            Ok(r) => r,
            Err(err) => {
                let msg = if err.is_timeout() {
                    "[dm:gateway_timeout] Timed out connecting to DaMail server".to_string()
                } else if err.is_connect() {
                    "[dm:gateway_unreachable] Unable to connect to DaMail server".to_string()
                } else {
                    format!("[dm:gateway_proxy_failed|{err}] Proxy request failed")
                };
                return json_response(
                    StatusCode::BAD_GATEWAY,
                    &serde_json::json!({ "error": msg }).to_string(),
                );
            }
        }
    };

    let current_gen = *state.upstream_gen_tx.borrow();
    let same_generation = current_gen == request_gen;

    if same_generation {
        let set_cookies: Vec<String> = upstream_resp
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok().map(String::from))
            .collect();
        if !set_cookies.is_empty() {
            let _ = state.cookies.apply_set_cookies_for_url(
                &upstream.profile_id,
                &target_url,
                set_cookies,
            );
        }
    }

    let status = StatusCode::from_u16(upstream_resp.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);

    if same_generation && status == StatusCode::UNAUTHORIZED && !path.starts_with("/api/auth/") {
        let _ = state.cookies.clear_profile(&upstream.profile_id);
    }

    let resp_is_sse = is_sse
        || upstream_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.contains("text/event-stream"))
            .unwrap_or(false);

    let mut resp_builder = Response::builder().status(status);

    for (name, val) in upstream_resp.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if lower == "set-cookie"
            || lower == "transfer-encoding"
            || lower == "connection"
            || lower == "keep-alive"
            || lower == "content-length"
        {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(name.as_str().as_bytes()),
            HeaderValue::from_bytes(val.as_bytes()),
        ) {
            resp_builder = resp_builder.header(hn, hv);
        }
    }

    if resp_is_sse {
        resp_builder = resp_builder
            .header(header::CACHE_CONTROL, "no-cache, no-transform")
            .header("x-accel-buffering", "no");

        let byte_stream = Box::pin(upstream_resp.bytes_stream());
        let emit_keepalive = is_event_stream_path;
        let cancelable = stream::unfold((byte_stream, gen_rx), move |(mut s, mut rx)| async move {
            if emit_keepalive {
                tokio::select! {
                    changed = rx.changed() => {
                        let _ = changed;
                        None
                    }
                    next = s.next() => {
                        match next {
                            Some(Ok(chunk)) => Some((Ok(Frame::data(chunk)), (s, rx))),
                            Some(Err(e)) => Some((
                                Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())),
                                (s, rx),
                            )),
                            None => None,
                        }
                    }
                    _ = tokio::time::sleep(SSE_IDLE_KEEPALIVE) => {
                        Some((Ok(Frame::data(Bytes::from_static(b": keepalive\n\n"))), (s, rx)))
                    }
                }
            } else {
                tokio::select! {
                    changed = rx.changed() => {
                        let _ = changed;
                        None
                    }
                    next = s.next() => {
                        match next {
                            Some(Ok(chunk)) => Some((Ok(Frame::data(chunk)), (s, rx))),
                            Some(Err(e)) => Some((
                                Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())),
                                (s, rx),
                            )),
                            None => None,
                        }
                    }
                }
            }
        });
        let body = BodyExt::boxed(StreamBody::new(cancelable));
        return resp_builder.body(body).unwrap_or_else(|_| {
            json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                r#"{"error":"proxy stream error"}"#,
            )
        });
    }

    let stream = upstream_resp
        .bytes_stream()
        .map_ok(Frame::data)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()));
    let body = BodyExt::boxed(StreamBody::new(stream));
    resp_builder.body(body).unwrap_or_else(|_| {
        json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            r#"{"error":"proxy stream error"}"#,
        )
    })
}

async fn serve_frontend_asset(
    req: Request<Incoming>,
    state: &GatewayState,
) -> Response<GatewayBody> {
    let path = req.uri().path();
    let clean = path.trim_start_matches('/');

    if let Some(ref dev_origin) = state.dev_frontend_origin {
        let pq = req
            .uri()
            .path_and_query()
            .map(|x| x.as_str())
            .unwrap_or("/");
        let url = format!("{dev_origin}{pq}");
        if let Ok(resp) = state.http_client.get(&url).send().await {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
            let mut b = Response::builder()
                .status(status)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
            if let Some(ct) = resp.headers().get(header::CONTENT_TYPE) {
                if let Ok(hv) = HeaderValue::from_bytes(ct.as_bytes()) {
                    b = b.header(header::CONTENT_TYPE, hv);
                }
            }
            if let Ok(bytes) = resp.bytes().await {
                return b.body(full_body(bytes)).unwrap();
            }
        }
    }

    let found = state.assets.get(clean).or_else(|| {
        if !clean.contains('.') {
            state.assets.get("index.html")
        } else {
            None
        }
    });

    match found {
        Some((bytes, mime)) => {
            let is_html = mime.to_ascii_lowercase().starts_with("text/html");
            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .header(
                    header::CACHE_CONTROL,
                    if clean.starts_with("assets/") {
                        "public, max-age=31536000, immutable"
                    } else {
                        "no-cache"
                    },
                );
            if is_html {
                builder = builder
                    .header(header::CONTENT_SECURITY_POLICY, GATEWAY_FRONTEND_CSP)
                    .header(header::X_FRAME_OPTIONS, "DENY");
            }
            builder.body(full_body(bytes)).unwrap()
        }
        None => text_response(StatusCode::NOT_FOUND, "Not Found"),
    }
}

/// Bind the local loopback gateway listener on `127.0.0.1`, preferring `preferred_port`
/// (or `DEFAULT_GATEWAY_PORT` on first launch) and falling back cleanly to `:0` on `AddrInUse`.
async fn bind_gateway_listener(preferred_port: Option<u16>) -> Result<(TcpListener, u16), String> {
    let candidate = preferred_port
        .filter(|&p| p >= 1024)
        .unwrap_or(DEFAULT_GATEWAY_PORT);
    let listener = match TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], candidate))).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
            .await
            .map_err(|e| {
                format!(
                    "[dm:gateway_bind_failed|{e}] Failed to bind local loopback gateway port: {e}"
                )
            })?,
    };
    let port = listener
        .local_addr()
        .map_err(|e| {
            format!("[dm:gateway_bind_failed|{e}] Failed to resolve local gateway port: {e}")
        })?
        .port();
    Ok((listener, port))
}

fn is_fatal_listener_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::Interrupted {
        return false;
    }
    #[cfg(unix)]
    if let Some(code) = err.raw_os_error() {
        if code == libc::EBADF || code == libc::EINVAL || code == libc::ENETDOWN {
            return true;
        }
    }
    matches!(
        err.kind(),
        std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::BrokenPipe
    )
}

fn spawn_accept_loop(state: Arc<GatewayState>, mut listener: TcpListener) {
    let accept_state = Arc::clone(&state);
    let conn_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    let handle = tokio::spawn(async move {
        let mut consecutive_errors = 0u32;
        loop {
            let Ok(permit) = Arc::clone(&conn_semaphore).acquire_owned().await else {
                break;
            };
            let stream = match listener.accept().await {
                Ok((stream, _peer)) => {
                    consecutive_errors = 0;
                    stream
                }
                Err(err) => {
                    drop(permit);
                    if err.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    consecutive_errors = consecutive_errors.saturating_add(1);
                    if is_fatal_listener_error(&err) || consecutive_errors >= 5 {
                        let prev = accept_state.port();
                        drop(listener);
                        if let Ok((new_listener, new_port)) = bind_gateway_listener(Some(prev)).await
                        {
                            accept_state.port.store(new_port, Ordering::Release);
                            listener = new_listener;
                            consecutive_errors = 0;
                            continue;
                        }
                        break;
                    }
                    tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                    continue;
                }
            };
            let io = TokioIo::new(stream);
            let svc_state = Arc::clone(&accept_state);
            tokio::spawn(async move {
                let _permit = permit;
                let svc = service_fn(move |req| {
                    let s = Arc::clone(&svc_state);
                    async move { handle_request(req, s).await }
                });
                let _ = ServerBuilder::new(TokioExecutor::new())
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });
    *state.accept_task.lock().unwrap() = Some(handle);
}

/// Spawn the local loopback gateway bound strictly to `127.0.0.1` (reusing `preferred_port` when free).
pub async fn start_gateway(
    cookies: Arc<ProfileCookieStore>,
    assets: Arc<dyn StaticAssetSource>,
    dev_frontend_origin: Option<String>,
    preferred_port: Option<u16>,
) -> Result<Arc<GatewayState>, String> {
    let (listener, port) = bind_gateway_listener(preferred_port).await?;

    let http_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("DaMailClient/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| {
            format!("[dm:gateway_proxy_failed|{e}] Failed to initialize gateway HTTP client: {e}")
        })?;

    let (upstream_gen_tx, _rx) = watch::channel(0u64);

    let state = Arc::new(GatewayState {
        port: AtomicU16::new(port),
        gateway_secret: random_hex(32),
        boot_tokens: Mutex::new(HashSet::new()),
        active_upstream: Mutex::new(None),
        upstream_gen_tx,
        cookies,
        assets,
        http_client,
        dev_frontend_origin,
        accept_task: Mutex::new(None),
        rebind_lock: tokio::sync::Mutex::new(()),
    });

    spawn_accept_loop(Arc::clone(&state), listener);

    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct MemoryAssets;
    impl StaticAssetSource for MemoryAssets {
        fn get(&self, path: &str) -> Option<(Vec<u8>, String)> {
            if path.is_empty() || path == "index.html" {
                Some((
                    b"<!doctype html><html><body>DaMail Core</body></html>".to_vec(),
                    "text/html; charset=utf-8".into(),
                ))
            } else {
                None
            }
        }
    }

    #[tokio::test]
    async fn gateway_enforces_security_and_self_heals_after_listener_drop() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load_sandbox_aes(
            dir.path().join("cookies.dat"),
        ));
        let gw = start_gateway(cookies, Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        // Unauthenticated request -> 403
        let unauth = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::FORBIDDEN);

        // Mobile bootstrap works and sets HttpOnly; SameSite=Strict cookie
        let boot_resp = client
            .get(gw.mobile_bootstrap_url("/mail"))
            .send()
            .await
            .unwrap();
        assert_eq!(boot_resp.status(), StatusCode::FOUND);
        let set_cookie = boot_resp
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(set_cookie.contains("HttpOnly"));
        assert!(set_cookie.contains("SameSite=Strict"));
        let cookie_pair = set_cookie.split(';').next().unwrap().to_string();

        // Cross-origin rejected
        let evil = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header(header::ORIGIN, "https://evil.test")
            .send()
            .await
            .unwrap();
        assert_eq!(evil.status(), StatusCode::FORBIDDEN);

        // Alive check while running -> restarted = false
        let alive1 = gw.ensure_alive("/mail").await.unwrap();
        assert!(!alive1.restarted);
        assert_eq!(alive1.port, gw.port());

        // Simulate OS reclaiming the listening socket during mobile background sleep
        gw.simulate_listener_drop().await;

        // ensure_alive detects dead socket, rebinds, and returns fresh bootstrap_url
        let alive2 = gw.ensure_alive("/mail").await.unwrap();
        assert!(alive2.restarted);
        assert!(alive2.bootstrap_url.is_some());
        assert_eq!(alive2.port, gw.port());

        // Rebound gateway serves requests again
        let ok = client
            .get(format!("{}/__mobile_health", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn gateway_isolates_cookies_across_server_switch_and_streams_ai_chat() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load_sandbox_aes(
            dir.path().join("cookies.dat"),
        ));

        let srv_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port_a = srv_a.local_addr().unwrap().port();
        let task_a = tokio::spawn(async move {
            if let Ok((mut sock, _)) = srv_a.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: dm_session=token_server_A; Path=/; HttpOnly; Max-Age=3600\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let srv_b = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port_b = srv_b.local_addr().unwrap().port();
        let task_b = tokio::spawn(async move {
            if let Ok((mut sock, _)) = srv_b.accept().await {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let leaked_a = req_str.contains("token_server_A");
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"leakedA\":{leaked_a}}}\n\n"
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let gw = start_gateway(Arc::clone(&cookies), Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let boot = client.get(gw.bootstrap_url("/")).send().await.unwrap();
        let gw_cookie = boot
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // Login on Server A
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "srv-a".into(),
            base_url: format!("http://127.0.0.1:{port_a}"),
        }));
        let r_a = client
            .post(format!("{}/api/auth/login", gw.origin()))
            .header(header::COOKIE, &gw_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(r_a.status(), StatusCode::OK);

        // Switch to Server B (even if reusing same profile id, origin differs; here different profile id too)
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "srv-b".into(),
            base_url: format!("http://127.0.0.1:{port_b}"),
        }));
        let r_b = client
            .post(format!("{}/api/admin/assistant/chat", gw.origin()))
            .header(header::COOKIE, &gw_cookie)
            .body(r#"{"prompt":"hi"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(r_b.status(), StatusCode::OK);
        let text_b = r_b.text().await.unwrap();
        assert!(text_b.contains(r#""leakedA":false"#));

        task_a.await.unwrap();
        task_b.await.unwrap();
    }

    /// v0.7.0 servers compress JSON, answer conditional requests, refuse non-POST `/mcp` with 405, bind the
    /// event stream to `?userId=`, and signal an exhausted AI budget through a response header.
    #[tokio::test]
    async fn gateway_keeps_compression_caching_mcp_and_budget_semantics() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load_sandbox_aes(
            dir.path().join("cookies.dat"),
        ));
        // Not a real gzip stream: the gateway must forward the bytes and the header without decoding
        const PACKED: &[u8] = &[0x1f, 0x8b, 0x08, 0x00, 0xff, 0x00, 0x7f];

        let srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = srv.accept().await {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                let (head, body): (&str, &[u8]) = if req.starts_with("get /mcp ") {
                    ("405 Method Not Allowed\r\nAllow: POST\r\nContent-Type: application/json", b"{}")
                } else if req.starts_with("get /api/v1/events?userid=7&inbox=1 ") {
                    ("409 Conflict", b"")
                } else if req.starts_with("get /api/v1/stats ") && req.contains("if-none-match: \"v1\"") {
                    ("304 Not Modified\r\nETag: \"v1\"", b"")
                } else if req.starts_with("get /api/v1/stats ") && req.contains("accept-encoding: gzip, br") {
                    (
                        "200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nVary: Accept-Encoding\r\nETag: \"v1\"",
                        PACKED,
                    )
                } else if req.starts_with("post /api/v1/search/semantic ") && req.contains("x-damail-ai-budget: confirm") {
                    ("200 OK\r\nContent-Type: application/json", b"{}")
                } else if req.starts_with("post /api/v1/search/semantic ") {
                    ("409 Conflict\r\nX-DaMail-AI-Budget: exhausted\r\nContent-Type: application/json", b"{}")
                } else {
                    ("500 Internal Server Error", b"unexpected request")
                };
                let length = if head.starts_with("304") {
                    String::new()
                } else {
                    format!("Content-Length: {}\r\n", body.len())
                };
                let _ = sock
                    .write_all(format!("HTTP/1.1 {head}\r\n{length}Connection: close\r\n\r\n").as_bytes())
                    .await;
                let _ = sock.write_all(body).await;
            }
        });

        let gw = start_gateway(cookies, Arc::new(MemoryAssets), None, Some(0)).await.unwrap();
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "srv".into(),
            base_url: format!("http://127.0.0.1:{port}"),
        }));
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let cookie = format!("{GATEWAY_COOKIE_NAME}={}", gw.gateway_secret);
        let get = |path: &str| client.get(format!("{}{path}", gw.origin())).header(header::COOKIE, &cookie);

        let packed = get("/api/v1/stats").header(header::ACCEPT_ENCODING, "gzip, br").send().await.unwrap();
        assert_eq!(packed.status(), StatusCode::OK);
        assert_eq!(packed.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(packed.headers()[header::VARY], "Accept-Encoding");
        assert_eq!(packed.headers()[header::ETAG], "\"v1\"");
        assert_eq!(packed.bytes().await.unwrap().as_ref(), PACKED);

        let cached = get("/api/v1/stats").header(header::IF_NONE_MATCH, "\"v1\"").send().await.unwrap();
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);

        let mcp = get("/mcp").header(header::ACCEPT, "text/event-stream").send().await.unwrap();
        assert_eq!(mcp.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(mcp.headers()[header::ALLOW], "POST");

        let events = get("/api/v1/events?userId=7&inbox=1").send().await.unwrap();
        assert_eq!(events.status(), StatusCode::CONFLICT);
        assert!(events.bytes().await.unwrap().is_empty());

        let search = || client.post(format!("{}/api/v1/search/semantic", gw.origin())).header(header::COOKIE, &cookie);
        let refused = search().body("{}").send().await.unwrap();
        assert_eq!(refused.status(), StatusCode::CONFLICT);
        assert_eq!(refused.headers()["x-damail-ai-budget"], "exhausted");
        let confirmed = search().header("x-damail-ai-budget", "confirm").body("{}").send().await.unwrap();
        assert_eq!(confirmed.status(), StatusCode::OK);

        // A lazily loaded chunk that is not embedded must be a 404, never the SPA's index.html
        let missing = get("/assets/ComposeDrawer-missing.js").send().await.unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }

    /// v0.8.0 contract: `/mcp` (`get_capabilities` / `wait_for_email`) is never cut by the 180s JSON
    /// proxy timeout, forwards request/response headers (Authorization, Accept, MCP-Protocol-Version,
    /// Mcp-Session-Id, WWW-Authenticate, ...) and streams slow JSON-RPC responses intact.
    #[tokio::test]
    async fn gateway_proxies_slow_mcp_calls_and_preserves_headers() {
        // --- timeout policy ---
        let mut json_only = HeaderMap::new();
        json_only.insert(header::ACCEPT, HeaderValue::from_static("application/json"));
        let mut stream_accept = HeaderMap::new();
        stream_accept.insert(
            header::ACCEPT,
            HeaderValue::from_static("application/json, text/event-stream"),
        );

        assert!(
            PROXY_REQUEST_TIMEOUT >= Duration::from_secs(180),
            "ordinary JSON proxy timeout must stay >= 180s, got {PROXY_REQUEST_TIMEOUT:?}"
        );
        assert_eq!(proxy_request_timeout("/mcp", &stream_accept), None);
        // Even a client that omits text/event-stream must not be cut off mid tool call.
        assert_eq!(proxy_request_timeout("/mcp", &json_only), None);
        assert_eq!(proxy_request_timeout("/mcp/", &json_only), None);
        assert_eq!(proxy_request_timeout("/api/v1/events", &json_only), None);
        assert_eq!(
            proxy_request_timeout("/api/admin/assistant/chat", &json_only),
            None
        );
        assert_eq!(
            proxy_request_timeout("/api/v1/stats", &json_only),
            Some(PROXY_REQUEST_TIMEOUT)
        );
        // Accept: text/event-stream keeps the existing streaming exemption for other paths.
        assert_eq!(proxy_request_timeout("/api/v1/stats", &stream_accept), None);
        assert!(proxy_is_streaming_request("/mcp", &json_only));

        // --- end-to-end through the gateway with a stub upstream ---
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load_sandbox_aes(
            dir.path().join("cookies.dat"),
        ));
        let srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = srv.local_addr().unwrap().port();
        let upstream_task = tokio::spawn(async move {
            async fn read_request(sock: &mut tokio::net::TcpStream) -> (String, String) {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end = loop {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break buf.len();
                    }
                    buf.extend_from_slice(&tmp[..n]);
                };
                let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let content_length = head
                    .lines()
                    .find_map(|line| {
                        let lower = line.to_ascii_lowercase();
                        lower
                            .strip_prefix("content-length:")
                            .and_then(|v| v.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                while buf.len() < header_end + 4 + content_length {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body_end = (header_end + 4 + content_length).min(buf.len());
                let body = String::from_utf8_lossy(&buf[header_end + 4..body_end]).to_string();
                (head, body)
            }

            // Request 1: initialize / tools request answered immediately.
            let Ok((mut sock1, _)) = srv.accept().await else {
                return String::new();
            };
            let (head1, body1) = read_request(&mut sock1).await;
            let resp1 = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","serverInfo":{"name":"damail","version":"0.8.0"},"capabilities":{"tools":{}}}}"#;
            let reply1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: srv-session-9\r\nWWW-Authenticate: Bearer resource_metadata=\"http://127.0.0.1/.well-known/oauth-protected-resource\"\r\nX-Upstream-Echo: keep-me\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp1.len(),
                resp1
            );
            let _ = sock1.write_all(reply1.as_bytes()).await;
            let _ = sock1.flush().await;

            // Request 2: slow wait_for_email tool call (upstream delays ~1.2s).
            let Ok((mut sock2, _)) = srv.accept().await else {
                return format!("{head1}\n---BODY1---\n{body1}");
            };
            let (head2, body2) = read_request(&mut sock2).await;
            tokio::time::sleep(Duration::from_millis(1200)).await;
            let resp2 = r#"{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\"matched\":false}"}],"structuredContent":{"matched":false,"message_id":null,"last_sync_at":null,"waited_ms":1200}}}"#;
            let reply2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp2.len(),
                resp2
            );
            let _ = sock2.write_all(reply2.as_bytes()).await;
            let _ = sock2.flush().await;
            format!("{head1}\n---BODY1---\n{body1}\n===REQ2===\n{head2}\n---BODY2---\n{body2}")
        });

        let gw = start_gateway(cookies, Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "srv-mcp".into(),
            base_url: format!("http://127.0.0.1:{port}"),
        }));
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let cookie = format!("{GATEWAY_COOKIE_NAME}={}", gw.gateway_secret);

        // 1. initialize / tools request: request + response headers must pass through verbatim.
        let r1 = client
            .post(format!("{}/mcp", gw.origin()))
            .header(header::COOKIE, &cookie)
            .header(header::AUTHORIZATION, "Bearer dm_test_key_123")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header(header::CONTENT_TYPE, "application/json")
            .header("MCP-Protocol-Version", "2025-06-18")
            .header("Mcp-Session-Id", "client-session-1")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verify","version":"1.0"}}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::OK);
        assert_eq!(r1.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(r1.headers()["mcp-session-id"], "srv-session-9");
        assert_eq!(r1.headers()["x-upstream-echo"], "keep-me");
        assert!(r1.headers()[header::WWW_AUTHENTICATE]
            .to_str()
            .unwrap()
            .contains("resource_metadata"));
        let body1 = r1.text().await.unwrap();
        assert!(body1.contains(r#""version":"0.8.0""#), "body1={body1}");

        // 2. slow wait_for_email tool call: gateway must wait and pass the JSON-RPC result through.
        let started = tokio::time::Instant::now();
        let r2 = client
            .post(format!("{}/mcp", gw.origin()))
            .header(header::COOKIE, &cookie)
            .header(header::AUTHORIZATION, "Bearer dm_test_key_123")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header(header::CONTENT_TYPE, "application/json")
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wait_for_email","arguments":{"account_id":1,"after":"2026-12-30T00:00:00Z","timeout_seconds":30}}}"#)
            .send()
            .await
            .unwrap();
        let elapsed = started.elapsed();
        assert_eq!(r2.status(), StatusCode::OK);
        let body2 = r2.text().await.unwrap();
        assert!(
            elapsed >= Duration::from_millis(1000),
            "gateway must wait for slow /mcp responses, waited {elapsed:?}"
        );
        assert!(body2.contains(r#""matched":false"#), "body2={body2}");
        assert!(body2.contains(r#""waited_ms":1200"#), "body2={body2}");

        let seen = upstream_task.await.unwrap();
        let all = seen.to_ascii_lowercase();
        assert!(
            seen.to_ascii_lowercase().starts_with("post /mcp http/1.1"),
            "upstream request line/headers:\n{seen}"
        );
        assert!(all.contains("authorization: bearer dm_test_key_123"), "missing Authorization:\n{seen}");
        assert!(
            all.contains("accept: application/json, text/event-stream"),
            "missing Accept:\n{seen}"
        );
        assert!(all.contains("content-type: application/json"), "missing Content-Type:\n{seen}");
        assert!(
            all.contains("mcp-protocol-version: 2025-06-18"),
            "missing MCP-Protocol-Version:\n{seen}"
        );
        assert!(
            all.contains("mcp-session-id: client-session-1"),
            "missing Mcp-Session-Id:\n{seen}"
        );
        assert!(all.contains("initialize"), "first body must carry the JSON-RPC initialize payload");
        assert!(all.contains("wait_for_email"), "second body must carry the wait_for_email tool call");
    }
}
