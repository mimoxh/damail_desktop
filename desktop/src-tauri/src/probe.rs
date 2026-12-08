//! Real HTTP connectivity probe for remote / LAN DaMail servers with redirect resolution.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::url_guard::normalize_server_url;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProbeResult {
    pub ok: bool,
    pub normalized_url: String,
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

/// Probe a DaMail server URL by verifying `/api/auth/status` (and falling back to `/healthz`),
/// optionally sending an existing profile's DPAPI-persisted `Cookie` header to detect an active session.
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

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .connect_timeout(Duration::from_secs(4))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent(concat!("DaMailDesktop/", env!("CARGO_PKG_VERSION")))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ServerProbeResult {
                ok: false,
                normalized_url: normalized,
                is_damail: false,
                latency_ms: 0,
                needs_setup: None,
                logged_in: false,
                username: None,
                http_status: None,
                error: Some(format!("HTTP 客户端初始化失败: {e}")),
            };
        }
    };

    let started = Instant::now();
    let auth_url = format!("{normalized}/api/auth/status");
    let mut auth_req = client.get(&auth_url);
    if let Some(c) = cookie_header {
        auth_req = auth_req.header(reqwest::header::COOKIE, c);
    }
    let resp = match auth_req.send().await {
        Ok(r) => r,
        Err(err) => {
            let reason = if err.is_timeout() {
                "连接超时：服务器未在 6 秒内响应，请检查地址、端口或防火墙".to_string()
            } else if err.is_connect() {
                "无法连接到服务器：目标主机拒绝连接或不可达".to_string()
            } else {
                format!("网络请求失败: {err}")
            };
            return ServerProbeResult {
                ok: false,
                normalized_url: normalized,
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
    let health_url = format!("{normalized}/healthz");
    if let Ok(h_resp) = client.get(&health_url).send().await {
        let final_health_url = h_resp.url().clone();
        if h_resp.status().is_success() {
            if let Ok(h) = h_resp.json::<HealthzPayload>().await {
                if h.ok {
                    let resolved_base =
                        resolve_base_url_after_redirect(&final_health_url, "/healthz", &normalized);
                    return ServerProbeResult {
                        ok: true,
                        normalized_url: resolved_base,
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
    }

    ServerProbeResult {
        ok: false,
        normalized_url: normalized,
        is_damail: false,
        latency_ms,
        needs_setup: None,
        logged_in: false,
        username: None,
        http_status: Some(status.as_u16()),
        error: Some(format!(
            "地址可访问（HTTP {}），但未识别为 DaMail 服务（/api/auth/status 响应异常）",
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
    async fn probe_follows_redirect_and_returns_final_base_url() {
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_port = target_listener.local_addr().unwrap().port();

        let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect_port = redirect_listener.local_addr().unwrap().port();

        let redirect_srv = tokio::spawn(async move {
            if let Ok((mut socket, _)) = redirect_listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 301 Moved Permanently\r\nLocation: http://127.0.0.1:{target_port}/api/auth/status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });

        let target_srv = tokio::spawn(async move {
            if let Ok((mut socket, _)) = target_listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let body = r#"{"needsSetup":false,"user":{"username":"alice"}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });

        let res = probe_damail_server(&format!("http://127.0.0.1:{redirect_port}")).await;
        redirect_srv.await.unwrap();
        target_srv.await.unwrap();

        assert!(res.ok);
        assert!(res.is_damail);
        assert_eq!(res.normalized_url, format!("http://127.0.0.1:{target_port}"));
        assert_eq!(res.username.as_deref(), Some("alice"));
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
}
