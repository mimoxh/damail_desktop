//! Local loopback HTTP/SSE reverse-proxy gateway (`127.0.0.1:0`).
//!
//! Architecture:
//! - Serves the locally bundled React + Ant Design 6 DaMail frontend from Tauri's embedded assets
//!   (or proxies to Vite in debug dev mode), giving instant startup with zero cross-origin flash.
//! - Protects every route with a per-launch random `HttpOnly; SameSite=Strict` gateway cookie
//!   (`dm_gw_auth`) bootstrapped once via `/__desktop_bootstrap?token=...`, plus strict `Origin`
//!   and `Sec-Fetch-Site` enforcement so external browser tabs on the machine receive `403`.
//! - Streams `/api/*` and `/healthz` transparently to the currently active remote DaMail server,
//!   including zero-buffered SSE (`GET /api/v1/events`) and authenticated attachment downloads,
//!   automatically injecting & capturing per-profile DPAPI-encrypted cookies.

use std::collections::HashSet;
use std::convert::Infallible;
use std::net::SocketAddr;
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
use tauri::AppHandle;
use tokio::net::TcpListener;
use tokio::sync::{watch, Semaphore};

use crate::cookie_jar::ProfileCookieStore;

pub const GATEWAY_COOKIE_NAME: &str = "dm_gw_auth";
pub const MAX_PROXY_BODY_BYTES: usize = 128 * 1024 * 1024; // 128 MiB
/// Default preferred loopback port (outside Windows ephemeral 49152-65535 range) so WebView2
/// keeps a stable origin across launches and retains all upstream localStorage preferences.
pub const DEFAULT_GATEWAY_PORT: u16 = 43871;
const MAX_CONCURRENT_CONNECTIONS: usize = 256;
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(100);
const PROXY_REQUEST_TIMEOUT: Duration = Duration::from_secs(180);

/// Hardened Content-Security-Policy applied to embedded frontend HTML served over the loopback gateway.
/// Supports React 19 + Ant Design 6 CSS-in-JS, Tauri v2 IPC (`ipc: http://ipc.localhost`), same-origin
/// API/SSE, sandboxed `srcDoc` email previews, GitHub release/star metadata, and IP geo lookup, while
/// blocking inline script execution (`script-src 'self'`) and framing (`frame-ancestors 'none'`).
pub const GATEWAY_FRONTEND_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' ipc: http://ipc.localhost https://api.github.com https://ipwho.is; frame-src 'self' blob: data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

type GatewayBody = BoxBody<Bytes, std::io::Error>;

#[derive(Debug, Clone)]
pub struct ActiveUpstream {
    pub profile_id: String,
    pub base_url: String,
}

pub trait StaticAssetSource: Send + Sync + 'static {
    fn get(&self, path: &str) -> Option<(Vec<u8>, String)>;
}

pub struct TauriAssetSource {
    app: AppHandle,
}

impl TauriAssetSource {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl StaticAssetSource for TauriAssetSource {
    fn get(&self, path: &str) -> Option<(Vec<u8>, String)> {
        let clean = path.trim_start_matches('/');
        let key = if clean.is_empty() { "index.html" } else { clean };
        let asset = self.app.asset_resolver().get(key.to_string())?;
        Some((asset.bytes, asset.mime_type))
    }
}

pub struct GatewayState {
    pub port: u16,
    pub gateway_secret: String,
    boot_tokens: Mutex<HashSet<String>>,
    active_upstream: Mutex<Option<ActiveUpstream>>,
    upstream_gen_tx: watch::Sender<u64>,
    cookies: Arc<ProfileCookieStore>,
    assets: Arc<dyn StaticAssetSource>,
    http_client: reqwest::Client,
    dev_frontend_origin: Option<String>,
}

impl GatewayState {
    pub fn host_header(&self) -> String {
        format!("127.0.0.1:{}", self.port)
    }

    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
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
            self.port,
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

    fn consume_boot_token(&self, token: &str) -> bool {
        self.boot_tokens.lock().unwrap().remove(token)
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

async fn handle_request(
    req: Request<Incoming>,
    state: Arc<GatewayState>,
) -> Result<Response<GatewayBody>, Infallible> {
    let path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();

    let expected_host = state.host_header();
    let expected_origin = state.origin();

    // 1. One-time bootstrap handshake sets HttpOnly SameSite=Strict gateway session cookie
    if path == "/__desktop_bootstrap" {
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
            "Forbidden: DaMail Desktop loopback gateway only accepts authenticated desktop WebView requests",
        ));
    }

