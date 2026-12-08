//! Strict URL normalization, origin allowlist enforcement, and external link isolation.

use url::Url;

/// Classification for navigation and new-window requests inside the main WebView.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NavigationDecision {
    /// Safe internal navigation (local launcher, active DaMail server origin, or safe iframe srcdoc).
    AllowInWebview,
    /// Same-origin authenticated file download (`/attachments/:idx` without `inline=1` or `/raw`).
    /// Must stay inside the shared WebView2 session so `dm_session` HttpOnly Cookie is sent.
    DownloadInWebview(String),
    /// Same-origin `_blank` / `window.open` (e.g. OAuth `/api/oauth/:provider/start`, inline preview).
    /// Must open in a zero-capability restricted popup WebviewWindow sharing cookies & BroadcastChannel.
    OpenSameOriginPopup(String),
    /// External http(s) URL that MUST be opened in the OS default browser.
    OpenExternal(String),
    /// mailto: URI to route to the DaMail compose flow.
    HandleMailto(String),
    /// Dangerous or unsupported scheme (file:, javascript:, data:, etc.) — block & drop.
    BlockDangerous(String),
}

/// Normalize and strictly validate a user-provided DaMail server URL.
pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入 DaMail 服务器地址".into());
    }

    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("服务器地址不能包含空格或控制字符".into());
    }

    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else if has_non_host_scheme(trimmed) {
        return Err("仅允许 http:// 或 https:// 协议的服务器地址".into());
    } else {
        format!("http://{trimmed}")
    };

    let mut parsed = Url::parse(&candidate).map_err(|_| "服务器地址格式无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅允许 http:// 或 https:// 协议的服务器地址".into());
    }
    if parsed.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return Err("服务器地址缺少有效主机名".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("服务器地址不支持内嵌账号密码".into());
    }

    parsed.set_fragment(None);
    parsed.set_query(None);

    let normalized = parsed.as_str().trim_end_matches('/').to_string();
    Ok(normalized)
}

fn has_non_host_scheme(input: &str) -> bool {
    if input.starts_with('[') {
        return false;
    }
    let Some((prefix, rest)) = input.split_once(':') else {
        return false;
    };
    if prefix.is_empty() {
        return true;
    }
    let port_part = rest.split('/').next().unwrap_or("");
    let looks_like_port = !port_part.is_empty() && port_part.chars().all(|c| c.is_ascii_digit());
    if looks_like_port {
        return false;
    }
    let mut chars = prefix.chars();
    let first_alpha = chars.next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false);
    first_alpha && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

/// Return the canonical ASCII origin (`scheme://host[:port]`) for an `http`, `https`, or `tauri` URL.
pub fn canonical_origin(url: &Url) -> Option<String> {
    if !matches!(url.scheme(), "http" | "https" | "tauri") {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        None
    } else {
        Some(origin)
    }
}

/// Strictly check whether `url` belongs to the built-in Tauri local launcher UI.
///
/// Rejects arbitrary non-default ports on `tauri.localhost` (e.g. `http://tauri.localhost:8787`).
pub fn is_launcher_url(url: &Url) -> bool {
    if url.scheme() == "tauri" {
        return url
            .host_str()
            .map(|h| h.eq_ignore_ascii_case("localhost"))
            .unwrap_or(false)
            && url.port().is_none();
    }
    if matches!(url.scheme(), "http" | "https") {
        if let Some(host) = url.host_str() {
            if host.eq_ignore_ascii_case("tauri.localhost") && url.port().is_none() {
                return true;
            }
            #[cfg(debug_assertions)]
            if (host == "localhost" || host == "127.0.0.1") && url.port() == Some(1420) {
                return true;
            }
        }
    }
    false
}

/// Strict runtime Origin allowlist check for custom workspace IPC commands.
pub fn is_workspace_origin_allowed(caller_url: &Url, active_server_url: Option<&str>) -> bool {
    if is_launcher_url(caller_url) {
        return true;
    }
    let Some(active_raw) = active_server_url else {
        return false;
    };
    let Ok(active_parsed) = Url::parse(active_raw) else {
        return false;
    };
    let Some(caller_origin) = canonical_origin(caller_url) else {
        return false;
    };
    let Some(active_origin) = canonical_origin(&active_parsed) else {
        return false;
    };
    caller_origin.eq_ignore_ascii_case(&active_origin)
}

