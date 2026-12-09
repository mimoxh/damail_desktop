//! Real HTTP connectivity probe for remote / LAN DaMail servers with redirect resolution.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::url_guard::{canonical_origin, normalize_server_url};

const MAX_PROBE_REDIRECTS: usize = 5;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProbeResult {
    pub ok: bool,
    pub normalized_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirected_url: Option<String>,
    pub is_damail: bool,
    pub latency_ms: u64,
    pub needs_setup: Option<bool>,
    pub logged_in: bool,
    pub username: Option<String>,
    pub http_status: Option<u16>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthStatusPayload {
    needs_setup: bool,
    user: Option<AuthUserPayload>,
}

#[derive(Debug, Deserialize)]
struct AuthUserPayload {
    username: String,
}

#[derive(Debug, Deserialize)]
struct HealthzPayload {
    ok: bool,
}

/// Derive the final canonical DaMail server base URL from a probe response's landed URL
/// (handling e.g. `http://mail.example.com` -> 301 -> `https://mail.example.com/api/auth/status`).
pub fn resolve_base_url_after_redirect(final_url: &Url, probe_suffix: &str, fallback: &str) -> String {
    if !matches!(final_url.scheme(), "http" | "https") || final_url.host_str().is_none() {
        return fallback.to_string();
    }
    let mut base = final_url.clone();
    base.set_query(None);
    base.set_fragment(None);

    let stripped = {
        let path = base.path().trim_end_matches('/');
        path.strip_suffix(probe_suffix).unwrap_or(path).to_string()
    };
    if stripped.is_empty() {
        base.set_path("/");
    } else {
        base.set_path(&stripped);
    }

    normalize_server_url(base.as_str()).unwrap_or_else(|_| fallback.to_string())
}

/// Classify whether a redirect from `origin_url` to `next_url` is safe to follow automatically
/// (same origin, OR pure same-host default-port `http://host` -> `https://host` upgrade).
/// Any host change, port change, or protocol downgrade (`https -> http`) returns `false`
/// so the user must explicitly confirm before persisting or connecting to the new target.
pub fn is_auto_followable_redirect(origin_url: &Url, next_url: &Url) -> bool {
    if !matches!(next_url.scheme(), "http" | "https") {
        return false;
    }
    if let (Some(o1), Some(o2)) = (canonical_origin(origin_url), canonical_origin(next_url)) {
        if o1.eq_ignore_ascii_case(&o2) {
            return true;
        }
    }
    // Allow pure same-host HTTP(80) -> HTTPS(443) upgrade without requiring extra confirmation.
    let same_host = match (origin_url.host_str(), next_url.host_str()) {
        (Some(h1), Some(h2)) => h1.eq_ignore_ascii_case(h2),
        _ => false,
    };
    same_host
        && origin_url.scheme() == "http"
        && next_url.scheme() == "https"
        && origin_url.port_or_known_default() == Some(80)
        && next_url.port_or_known_default() == Some(443)
}

enum ProbeFetchOutcome {
    Response(reqwest::Response),
    CrossOriginRedirect {
        status: u16,
        redirected_base: String,
    },
    Error(String),
}

async fn fetch_probe_with_safe_redirects(
    client: &reqwest::Client,
    initial_url: &Url,
    probe_suffix: &str,
    original_normalized: &str,
    cookie_header: Option<&str>,
) -> ProbeFetchOutcome {
    let initial_origin = canonical_origin(initial_url);
    let mut current_url = initial_url.clone();

    for _ in 0..=MAX_PROBE_REDIRECTS {
        let mut req = client.get(current_url.clone());
        // Only attach session Cookie when still on the exact original origin
        if let (Some(c), Some(orig), Some(cur_orig)) =
            (cookie_header, &initial_origin, canonical_origin(&current_url))
        {
            if cur_orig.eq_ignore_ascii_case(orig) {
                req = req.header(reqwest::header::COOKIE, c);
            }
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(err) => {
                let reason = if err.is_timeout() {
                    "[dm:probe_timeout] Connection timed out; check server URL, port, or firewall".to_string()
                } else if err.is_connect() {
                    "[dm:probe_unreachable] Unable to connect to server".to_string()
                } else {
                    format!("[dm:probe_network_failed|{err}] Network request failed")
                };
                return ProbeFetchOutcome::Error(reason);
            }
        };

        let status = resp.status();
        if status.is_redirection() {
            let Some(loc) = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return ProbeFetchOutcome::Response(resp);
            };
            let Ok(next_url) = current_url.join(loc.trim()) else {
                return ProbeFetchOutcome::Error(
                    "[dm:probe_invalid_redirect] Server returned an invalid redirect URL".into(),
                );
            };
            if !is_auto_followable_redirect(initial_url, &next_url) {
                let redirected_base = resolve_base_url_after_redirect(
                    &next_url,
                    probe_suffix,
                    next_url.as_str(),
                );
                return ProbeFetchOutcome::CrossOriginRedirect {
                    status: status.as_u16(),
                    redirected_base,
                };
            }
            current_url = next_url;
            continue;
        }

        return ProbeFetchOutcome::Response(resp);
    }

    let _ = original_normalized;
    ProbeFetchOutcome::Error(
        "[dm:probe_too_many_redirects] Too many redirects; enter the final server URL directly".into(),
    )
}

