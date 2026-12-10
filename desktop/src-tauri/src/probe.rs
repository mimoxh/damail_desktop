//! Real HTTP connectivity probe for remote / LAN DaMail servers with redirect resolution.
//! Re-exported from shared `damail-core` crate.

pub use damail_core::probe::*;

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use url::Url;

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

        assert!(!res.ok);
        assert!(!res.is_damail);
        assert_eq!(res.normalized_url, format!("http://127.0.0.1:{redirect_port}"));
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
        assert!(err.starts_with("[dm:probe_cross_origin_redirect|https://mail.other-domain.example]"));
        assert!(!err.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c)));
    }
}
