//! Minimal loopback "mock upstream" HTTP/1.1 server used by the HarmonyOS probe.
//!
//! It is wired into `damail_core::gateway::GatewayState` via `set_active_upstream`, so every
//! `/api/*` request coming from ArkWeb goes through the real `damail-core` gateway
//! (host/origin/cookie enforcement + streaming proxy) and is then answered here:
//!
//! - `GET  /api/v1/events`                              -> chunked SSE stream (continuous frames)
//! - `POST /api/admin/assistant/chat`                   -> chunked streaming response
//! - `GET  /api/v1/messages/1/attachments/0?inline=1`   -> inline 16x16 PNG
//! - `GET  /api/probe/header-matrix`                    -> raw-TCP security matrix against the gateway
//!
//! Implemented directly on `tokio::net::TcpListener` so the probe adds no HTTP server dependency.

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use damail_core::gateway::GatewayState;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;

const PROBE_PNG: &[u8] = include_bytes!("../web/probe.png");

const SSE_FRAME_INTERVAL: Duration = Duration::from_millis(300);
const SSE_MAX_FRAMES: u64 = 2000;
const CHAT_CHUNKS: u32 = 6;
const CHAT_CHUNK_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Clone)]
pub struct MockInfo {
    pub gateway: Arc<GatewayState>,
    pub mock_port: u16,
}