    // 3. Reverse-proxy /api/* and /healthz to active remote DaMail server
    if is_proxied_path(&path) {
        return Ok(proxy_to_upstream(req, &state).await);
    }

    // 4. Serve built-in static SPA assets (or dev Vite server in debug mode)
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

    let is_sse = path == "/api/v1/events"
        || req_headers
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.contains("text/event-stream"))
            .unwrap_or(false);

    // Fast-reject declared Content-Length exceeding MAX_PROXY_BODY_BYTES before buffering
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

    // Collect body with explicit MAX_PROXY_BODY_BYTES cap (supports large attachments while preventing OOM)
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
        return json_response(StatusCode::METHOD_NOT_ALLOWED, r#"{"error":"unsupported method"}"#);
    };

    let mut builder = state.http_client.request(req_method, &target_url);
    if !is_sse {
        builder = builder.timeout(PROXY_REQUEST_TIMEOUT);
    }

    for (name, val) in &req_headers {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop_header(&lower) {
            continue;
        }
        builder = builder.header(name.as_str(), val.as_bytes());
    }

    // Inject active profile's DPAPI-encrypted Cookie jar (origin-bound + Secure-flag enforced)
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

    // Capture upstream Set-Cookie headers into this profile's isolated DPAPI jar (only if upstream generation matches)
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

    // If a protected business API returns 401 Unauthorized, proactively evict the stale DPAPI
    // session cookie ONLY when `upstream_generation` has not advanced while this request was in flight
    // (prevents an in-flight pre-switch / pre-password-change 401 from wiping a newly established session).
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

        // Cancel & drop upstream SSE socket immediately when active_upstream generation changes
        let byte_stream = Box::pin(upstream_resp.bytes_stream());
        let cancelable = stream::unfold((byte_stream, gen_rx), |(mut s, mut rx)| async move {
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
        });
        let body = BodyExt::boxed(StreamBody::new(cancelable));
        return resp_builder.body(body).unwrap_or_else(|_| {
            json_response(StatusCode::INTERNAL_SERVER_ERROR, r#"{"error":"proxy stream error"}"#)
        });
    }

    // Stream response chunks directly with zero buffering (essential for large attachments)
    let stream = upstream_resp
        .bytes_stream()
        .map_ok(Frame::data)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()));
    let body = BodyExt::boxed(StreamBody::new(stream));
    resp_builder.body(body).unwrap_or_else(|_| {
        json_response(StatusCode::INTERNAL_SERVER_ERROR, r#"{"error":"proxy stream error"}"#)
    })
}