/// Probe a DaMail server URL by verifying `/api/auth/status` (and falling back to `/healthz`),
/// optionally sending an existing profile's DPAPI-persisted `Cookie` header to detect an active session.
#[cfg(test)]
pub async fn probe_damail_server(raw_url: &str) -> ServerProbeResult {
    probe_damail_server_with_cookie(raw_url, None).await
}

pub async fn probe_damail_server_with_cookie(
    raw_url: &str,
    cookie_header: Option<&str>,
) -> ServerProbeResult {
    let normalized = match normalize_server_url(raw_url) {
        Ok(url) => url,
        Err(err) => {
            return ServerProbeResult {
                ok: false,
                normalized_url: raw_url.trim().to_string(),
                redirected_url: None,
                is_damail: false,
                latency_ms: 0,
                needs_setup: None,
                logged_in: false,
                username: None,
                http_status: None,
                error: Some(err),
            };
        }
    };

    // Disable automatic redirects so cross-origin redirects (host/port/downgrade) are intercepted
    // before any request is sent to the target host and never silently replace persisted server URLs.
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .connect_timeout(Duration::from_secs(4))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("DaMailDesktop/", env!("CARGO_PKG_VERSION")))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ServerProbeResult {
                ok: false,
                normalized_url: normalized,
                redirected_url: None,
                is_damail: false,
                latency_ms: 0,
                needs_setup: None,
                logged_in: false,
                username: None,
                http_status: None,
                error: Some(format!(
                    "[dm:probe_client_init_failed|{e}] Failed to initialize HTTP client"
                )),
            };
        }
    };

    let started = Instant::now();
    let Ok(auth_url) = Url::parse(&format!("{normalized}/api/auth/status")) else {
        return ServerProbeResult {
            ok: false,
            normalized_url: normalized,
            redirected_url: None,
            is_damail: false,
            latency_ms: 0,
            needs_setup: None,
            logged_in: false,
            username: None,
            http_status: None,
            error: Some("[dm:url_invalid_format] Invalid server URL format".into()),
        };
    };

    let resp = match fetch_probe_with_safe_redirects(
        &client,
        &auth_url,
        "/api/auth/status",
        &normalized,
        cookie_header,
    )
    .await
    {
        ProbeFetchOutcome::Response(r) => r,
        ProbeFetchOutcome::CrossOriginRedirect {
            status,
            redirected_base,
        } => {
            return ServerProbeResult {
                ok: false,
                normalized_url: normalized,
                redirected_url: Some(redirected_base.clone()),
                is_damail: false,
                latency_ms: started.elapsed().as_millis() as u64,
                needs_setup: None,
                logged_in: false,
                username: None,
                http_status: Some(status),
                error: Some(format!(
                    "[dm:probe_cross_origin_redirect|{redirected_base}] Server redirected to {redirected_base}; please confirm before connecting"
                )),
            };
        }
        ProbeFetchOutcome::Error(reason) => {
            return ServerProbeResult {
                ok: false,
                normalized_url: normalized,
                redirected_url: None,
                is_damail: false,
                latency_ms: started.elapsed().as_millis() as u64,
                needs_setup: None,
                logged_in: false,
                username: None,
                http_status: None,
                error: Some(reason),
            };
        }
    };

    let latency_ms = started.elapsed().as_millis() as u64;
    let status = resp.status();
    let final_auth_url = resp.url().clone();

    if status.is_success() {
        if let Ok(parsed) = resp.json::<AuthStatusPayload>().await {
            let resolved_base =
                resolve_base_url_after_redirect(&final_auth_url, "/api/auth/status", &normalized);
            let logged_in = parsed.user.is_some();
            let username = parsed.user.map(|u| u.username);
            return ServerProbeResult {
                ok: true,
                normalized_url: resolved_base,
                redirected_url: None,
                is_damail: true,
                latency_ms,
                needs_setup: Some(parsed.needs_setup),
                logged_in,
                username,
                http_status: Some(status.as_u16()),
                error: None,
            };
        }
    }

    // Fallback check against /healthz in case reverse proxy restricts /api/auth/status
    if let Ok(health_url) = Url::parse(&format!("{normalized}/healthz")) {
        match fetch_probe_with_safe_redirects(&client, &health_url, "/healthz", &normalized, None)
            .await
        {
            ProbeFetchOutcome::Response(h_resp) if h_resp.status().is_success() => {
                let final_health_url = h_resp.url().clone();
                if let Ok(h) = h_resp.json::<HealthzPayload>().await {
                    if h.ok {
                        let resolved_base = resolve_base_url_after_redirect(
                            &final_health_url,
                            "/healthz",
                            &normalized,
                        );
                        return ServerProbeResult {
                            ok: true,
                            normalized_url: resolved_base,
                            redirected_url: None,
                            is_damail: true,
                            latency_ms: started.elapsed().as_millis() as u64,
                            needs_setup: None,
                            logged_in: false,
                            username: None,
                            http_status: Some(200),
                            error: None,
                        };
                    }
                }
            }
            ProbeFetchOutcome::CrossOriginRedirect {
                status: redir_status,
                redirected_base,
            } => {
                return ServerProbeResult {
                    ok: false,
                    normalized_url: normalized,
                    redirected_url: Some(redirected_base.clone()),
                    is_damail: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    needs_setup: None,
                    logged_in: false,
                    username: None,
                    http_status: Some(redir_status),
                    error: Some(format!(
                        "[dm:probe_cross_origin_redirect|{redirected_base}] Server redirected to {redirected_base}; please confirm before connecting"
                    )),
                };
            }
            _ => {}
        }
    }

    ServerProbeResult {
        ok: false,
        normalized_url: normalized,
        redirected_url: None,
        is_damail: false,
        latency_ms,
        needs_setup: None,
        logged_in: false,
        username: None,
        http_status: Some(status.as_u16()),
        error: Some(format!(
            "[dm:probe_not_damail|{}] Reachable (HTTP {}), but not recognized as a DaMail server",
            status.as_u16(),
            status.as_u16()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn probe_identifies_real_damail_endpoint() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let body = r#"{"needsSetup":false,"user":null}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });

        let res = probe_damail_server(&format!("http://127.0.0.1:{}", addr.port())).await;
        server.await.unwrap();

        assert!(res.ok);
        assert!(res.is_damail);
        assert_eq!(res.needs_setup, Some(false));
        assert_eq!(res.http_status, Some(200));
        assert!(res.error.is_none());
    }

    #[tokio::test]
    async fn probe_intercepts_cross_port_redirect_without_silently_replacing_url() {
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_port = target_listener.local_addr().unwrap().port();

        let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect_port = redirect_listener.local_addr().unwrap().port();

        let redirect_srv = tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut socket, _)) = redirect_listener.accept().await {
                    let mut buf = [0u8; 1024];
                    let _ = socket.read(&mut buf).await;
                    let resp = format!(
                        "HTTP/1.1 301 Moved Permanently\r\nLocation: http://127.0.0.1:{target_port}/api/auth/status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    break;
                }
            }
        });

        let res = probe_damail_server(&format!("http://127.0.0.1:{redirect_port}")).await;
        redirect_srv.await.unwrap();

        assert!(!res.ok, "cross-port redirect must not be silently accepted");
        assert!(!res.is_damail);
        assert_eq!(
            res.normalized_url,
            format!("http://127.0.0.1:{redirect_port}"),
            "normalized_url must remain the original user-entered URL"
        );
        assert_eq!(
            res.redirected_url.as_deref(),
            Some(format!("http://127.0.0.1:{target_port}").as_str())
        );
        assert!(res.error.is_some());
        drop(target_listener);
    }

    #[tokio::test]
    async fn probe_follows_same_origin_subpath_redirect() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let srv = tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut socket, _)) = listener.accept().await {
                    let mut buf = [0u8; 1024];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("GET /api/auth/status ") {
                        let resp = format!(
                            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/mail/api/auth/status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    } else if req.starts_with("GET /mail/api/auth/status ") {
                        let body = r#"{"needsSetup":false,"user":{"username":"alice"}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    }
                }
            }
        });

        let res = probe_damail_server(&format!("http://127.0.0.1:{port}")).await;
        srv.await.unwrap();

        assert!(res.ok);
        assert!(res.is_damail);
        assert_eq!(res.normalized_url, format!("http://127.0.0.1:{port}/mail"));
        assert!(res.redirected_url.is_none());
        assert_eq!(res.username.as_deref(), Some("alice"));
    }

    #[test]
    fn redirect_policy_blocks_cross_host_port_and_https_downgrade() {
        let u = |s: &str| Url::parse(s).unwrap();
        assert!(is_auto_followable_redirect(
            &u("https://mail.example.com/api/auth/status"),
            &u("https://mail.example.com/sub/api/auth/status")
        ));
        assert!(is_auto_followable_redirect(
            &u("http://mail.example.com/api/auth/status"),
            &u("https://mail.example.com/api/auth/status")
        ));
        assert!(!is_auto_followable_redirect(
            &u("https://mail.example.com/api/auth/status"),
            &u("http://mail.example.com/api/auth/status")
        ));
        assert!(!is_auto_followable_redirect(
            &u("https://mail.example.com/api/auth/status"),
            &u("https://evil.example.com/api/auth/status")
        ));
        assert!(!is_auto_followable_redirect(
            &u("http://127.0.0.1:8787/api/auth/status"),
            &u("http://127.0.0.1:9999/api/auth/status")
        ));
        assert!(!is_auto_followable_redirect(
            &u("http://mail.example.com:8787/api/auth/status"),
            &u("https://mail.example.com:9443/api/auth/status")
        ));
    }

    #[test]
    fn resolve_https_upgrade_and_subpath_redirect() {
        let u = Url::parse("https://mail.example.com/api/auth/status").unwrap();
        assert_eq!(
            resolve_base_url_after_redirect(&u, "/api/auth/status", "http://mail.example.com"),
            "https://mail.example.com"
        );
        let sub = Url::parse("https://nas.example.com/damail/api/auth/status").unwrap();
        assert_eq!(
            resolve_base_url_after_redirect(&sub, "/api/auth/status", "http://nas.example.com/damail"),
            "https://nas.example.com/damail"
        );
    }

    #[tokio::test]
    async fn probe_rejects_dangerous_scheme_before_network() {
        let res = probe_damail_server("file:///C:/Windows/win.ini").await;
        assert!(!res.ok);
        assert!(!res.is_damail);
        assert!(res.error.is_some());
    }

    #[tokio::test]
    async fn probe_healthz_cross_origin_redirect_returns_structured_error_code() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.starts_with("GET /api/auth/status ") {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else {
                    "HTTP/1.1 302 Found\r\nLocation: https://mail.other-domain.example/healthz\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                };
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        let res = probe_damail_server(&format!("http://127.0.0.1:{port}")).await;
        assert!(!res.ok);
        assert_eq!(
            res.redirected_url.as_deref(),
            Some("https://mail.other-domain.example")
        );
        let err = res.error.expect("expected structured error message");
        assert!(
            err.starts_with("[dm:probe_cross_origin_redirect|https://mail.other-domain.example]"),
            "unexpected /healthz redirect error format: {err}"
        );
        assert!(
            !err.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c)),
            "structured error fallback must not contain hardcoded Chinese: {err}"
        );
    }
}