pub struct MockServer {
    pub port: u16,
    shutdown: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl MockServer {
    pub async fn start(gateway: Arc<GatewayState>) -> Result<Self, String> {
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
            .await
            .map_err(|e| format!("[mock_bind_failed] {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("[mock_addr_failed] {e}"))?
            .port();
        let (shutdown, rx) = watch::channel(false);
        let info = Arc::new(MockInfo {
            gateway,
            mock_port: port,
        });

        let task = tokio::spawn(async move {
            loop {
                let mut stop_rx = rx.clone();
                tokio::select! {
                    changed = stop_rx.changed() => {
                        if changed.is_err() || *stop_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let info = Arc::clone(&info);
                                let conn_rx = rx.clone();
                                tokio::spawn(async move {
                                    let _ = handle_conn(stream, info, conn_rx).await;
                                });
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(20)).await;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self { port, shutdown, task })
    }

    pub fn stop(self) {
        let _ = self.shutdown.send(true);
        self.task.abort();
    }
}

fn unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

async fn handle_conn(
    mut stream: TcpStream,
    info: Arc<MockInfo>,
    shutdown: watch::Receiver<bool>,
) -> io::Result<()> {
    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let head_end = loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 64 * 1024 {
            return Ok(());
        }
    };

    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let target = parts.next().unwrap_or("/").to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = buf[head_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }

    let path = target.split('?').next().unwrap_or("/");
    match (method.as_str(), path) {
        ("GET", "/api/v1/events") => serve_sse(stream, shutdown).await,
        ("POST", "/api/admin/assistant/chat") => serve_chat(stream).await,
        ("GET", "/api/v1/messages/1/attachments/0") => serve_png(stream).await,
        ("GET", "/api/probe/header-matrix") => serve_matrix(stream, &info).await,
        ("GET", "/api/probe/echo") => {
            let payload = json!({
                "method": method,
                "target": target,
                "bodyBytes": body.len(),
                "headers": headers,
            })
            .to_string();
            write_json(stream, 200, "OK", &payload).await
        }
        _ => {
            let payload = json!({
                "error": "mock upstream route not found",
                "method": method,
                "path": path,
            })
            .to_string();
            write_json(stream, 404, "Not Found", &payload).await
        }
    }
}

async fn write_chunk(stream: &mut TcpStream, data: &[u8]) -> io::Result<()> {
    let header = format!("{:x}\r\n", data.len());
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(data).await?;
    stream.write_all(b"\r\n").await
}

async fn serve_sse(mut stream: TcpStream, mut shutdown: watch::Receiver<bool>) -> io::Result<()> {
    stream
        .write_all(
            b"HTTP/1.1 200 OK\r\n\
Content-Type: text/event-stream; charset=utf-8\r\n\
Cache-Control: no-cache\r\n\
X-Probe-Upstream: mock\r\n\
Transfer-Encoding: chunked\r\n\
Connection: keep-alive\r\n\r\n",
        )
        .await?;

    let mut seq: u64 = 0;
    loop {
        seq += 1;
        let payload = format!(
            "data: {{\"seq\":{seq},\"ts\":{},\"source\":\"harmony-mock-upstream\"}}\n\n",
            unix_ms()
        );
        if write_chunk(&mut stream, payload.as_bytes()).await.is_err() {
            break;
        }
        if seq >= SSE_MAX_FRAMES {
            break;
        }
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            _ = tokio::time::sleep(SSE_FRAME_INTERVAL) => {}
        }
    }
    let _ = stream.write_all(b"0\r\n\r\n").await;
    Ok(())
}

async fn serve_chat(mut stream: TcpStream) -> io::Result<()> {
    stream
        .write_all(
            b"HTTP/1.1 200 OK\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
Cache-Control: no-cache\r\n\
X-Probe-Upstream: mock\r\n\
Transfer-Encoding: chunked\r\n\
Connection: keep-alive\r\n\r\n",
        )
        .await?;

    for i in 1..=CHAT_CHUNKS {
        tokio::time::sleep(CHAT_CHUNK_INTERVAL).await;
        let payload = format!("chunk-{i} ts={}\n", unix_ms());
        if write_chunk(&mut stream, payload.as_bytes()).await.is_err() {
            return Ok(());
        }
    }
    stream.write_all(b"0\r\n\r\n").await?;
    Ok(())
}

async fn serve_png(mut stream: TcpStream) -> io::Result<()> {
    let head = format!(
        "HTTP/1.1 200 OK\r\n\
Content-Type: image/png\r\n\
Content-Length: {}\r\n\
Cache-Control: no-store\r\n\
X-Probe-Upstream: mock\r\n\
Connection: keep-alive\r\n\r\n",
        PROBE_PNG.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(PROBE_PNG).await?;
    Ok(())
}

fn build_raw_get(
    target: &str,
    host: &str,
    cookie: Option<&str>,
    origin: Option<&str>,
    sec_fetch_site: Option<&str>,
) -> String {
    let mut req = format!("GET {target} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
    if let Some(c) = cookie {
        req.push_str(&format!("Cookie: {c}\r\n"));
    }
    if let Some(o) = origin {
        req.push_str(&format!("Origin: {o}\r\n"));
    }
    if let Some(s) = sec_fetch_site {
        req.push_str(&format!("Sec-Fetch-Site: {s}\r\n"));
    }
    req.push_str("\r\n");
    req
}

async fn raw_http(port: u16, request: &str) -> (u16, String) {
    let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)).await else {
        return (0, String::new());
    };
    if stream.write_all(request.as_bytes()).await.is_err() {
        return (0, String::new());
    }
    let mut out = Vec::new();
    let mut tmp = [0u8; 4096];
    loop {
        match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut tmp)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                out.extend_from_slice(&tmp[..n]);
                if out.len() > 64 * 1024 {
                    break;
                }
            }
            _ => break,
        }
    }
    let text = String::from_utf8_lossy(&out).to_string();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    (status, text)
}


async fn serve_matrix(stream: TcpStream, info: &MockInfo) -> io::Result<()> {
    let gateway = &info.gateway;
    let port = gateway.port();
    let host = format!("127.0.0.1:{port}");
    let origin = format!("http://{host}");
    let cookie = format!("dm_gw_auth={}", gateway.gateway_secret);
    let cross_port_origin = format!("http://127.0.0.1:{}", port.wrapping_add(1));

    let specs: Vec<(&str, u16, String)> = vec![
        (
            "valid_same_origin",
            200,
            build_raw_get(
                "/__mobile_health",
                &host,
                Some(&cookie),
                Some(&origin),
                Some("same-origin"),
            ),
        ),
        (
            "valid_cookie_only_minimal",
            200,
            build_raw_get("/__mobile_health", &host, Some(&cookie), None, None),
        ),
        (
            "missing_cookie_rejected",
            403,
            build_raw_get("/__mobile_health", &host, None, None, None),
        ),
        (
            "wrong_cookie_rejected",
            403,
            build_raw_get(
                "/__mobile_health",
                &host,
                Some("dm_gw_auth=0000000000000000000000000000000000000000000000000000000000000000"),
                None,
                None,
            ),
        ),
        (
            "host_mismatch_rejected",
            403,
            build_raw_get(
                "/__mobile_health",
                &format!("localhost:{port}"),
                Some(&cookie),
                None,
                None,
            ),
        ),
        (
            "origin_mismatch_rejected",
            403,
            build_raw_get(
                "/__mobile_health",
                &host,
                Some(&cookie),
                Some("http://evil.example"),
                None,
            ),
        ),
        (
            "cross_origin_port_rejected",
            403,
            build_raw_get(
                "/__mobile_health",
                &host,
                Some(&cookie),
                Some(&cross_port_origin),
                Some("same-site"),
            ),
        ),
        (
            "sec_fetch_site_same_site_rejected",
            403,
            build_raw_get(
                "/__mobile_health",
                &host,
                Some(&cookie),
                None,
                Some("same-site"),
            ),
        ),
        (
            "sec_fetch_site_cross_site_rejected",
            403,
            build_raw_get(
                "/__mobile_health",
                &host,
                Some(&cookie),
                None,
                Some("cross-site"),
            ),
        ),
    ];

    let mut cases = Vec::new();
    let mut all_ok = true;
    for (name, expected, request) in specs {
        let (actual, _) = raw_http(port, &request).await;
        let ok = actual == expected;
        if !ok {
            all_ok = false;
        }
        cases.push(json!({
            "name": name,
            "expected": expected,
            "actual": actual,
            "ok": ok,
        }));
    }

    // Verify the real bootstrap handshake issues the hardened gateway cookie.
    let boot_token = gateway.issue_boot_token();
    let boot_request = build_raw_get(
        &format!("/__mobile_bootstrap?token={boot_token}&next=%2F"),
        &host,
        None,
        None,
        None,
    );
    let (boot_status, boot_text) = raw_http(port, &boot_request).await;
    let set_cookie = boot_text
        .lines()
        .find(|l| l.to_ascii_lowercase().starts_with("set-cookie:"))
        .map(|l| l.trim().to_string())
        .unwrap_or_default();
    let location = boot_text
        .lines()
        .find(|l| l.to_ascii_lowercase().starts_with("location:"))
        .map(|l| l.trim().to_string())
        .unwrap_or_default();
    let cookie_has_name = set_cookie.contains("dm_gw_auth=");
    let cookie_matches_secret = set_cookie.contains(&format!("dm_gw_auth={}", gateway.gateway_secret));
    let cookie_http_only = set_cookie.contains("HttpOnly");
    let cookie_same_site_strict = set_cookie.contains("SameSite=Strict");
    let cookie_not_secure = !set_cookie.contains("Secure");
    let location_ok = {
        let lower = location.to_ascii_lowercase();
        lower.starts_with("location:") && lower.trim_end().ends_with(": /")
    };
    let boot_ok = boot_status == 302
        && cookie_has_name
        && cookie_matches_secret
        && cookie_http_only
        && cookie_same_site_strict
        && cookie_not_secure
        && location_ok;
    if !boot_ok {
        all_ok = false;
    }

    let payload = json!({
        "gatewayPort": port,
        "mockPort": info.mock_port,
        "origin": origin,
        "allOk": all_ok,
        "cases": cases,
        "bootstrapCookie": {
            "ok": boot_ok,
            "status": boot_status,
            "setCookie": set_cookie,
            "location": location,
            "checks": {
                "name": cookie_has_name,
                "matchesGatewaySecret": cookie_matches_secret,
                "httpOnly": cookie_http_only,
                "sameSiteStrict": cookie_same_site_strict,
                "noSecureFlagForLoopbackHttp": cookie_not_secure,
            }
        }
    })
    .to_string();
    write_json(stream, 200, "OK", &payload).await
}

async fn write_json(mut stream: TcpStream, status: u16, reason: &str, body: &str) -> io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
Content-Type: application/json; charset=utf-8\r\n\
Cache-Control: no-store\r\n\
Content-Length: {}\r\n\
X-Probe-Upstream: mock\r\n\
Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use damail_core::cookie_jar::ProfileCookieStore;
    use damail_core::gateway::{start_gateway, ActiveUpstream, StaticAssetSource};

