//! Desktop Tauri adapter over `damail_core::gateway`.

use tauri::AppHandle;

pub use damail_core::gateway::*;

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cookie_jar::load_desktop_store;
    use http::{header, HeaderMap, HeaderValue, StatusCode};
    use std::sync::Arc;
    use std::time::Duration;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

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
        let cookies = Arc::new(load_desktop_store(dir.path().join("cookies.dpapi")));
        let gw = start_gateway(cookies, Arc::new(MemoryAssets), None, Some(0))
            .await
            .unwrap();

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        let r1 = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::FORBIDDEN);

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

        let replay = client.get(&boot_url).send().await.unwrap();
        assert_eq!(replay.status(), StatusCode::FORBIDDEN);

        let evil_origin = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header(header::ORIGIN, "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(evil_origin.status(), StatusCode::FORBIDDEN);

        let same_site = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header("sec-fetch-site", "same-site")
            .send()
            .await
            .unwrap();
        assert_eq!(same_site.status(), StatusCode::FORBIDDEN);

        let cross_site = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header("sec-fetch-site", "cross-site")
            .send()
            .await
            .unwrap();
        assert_eq!(cross_site.status(), StatusCode::FORBIDDEN);

        let bad_host = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::HOST, "evil.rebind.test:8080")
            .header(header::COOKIE, &cookie_pair)
            .send()
            .await
            .unwrap();
        assert_eq!(bad_host.status(), StatusCode::FORBIDDEN);

        let localhost_host = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::HOST, format!("localhost:{}", gw.port()))
            .header(header::COOKIE, &cookie_pair)
            .send()
            .await
            .unwrap();
        assert_eq!(localhost_host.status(), StatusCode::FORBIDDEN);

        let bad_boot_host = client
            .get(gw.bootstrap_url("/"))
            .header(header::HOST, "evil.rebind.test:8080")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_boot_host.status(), StatusCode::FORBIDDEN);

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

        let ok_none = client
            .get(format!("{}/api/auth/status", gw.origin()))
            .header(header::COOKIE, &cookie_pair)
            .header("sec-fetch-site", "none")
            .send()
            .await
            .unwrap();
        assert_eq!(ok_none.status(), StatusCode::OK);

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
        let cookies = Arc::new(load_desktop_store(dir.path().join("cookies.dpapi")));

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

        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id: "srv-b".into(),
            base_url: "http://127.0.0.1:1".into(),
        }));

        let next = tokio::time::timeout(Duration::from_secs(3), sse_resp.chunk())
            .await
            .expect("SSE stream should close immediately after upstream switch")
            .unwrap();
        assert!(next.is_none());

        tokio::time::timeout(Duration::from_secs(3), closed_rx)
            .await
            .expect("Upstream Server A SSE socket should close promptly")
            .unwrap();
        upstream_srv.await.unwrap();
    }

    #[tokio::test]
    async fn gateway_rejects_oversized_request_body_and_clears_cookie_on_401() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(load_desktop_store(dir.path().join("cookies.dpapi")));
        cookies
            .apply_set_cookies(
                "p1",
                vec!["dm_session=expired_tok; Path=/; HttpOnly; Max-Age=3600"],
            )
            .unwrap();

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

        let mut raw_sock = tokio::net::TcpStream::connect(("127.0.0.1", gw.port()))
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
        assert!(resp_head.starts_with("HTTP/1.1 413"));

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
        let cookies = Arc::new(load_desktop_store(dir.path().join("cookies.dpapi")));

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
        let cookies = Arc::new(load_desktop_store(dir.path().join("cookies.dpapi")));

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

        gw.bump_upstream_generation();
        cookies
            .apply_set_cookies_for_url(
                "p1",
                &upstream_url,
                ["dm_session=fresh_tok; Path=/; HttpOnly; Max-Age=3600"],
            )
            .unwrap();

        let _ = release_401_tx.send(());
        let resp = inflight.await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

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
        let cookies = Arc::new(load_desktop_store(dir.path().join("cookies.dpapi")));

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
        assert_eq!(gw1.port(), preferred_port);

        let gw2 = start_gateway(
            Arc::clone(&cookies),
            Arc::new(MemoryAssets),
            None,
            Some(preferred_port),
        )
        .await
        .unwrap();
        assert_ne!(gw2.port(), preferred_port);
        assert!(gw2.port() >= 1024);
    }

    #[tokio::test]
    async fn gateway_static_html_includes_csp_nosniff_and_frame_deny_headers() {
        let dir = tempdir().unwrap();
        let cookies = Arc::new(load_desktop_store(dir.path().join("cookies.dpapi")));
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