/// Identify same-origin DaMail authenticated download paths (`/attachments/:index` without `inline=1`, or `/raw`).
pub fn is_same_origin_download_path(target: &Url) -> bool {
    let path = target.path();
    let is_inline = target
        .query_pairs()
        .any(|(k, v)| k == "inline" && v == "1");

    // Matches /api/v1/messages/<id>/raw (with optional sub-path prefix)
    if let Some(idx) = path.rfind("/api/v1/messages/") {
        let rest = &path[idx + "/api/v1/messages/".len()..];
        let segs: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
        if segs.len() == 2 && segs[0].chars().all(|c| c.is_ascii_digit()) && segs[1] == "raw" {
            return true;
        }
        if segs.len() == 3
            && segs[0].chars().all(|c| c.is_ascii_digit())
            && segs[1] == "attachments"
            && segs[2].chars().all(|c| c.is_ascii_digit())
        {
            return !is_inline;
        }
    }
    false
}

/// Navigation guard for zero-capability same-origin popup windows (e.g. OAuth login popup).
/// Allows `http://`, `https://`, and `about:blank` while blocking all dangerous schemes and launcher origins.
pub fn is_safe_popup_navigation(target: &Url) -> bool {
    if is_launcher_url(target) {
        return false;
    }
    match target.scheme() {
        "http" | "https" => target.host_str().map(|h| !h.is_empty()).unwrap_or(false),
        "about" => target.path() == "blank",
        _ => false,
    }
}

/// Classify a top-level navigation or new-window target URL.
pub fn classify_navigation(
    target: &Url,
    active_server_url: Option<&str>,
    is_new_window: bool,
) -> NavigationDecision {
    let scheme = target.scheme();

    if scheme == "mailto" {
        return NavigationDecision::HandleMailto(target.as_str().to_string());
    }

    if !is_new_window && scheme == "about" && matches!(target.path(), "blank" | "srcdoc") {
        return NavigationDecision::AllowInWebview;
    }

    if !matches!(scheme, "http" | "https" | "tauri") {
        return NavigationDecision::BlockDangerous(target.as_str().to_string());
    }

    if is_launcher_url(target) {
        return if is_new_window {
            NavigationDecision::BlockDangerous(target.as_str().to_string())
        } else {
            NavigationDecision::AllowInWebview
        };
    }

    if let Some(active_raw) = active_server_url {
        if let Ok(active_parsed) = Url::parse(active_raw) {
            if let (Some(target_origin), Some(active_origin)) =
                (canonical_origin(target), canonical_origin(&active_parsed))
            {
                if target_origin.eq_ignore_ascii_case(&active_origin) {
                    if !is_new_window {
                        return NavigationDecision::AllowInWebview;
                    }
                    if is_same_origin_download_path(target) {
                        return NavigationDecision::DownloadInWebview(target.as_str().to_string());
                    }
                    return NavigationDecision::OpenSameOriginPopup(target.as_str().to_string());
                }
            }
        }
    }

    if matches!(scheme, "http" | "https") {
        return NavigationDecision::OpenExternal(target.as_str().to_string());
    }

    NavigationDecision::BlockDangerous(target.as_str().to_string())
}