    struct TestAssets;

    impl StaticAssetSource for TestAssets {
        fn get(&self, _path: &str) -> Option<(Vec<u8>, String)> {
            Some((
                b"<!doctype html><html></html>".to_vec(),
                "text/html; charset=utf-8".to_string(),
            ))
        }
    }

    async fn read_until(stream: &mut TcpStream, needle: &[u8], timeout: Duration) -> Vec<u8> {
        let mut out = Vec::new();
        let mut buf = [0u8; 1024];
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, stream.read(&mut buf)).await {
                Ok(Ok(0)) => break,
                Ok(Ok(n)) => {
                    out.extend_from_slice(&buf[..n]);
                    if find_subslice(&out, needle).is_some() && find_subslice(&out, b"\r\n\r\n").is_some() {
                        break;
                    }
                }
                _ => break,
            }
        }
        out
    }

    #[tokio::test]
    async fn probe_gateway_routes_and_self_heal() {
        let dir = std::env::temp_dir().join(format!("damail-harmony-probe-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cookies = Arc::new(ProfileCookieStore::load_sandbox_aes(dir.join("cookies.dat")));
        let gw = start_gateway(cookies, Arc::new(TestAssets), None, Some(0))
            .await
            .expect("start_gateway");
        let mock = MockServer::start(Arc::clone(&gw)).await.expect("mock start");
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "probe-test".to_string(),
            base_url: format!("http://127.0.0.1:{}", mock.port),
        }));

        let port = gw.port();
        let host = format!("127.0.0.1:{port}");
        let origin = format!("http://{host}");
        let cookie = format!("dm_gw_auth={}", gw.gateway_secret);

        // 1. Bootstrap sets the hardened HttpOnly SameSite=Strict cookie.
        let token = gw.issue_boot_token();
        let (status, boot_text) = raw_http(
            port,
            &build_raw_get(
                &format!("/__mobile_bootstrap?token={token}&next=%2F"),
                &host,
                None,
                None,
                None,
            ),
        )
        .await;
        assert_eq!(status, 302);
        assert!(boot_text.contains("HttpOnly"), "{boot_text}");
        assert!(boot_text.contains("SameSite=Strict"), "{boot_text}");

        // 2. Same-origin health succeeds; security matrix is fully green.
        let (status, _) = raw_http(
            port,
            &build_raw_get(
                "/__mobile_health",
                &host,
                Some(&cookie),
                Some(&origin),
                Some("same-origin"),
            ),
        )
        .await;
        assert_eq!(status, 200);
        let (status, matrix_text) = raw_http(
            port,
            &build_raw_get("/api/probe/header-matrix", &host, Some(&cookie), None, None),
        )
        .await;
        assert_eq!(status, 200);
        // Proxied responses are streamed with chunked framing; extract the JSON object payload.
        let json_start = matrix_text.find('{').expect("matrix json start");
        let json_end = matrix_text.rfind('}').expect("matrix json end");
        let matrix_body = &matrix_text[json_start..=json_end];
        let matrix: serde_json::Value = serde_json::from_str(matrix_body).expect("matrix json");
        assert_eq!(matrix["allOk"], true, "matrix not ok: {matrix_body}");

        // 3. SSE streams frames continuously through the gateway proxy.
        let mut sse_stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        sse_stream
            .write_all(build_raw_get("/api/v1/events", &host, Some(&cookie), None, None).as_bytes())
            .await
            .unwrap();
        let sse_head = read_until(&mut sse_stream, b"data: ", Duration::from_secs(3)).await;
        let sse_text = String::from_utf8_lossy(&sse_head);
        assert!(sse_text.contains("\"seq\":1"), "sse head: {sse_text}");
        drop(sse_stream);

        // 4. Streaming chat response arrives in multiple timed chunks.
        let client = damail_core::reqwest::Client::builder().build().unwrap();
        let chat_resp = client
            .post(format!("http://{host}/api/admin/assistant/chat"))
            .header("Cookie", &cookie)
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(chat_resp.status().as_u16(), 200);
        let mut chat_resp = chat_resp;
        let mut chunk_times = Vec::new();
        let t0 = std::time::Instant::now();
        while let Some(chunk) = chat_resp.chunk().await.unwrap() {
            assert!(!chunk.is_empty());
            chunk_times.push(t0.elapsed().as_millis());
        }
        assert!(chunk_times.len() >= 3, "chunks: {chunk_times:?}");
        assert!(
            chunk_times.last().unwrap() - chunk_times.first().unwrap() >= 300,
            "chunk_times: {chunk_times:?}"
        );

        // 5. Inline PNG bytes round-trip byte-identical.
        let png_resp = client
            .get(format!(
                "http://{host}/api/v1/messages/1/attachments/0?inline=1"
            ))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(png_resp.status().as_u16(), 200);
        assert_eq!(
            png_resp.headers().get("content-type").unwrap(),
            "image/png"
        );
        let png_bytes = png_resp.bytes().await.unwrap();
        assert_eq!(&png_bytes[..], PROBE_PNG);

        // 6. Simulated background listener drop self-heals via ensure_alive + fresh bootstrap URL.
        gw.simulate_listener_drop().await;
        let healed = gw.ensure_alive("/").await.expect("ensure_alive");
        assert!(healed.restarted, "expected restarted=true after listener drop");
        let new_boot = healed.bootstrap_url.expect("fresh bootstrap url");
        let new_path = new_boot
            .strip_prefix(&format!("http://127.0.0.1:{}", healed.port))
            .expect("bootstrap url origin");
        let healed_host = format!("127.0.0.1:{}", healed.port);
        let (status, _) = raw_http(healed.port, &build_raw_get(new_path, &healed_host, None, None, None)).await;
        assert_eq!(status, 302);
        let (status, _) = raw_http(
            healed.port,
            &build_raw_get("/__mobile_health", &healed_host, Some(&cookie), None, None),
        )
        .await;
        assert_eq!(status, 200);

        // 7. SSE works again after the rebuild.
        let mut sse_stream = TcpStream::connect(("127.0.0.1", healed.port)).await.unwrap();
        sse_stream
            .write_all(build_raw_get("/api/v1/events", &healed_host, Some(&cookie), None, None).as_bytes())
            .await
            .unwrap();
        let sse_head2 = read_until(&mut sse_stream, b"data: ", Duration::from_secs(3)).await;
        assert!(String::from_utf8_lossy(&sse_head2).contains("\"seq\":1"));

        mock.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