async fn serve_frontend_asset(
    req: Request<Incoming>,
    state: &GatewayState,
) -> Response<GatewayBody> {
    let path = req.uri().path();
    let clean = path.trim_start_matches('/');

    // In debug mode, if Vite dev server is configured, proxy non-API frontend requests to it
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

    // Try exact embedded asset first, then SPA fallback to index.html for client-side routes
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
            .map_err(|e| format!("[dm:gateway_bind_failed|{e}] Failed to bind local loopback gateway port: {e}"))?,
    };
    let port = listener
        .local_addr()
        .map_err(|e| format!("[dm:gateway_bind_failed|{e}] Failed to resolve local gateway port: {e}"))?
        .port();
    Ok((listener, port))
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
        .connect_timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("DaMailDesktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("[dm:gateway_proxy_failed|{e}] Failed to initialize gateway HTTP client: {e}"))?;

    let (upstream_gen_tx, _rx) = watch::channel(0u64);

    let state = Arc::new(GatewayState {
        port,
        gateway_secret: random_hex(32),
        boot_tokens: Mutex::new(HashSet::new()),
        active_upstream: Mutex::new(None),
        upstream_gen_tx,
        cookies,
        assets,
        http_client,
        dev_frontend_origin,
    });

    let accept_state = Arc::clone(&state);
    let conn_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    tokio::spawn(async move {
        loop {
            let Ok(permit) = Arc::clone(&conn_semaphore).acquire_owned().await else {
                break;
            };
            let stream = match listener.accept().await {
                Ok((stream, _peer)) => stream,
                Err(_) => {
                    drop(permit);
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
                    b"<!doctype html><html><body>DaMail Native</body></html>".to_vec(),
                    "text/html; charset=utf-8".into(),
                ))
            } else {
                None
            }
        }
    }

    #[tokio::test]
    async fn gateway_blocks_unauthenticated_and_cross_origin_requests() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load(dir.path().join("cookies.dpapi")));
        let gw = start_gateway(cookies, Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        // Without gateway cookie -> 403
        let r1 = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::FORBIDDEN);

        // Bootstrap with valid one-time token sets HttpOnly SameSite=Strict cookie
        let boot_url = gw.bootstrap_url("/");
        let boot_resp = client.get(&boot_url).send().await.unwrap();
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

        // Replaying the same one-time boot token -> 403
        let replay = client.get(&boot_url).send().await.unwrap();
        assert_eq!(replay.status(), StatusCode::FORBIDDEN);

        // With valid cookie + cross-origin Origin header -> 403
        let evil_origin = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header(header::ORIGIN, "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(evil_origin.status(), StatusCode::FORBIDDEN);

        // With valid cookie + Sec-Fetch-Site: same-site (same-IP cross-port risk) -> 403
        let same_site = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header("sec-fetch-site", "same-site")
            .send()
            .await
            .unwrap();
        assert_eq!(same_site.status(), StatusCode::FORBIDDEN);

        // With valid cookie + Sec-Fetch-Site: cross-site -> 403
        let cross_site = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header("sec-fetch-site", "cross-site")
            .send()
            .await
            .unwrap();
        assert_eq!(cross_site.status(), StatusCode::FORBIDDEN);

        // With valid cookie + spoofed Host header (DNS rebinding) -> 403
        let bad_host = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::HOST, "evil.rebind.test:8080")
            .header(header::COOKIE, &cookie_pair)
            .send()
            .await
            .unwrap();
        assert_eq!(bad_host.status(), StatusCode::FORBIDDEN);

        // With valid cookie + localhost Host mismatch -> 403
        let localhost_host = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::HOST, format!("localhost:{}", gw.port))
            .header(header::COOKIE, &cookie_pair)
            .send()
            .await
            .unwrap();
        assert_eq!(localhost_host.status(), StatusCode::FORBIDDEN);

        // Bootstrap with spoofed Host header -> 403
        let bad_boot_host = client
            .get(gw.bootstrap_url("/"))
            .header(header::HOST, "evil.rebind.test:8080")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_boot_host.status(), StatusCode::FORBIDDEN);

        // With valid cookie + same-origin + Sec-Fetch-Site: same-origin -> 200
        let ok = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header(header::ORIGIN, gw.origin())
            .header("sec-fetch-site", "same-origin")
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        let body = ok.text().await.unwrap();
        assert!(body.contains("desktopNoServer"));

        // With valid cookie + Sec-Fetch-Site: none (top-level WebView navigation) -> 200
        let ok_none = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header("sec-fetch-site", "none")
            .send()
            .await
            .unwrap();
        assert_eq!(ok_none.status(), StatusCode::OK);

        // Unit-check verify_gateway_request rejects missing Host header directly
        let mut no_host = HeaderMap::new();
        no_host.insert(header::COOKIE, HeaderValue::from_str(&cookie_pair).unwrap());
        assert!(!verify_gateway_request(
            &no_host,
            &gw.host_header(),
            &gw.origin(),
            &gw.gateway_secret
        ));
    }

    #[tokio::test]
    async fn gateway_cancels_active_sse_stream_when_upstream_changes() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load(dir.path().join("cookies.dpapi")));

        // Mock Server A that holds SSE connection open indefinitely until client disconnects
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = listener.local_addr().unwrap().port();
        let (connected_tx, connected_rx) = tokio::sync::oneshot::channel::<()>();
        let (closed_tx, closed_rx) = tokio::sync::oneshot::channel::<()>();
        let upstream_srv = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\nevent: ready\ndata: {}\n\n",
                )
                .await;
            let _ = sock.flush().await;
            let _ = connected_tx.send(());
            // Wait until peer drops the socket (EOF / error)
            let mut drain = [0u8; 64];
            loop {
                match sock.read(&mut drain).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => continue,
                }
            }
            let _ = closed_tx.send(());
        });

        let gw = start_gateway(Arc::clone(&cookies), Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "srv-a".into(),
            base_url: format!("http://127.0.0.1:{up_port}"),
        }));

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

        let mut sse_resp = client
            .get(format!("{}/api/v1/events", gw.origin()))
            .header(header::COOKIE, &gw_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(sse_resp.status(), StatusCode::OK);

        // Read initial event and confirm Server A accepted the stream
        let first_chunk = tokio::time::timeout(Duration::from_secs(3), sse_resp.chunk())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(String::from_utf8_lossy(&first_chunk).contains("event: ready"));
        tokio::time::timeout(Duration::from_secs(3), connected_rx)
            .await
            .unwrap()
            .unwrap();

        // Switch active upstream to Server B -> must immediately cancel Server A's SSE stream
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "srv-b".into(),
            base_url: "http://127.0.0.1:1".into(),
        }));

        // Downstream SSE stream terminates cleanly
        let next = tokio::time::timeout(Duration::from_secs(3), sse_resp.chunk())
            .await
            .expect("SSE stream should close immediately after upstream switch")
            .unwrap();
        assert!(next.is_none());

        // Upstream Server A observes EOF promptly (zero leaked SSE connections)
        tokio::time::timeout(Duration::from_secs(3), closed_rx)
            .await
            .expect("Upstream Server A SSE socket should close promptly")
            .unwrap();
        upstream_srv.await.unwrap();
    }

    #[tokio::test]
    async fn gateway_rejects_oversized_request_body_and_clears_cookie_on_401() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load(dir.path().join("cookies.dpapi")));
        cookies
            .apply_set_cookies(
                "p1",
                vec!["dm_session=expired_tok; Path=/; HttpOnly; Max-Age=3600"],
            )
            .unwrap();
        assert!(cookies.cookie_header_for("p1").is_some());

        // Mock upstream returning 401 on /api/v1/stats
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = listener.local_addr().unwrap().port();
        let upstream_srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"error":"Unauthorized"}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let gw = start_gateway(Arc::clone(&cookies), Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "p1".into(),
            base_url: format!("http://127.0.0.1:{up_port}"),
        }));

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

        // 1. Oversized declared Content-Length (> 128 MiB) -> 413 Payload Too Large via raw HTTP
        let mut raw_sock = tokio::net::TcpStream::connect(("127.0.0.1", gw.port))
            .await
            .unwrap();
        let oversized_len = MAX_PROXY_BODY_BYTES + 1;
        let raw_req = format!(
            "POST /api/v1/drafts HTTP/1.1\r\nHost: {}\r\nCookie: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            gw.host_header(),
            gw_cookie,
            oversized_len
        );
        raw_sock.write_all(raw_req.as_bytes()).await.unwrap();
        let mut resp_buf = [0u8; 1024];
        let n = raw_sock.read(&mut resp_buf).await.unwrap();
        let resp_head = String::from_utf8_lossy(&resp_buf[..n]);
        assert!(
            resp_head.starts_with("HTTP/1.1 413"),
            "expected 413 Payload Too Large, got: {resp_head}"
        );

        // 2. Upstream 401 on protected /api/v1/stats automatically evicts stale DPAPI cookie
        let unauth = client
            .get(format!("{}/api/v1/stats", gw.origin()))
            .header(header::COOKIE, &gw_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
        assert!(cookies.cookie_header_for("p1").is_none());

        upstream_srv.await.unwrap();
    }

    #[tokio::test]
    async fn gateway_proxies_api_captures_dpapi_cookies_and_streams_sse() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load(dir.path().join("cookies.dpapi")));

        // Spawn mock upstream DaMail server
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = listener.local_addr().unwrap().port();
        let upstream_srv = tokio::spawn(async move {
            for _ in 0..3 {
                if let Ok((mut sock, _)) = listener.accept().await {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req_str = String::from_utf8_lossy(&buf[..n]);
                    if req_str.starts_with("POST /api/auth/login") {
                        let body = r#"{"id":1,"username":"alice","locale":"zh-CN"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: dm_session=sess_xyz; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else if req_str.starts_with("GET /api/v1/accounts") {
                        let has_cookie = req_str.contains("dm_session=sess_xyz");
                        let has_gw_leak = req_str.contains(GATEWAY_COOKIE_NAME);
                        let body = format!(
                            r#"{{"hasSession":{has_cookie},"leakedGatewayCookie":{has_gw_leak}}}"#
                        );
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else if req_str.starts_with("GET /api/v1/events") {
                        let resp = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: ready\ndata: {}\n\n";
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                }
            }
        });

        let gw = start_gateway(Arc::clone(&cookies), Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "p1".into(),
            base_url: format!("http://127.0.0.1:{up_port}"),
        }));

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

        // 1. Login via gateway -> captures dm_session into DPAPI store without leaking Set-Cookie to loopback
        let login = client
            .post(format!("{}/api/auth/login", gw.origin()))
            .header(header::COOKIE, &gw_cookie)
            .header("x-damail", "1")
            .body(r#"{"username":"alice","password":"secret"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(login.status(), StatusCode::OK);
        assert!(login.headers().get(header::SET_COOKIE).is_none());

        // 2. Subsequent API call automatically sends dm_session and NEVER leaks dm_gw_auth
        let accounts = client
            .get(format!("{}/api/v1/accounts", gw.origin()))
            .header(header::COOKIE, &gw_cookie)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(accounts, r#"{"hasSession":true,"leakedGatewayCookie":false}"#);

        // 3. SSE streams cleanly
        let sse = client
            .get(format!("{}/api/v1/events", gw.origin()))
            .header(header::COOKIE, &gw_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(sse.status(), StatusCode::OK);
        assert_eq!(sse.text().await.unwrap(), "event: ready\ndata: {}\n\n");

        upstream_srv.await.unwrap();
    }

    #[tokio::test]
    async fn gateway_401_from_stale_generation_does_not_evict_fresh_session_cookie() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load(dir.path().join("cookies.dpapi")));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = listener.local_addr().unwrap().port();
        let upstream_url = format!("http://127.0.0.1:{up_port}");

        cookies
            .apply_set_cookies_for_url(
                "p1",
                &upstream_url,
                ["dm_session=old_tok; Path=/; HttpOnly; Max-Age=3600"],
            )
            .unwrap();

        let (req_arrived_tx, req_arrived_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_401_tx, release_401_rx) = tokio::sync::oneshot::channel::<()>();

        let upstream_srv = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let _ = req_arrived_tx.send(());
            let _ = release_401_rx.await;
            let body = r#"{"error":"Unauthorized"}"#;
            let resp = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        });

        let gw = start_gateway(Arc::clone(&cookies), Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "p1".into(),
            base_url: upstream_url.clone(),
        }));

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

        // Fire an in-flight request that will receive 401 after generation advances
        let stats_url = format!("{}/api/v1/stats", gw.origin());
        let client_clone = client.clone();
        let gw_cookie_clone = gw_cookie.clone();
        let inflight = tokio::spawn(async move {
            client_clone
                .get(stats_url)
                .header(header::COOKIE, gw_cookie_clone)
                .send()
                .await
                .unwrap()
        });

        req_arrived_rx.await.unwrap();

        // Advance generation (e.g. password change / re-login) and write a fresh session cookie
        gw.bump_upstream_generation();
        cookies
            .apply_set_cookies_for_url(
                "p1",
                &upstream_url,
                ["dm_session=fresh_tok; Path=/; HttpOnly; Max-Age=3600"],
            )
            .unwrap();

        // Release stale 401 response
        let _ = release_401_tx.send(());
        let resp = inflight.await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

        // Fresh cookie MUST survive untouched
        assert_eq!(
            cookies
                .cookie_header_for_url("p1", &format!("{upstream_url}/api/v1/stats"))
                .as_deref(),
            Some("dm_session=fresh_tok")
        );

        upstream_srv.await.unwrap();
    }

    #[tokio::test]
    async fn gateway_reuses_preferred_port_and_falls_back_when_occupied() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load(dir.path().join("cookies.dpapi")));

        // Pick a currently free high port and release it so start_gateway can bind it directly
        let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let preferred_port = probe_listener.local_addr().unwrap().port();
        drop(probe_listener);

        let gw1 = start_gateway(
            Arc::clone(&cookies),
            Arc::new(MemoryAssets),
            None,
            Some(preferred_port),
        )
        .await
        .unwrap();
        assert_eq!(
            gw1.port, preferred_port,
            "gateway should bind exact preferred port when available"
        );

        // While preferred_port is occupied by gw1, a second gateway requesting preferred_port falls back cleanly
        let gw2 = start_gateway(
            Arc::clone(&cookies),
            Arc::new(MemoryAssets),
            None,
            Some(preferred_port),
        )
        .await
        .unwrap();
        assert_ne!(gw2.port, preferred_port);
        assert!(gw2.port >= 1024);
    }

    #[tokio::test]
    async fn gateway_static_html_includes_csp_nosniff_and_frame_deny_headers() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(ProfileCookieStore::load(dir.path().join("cookies.dpapi")));
        let gw = start_gateway(cookies, Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let boot = client.get(gw.bootstrap_url("/")).send().await.unwrap();
        let cookie_pair = boot
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        let html_resp = client
            .get(format!("{}/", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .send()
            .await
            .unwrap();
        assert_eq!(html_resp.status(), StatusCode::OK);
        assert_eq!(
            html_resp
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            html_resp
                .headers()
                .get(header::X_FRAME_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("DENY")
        );
        let csp = html_resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .expect("CSP header must be present on HTML");
        assert!(csp.contains("script-src 'self'"));
        assert!(!csp.contains("script-src 'self' 'unsafe-inline'"));
        assert!(csp.contains("http://ipc.localhost"));
        assert!(csp.contains("frame-ancestors 'none'"));
    }
}
