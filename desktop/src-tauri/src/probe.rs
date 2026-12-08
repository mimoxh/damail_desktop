//! Real HTTP connectivity probe for remote / LAN DaMail servers.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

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

/// Probe a DaMail server URL by verifying `/api/auth/status` (and falling back to `/healthz`).
pub async fn probe_damail_server(raw_url: &str) -> ServerProbeResult {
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
        .redirect(reqwest::redirect::Policy::limited(3))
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
    let resp = match client.get(&auth_url).send().await {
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

    if status.is_success() {
        if let Ok(parsed) = resp.json::<AuthStatusPayload>().await {
            let logged_in = parsed.user.is_some();
            let username = parsed.user.map(|u| u.username);
            return ServerProbeResult {
                ok: true,
                normalized_url: normalized,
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
        if h_resp.status().is_success() {
            if let Ok(h) = h_resp.json::<HealthzPayload>().await {
                if h.ok {
                    return ServerProbeResult {
                        ok: true,
                        normalized_url: normalized,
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
    async fn probe_rejects_dangerous_scheme_before_network() {
        let res = probe_damail_server("file:///C:/Windows/win.ini").await;
        assert!(!res.ok);
        assert!(!res.is_damail);
        assert!(res.error.is_some());
    }
}