/// Verify an external URL before handing it to the OS browser launcher.
pub fn validate_external_http_url(raw: &str) -> Result<String, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "无效的外部链接".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("仅允许在系统浏览器中打开 http(s) 链接".into());
    }
    Ok(parsed.as_str().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_valid_server_urls() {
        assert_eq!(
            normalize_server_url("https://mail.example.com/").unwrap(),
            "https://mail.example.com"
        );
        assert_eq!(
            normalize_server_url("  http://192.168.1.50:8787/// ").unwrap(),
            "http://192.168.1.50:8787"
        );
        assert_eq!(
            normalize_server_url("localhost:8787").unwrap(),
            "http://localhost:8787"
        );
        assert_eq!(
            normalize_server_url("nas.local:8787/").unwrap(),
            "http://nas.local:8787"
        );
        assert_eq!(
            normalize_server_url("https://mail.example.com/app/?x=1#top").unwrap(),
            "https://mail.example.com/app"
        );
    }

    #[test]
    fn reject_dangerous_and_malformed_server_urls() {
        for bad in [
            "",
            "   ",
            "javascript:alert(1)",
            "file:///C:/Windows/System32/calc.exe",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "ftp://nas.local/mail",
            "mailto:test@example.com",
            "http://user:pass@mail.example.com",
            "https://mail.example.com /evil",
        ] {
            assert!(
                normalize_server_url(bad).is_err(),
                "expected error for dangerous/invalid url: {bad}"
            );
        }
    }

    #[test]
    fn launcher_url_rejects_arbitrary_port_spoofing() {
        assert!(is_launcher_url(&Url::parse("http://tauri.localhost/index.html").unwrap()));
        assert!(is_launcher_url(&Url::parse("tauri://localhost/index.html").unwrap()));
        assert!(!is_launcher_url(
            &Url::parse("http://tauri.localhost:8787/index.html").unwrap()
        ));
        assert!(!is_launcher_url(
            &Url::parse("https://tauri.localhost:9999/").unwrap()
        ));
        assert!(!is_launcher_url(&Url::parse("tauri://evil.host/").unwrap()));
    }

    #[test]
    fn origin_allowlist_is_strict() {
        let active = Some("https://mail.home.lan:8443");

        let allowed_same = Url::parse("https://mail.home.lan:8443/mail?view=inbox").unwrap();
        assert!(is_workspace_origin_allowed(&allowed_same, active));

        let launcher = Url::parse("http://tauri.localhost/index.html").unwrap();
        assert!(is_workspace_origin_allowed(&launcher, active));

        let spoofed_launcher_port = Url::parse("http://tauri.localhost:8787/").unwrap();
        assert!(!is_workspace_origin_allowed(&spoofed_launcher_port, active));

        let wrong_port = Url::parse("https://mail.home.lan:9443/mail").unwrap();
        assert!(!is_workspace_origin_allowed(&wrong_port, active));

        let wrong_scheme = Url::parse("http://mail.home.lan:8443/mail").unwrap();
        assert!(!is_workspace_origin_allowed(&wrong_scheme, active));

        let spoof = Url::parse("https://mail.home.lan.evil.com:8443/").unwrap();
        assert!(!is_workspace_origin_allowed(&spoof, active));

        assert!(!is_workspace_origin_allowed(&allowed_same, None));
    }

    #[test]
    fn classify_same_origin_downloads_oauth_popups_and_external_links() {
        let active = Some("https://mail.example.com");

        // Same-origin attachment download stays in WebView2 session (keeps dm_session cookie)
        let att = Url::parse("https://mail.example.com/api/v1/messages/42/attachments/0").unwrap();
        assert_eq!(
            classify_navigation(&att, active, true),
            NavigationDecision::DownloadInWebview(att.as_str().into())
        );

        let raw = Url::parse("https://mail.example.com/api/v1/messages/42/raw").unwrap();
        assert_eq!(
            classify_navigation(&raw, active, true),
            NavigationDecision::DownloadInWebview(raw.as_str().into())
        );

        // Same-origin inline preview & OAuth start open in restricted zero-capability popup
        let inline_att =
            Url::parse("https://mail.example.com/api/v1/messages/42/attachments/0?inline=1")
                .unwrap();
        assert_eq!(
            classify_navigation(&inline_att, active, true),
            NavigationDecision::OpenSameOriginPopup(inline_att.as_str().into())
        );

        let oauth = Url::parse("https://mail.example.com/api/oauth/google/start").unwrap();
        assert_eq!(
            classify_navigation(&oauth, active, true),
            NavigationDecision::OpenSameOriginPopup(oauth.as_str().into())
        );

        // Cross-origin external link STILL goes to OS default browser
        let ext = Url::parse("https://github.com/gopkg-dev/damail").unwrap();
        assert_eq!(
            classify_navigation(&ext, active, false),
            NavigationDecision::OpenExternal(ext.as_str().into())
        );
        assert_eq!(
            classify_navigation(&ext, active, true),
            NavigationDecision::OpenExternal(ext.as_str().into())
        );

        // mailto routed to compose handler
        let mailto = Url::parse("mailto:alice@example.com?subject=Hello").unwrap();
        assert_eq!(
            classify_navigation(&mailto, active, true),
            NavigationDecision::HandleMailto(mailto.as_str().into())
        );

        // Dangerous schemes dropped
        for bad in ["javascript:alert(1)", "file:///C:/test.txt", "data:text/html,hi"] {
            let u = Url::parse(bad).unwrap();
            assert!(matches!(
                classify_navigation(&u, active, false),
                NavigationDecision::BlockDangerous(_)
            ));
            assert!(!is_safe_popup_navigation(&u));
        }

        // Popup navigation allows OAuth providers and rejects launcher
        assert!(is_safe_popup_navigation(
            &Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap()
        ));
        assert!(!is_safe_popup_navigation(
            &Url::parse("http://tauri.localhost/index.html").unwrap()
        ));
    }
}
