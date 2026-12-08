//! Strict URL normalization, origin allowlist enforcement, and external link isolation.

use url::Url;

/// Classification for navigation and new-window requests inside the main WebView.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NavigationDecision {
    /// Safe internal navigation (local launcher, active DaMail server origin, or safe iframe srcdoc).
    AllowInWebview,
    /// External http(s) URL that MUST be opened in the OS default browser.
    OpenExternal(String),
    /// mailto: URI to route to the DaMail compose flow.
    HandleMailto(String),
    /// Dangerous or unsupported scheme (file:, javascript:, data:, etc.) — block & drop.
    BlockDangerous(String),
}

/// Normalize and strictly validate a user-provided DaMail server URL.
///
/// Rules:
/// - Rejects dangerous schemes (`file:`, `javascript:`, `data:`, `ftp:`, `vbscript:`, etc.).
/// - Requires explicit `http://` or `https://` scheme (or defaults bare `host[:port]` to `http://`
///   ONLY when no other scheme prefix is present).
/// - Must contain a non-empty host.
/// - Disallows embedded credentials (`user:pass@host`) and fragments.
/// - Normalizes trailing slashes on the base URL.
pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入 DaMail 服务器地址".into());
    }

    // Reject whitespace or control chars early
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("服务器地址不能包含空格或控制字符".into());
    }

    // Detect explicit scheme like "javascript:...", "file:///...", "data:..."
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

/// Detect schemes written without `://` such as `javascript:alert(1)`, `data:text/html,...`,
/// `mailto:a@b.com`, `vbscript:...`, `file:/etc/passwd`, while NOT false-positiving on `localhost:8787`
/// or `192.168.1.10:8787` or `[::1]:8787`.
fn has_non_host_scheme(input: &str) -> bool {
    if input.starts_with('[') {
        return false; // IPv6 host literal like [::1]:8787
    }
    let Some((prefix, rest)) = input.split_once(':') else {
        return false;
    };
    if prefix.is_empty() {
        return true;
    }
    // If rest starts with digits followed by end or '/', it's host:port (e.g. nas.local:8787)
    let port_part = rest.split('/').next().unwrap_or("");
    let looks_like_port = !port_part.is_empty() && port_part.chars().all(|c| c.is_ascii_digit());
    if looks_like_port {
        return false;
    }
    // Otherwise check if prefix looks like a URI scheme (RFC 3986)
    let mut chars = prefix.chars();
    let first_alpha = chars.next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false);
    let valid_scheme = first_alpha && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    valid_scheme
}

/// Return the canonical ASCII origin (`scheme://host[:port]`) for an `http` or `https` URL.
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

/// Check whether `url` belongs to the built-in Tauri local launcher UI.
pub fn is_launcher_url(url: &Url) -> bool {
    if url.scheme() == "tauri" {
        return true;
    }
    if matches!(url.scheme(), "http" | "https") {
        if let Some(host) = url.host_str() {
            if host.eq_ignore_ascii_case("tauri.localhost") {
                return true;
            }
            // Dev mode Vite server
            #[cfg(debug_assertions)]
            if (host == "localhost" || host == "127.0.0.1") && url.port() == Some(1420) {
                return true;
            }
        }
    }
    false
}

/// Strict runtime Origin allowlist check for custom workspace IPC commands.
///
/// Allows ONLY:
/// - The local Tauri launcher origin, OR
/// - The exact origin of the currently active saved DaMail server URL.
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

/// Classify a top-level navigation or new-window target URL.
///
/// - `is_new_window`: when true, even same-origin links like attachment popups are evaluated carefully;
///   all external http(s) URLs are ALWAYS opened in the OS default browser.
pub fn classify_navigation(
    target: &Url,
    active_server_url: Option<&str>,
    is_new_window: bool,
) -> NavigationDecision {
    let scheme = target.scheme();

    if scheme == "mailto" {
        return NavigationDecision::HandleMailto(target.as_str().to_string());
    }

    // Safe internal blank/srcdoc frames (used by DaMail's sandboxed EmailBody iframe)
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

    // Active DaMail server origin
    if let Some(active_raw) = active_server_url {
        if let Ok(active_parsed) = Url::parse(active_raw) {
            if let (Some(target_origin), Some(active_origin)) =
                (canonical_origin(target), canonical_origin(&active_parsed))
            {
                if target_origin.eq_ignore_ascii_case(&active_origin) {
                    return if is_new_window {
                        // Same-origin _blank links (e.g., inline attachment preview or OAuth start)
                        // open cleanly in system browser so we never spawn unguarded popup webviews.
                        NavigationDecision::OpenExternal(target.as_str().to_string())
                    } else {
                        NavigationDecision::AllowInWebview
                    };
                }
            }
        }
    }

    // Any other http(s) URL -> MUST open in OS default browser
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
    fn origin_allowlist_is_strict() {
        let active = Some("https://mail.home.lan:8443");

        let allowed_same = Url::parse("https://mail.home.lan:8443/mail?view=inbox").unwrap();
        assert!(is_workspace_origin_allowed(&allowed_same, active));

        let launcher = Url::parse("http://tauri.localhost/index.html").unwrap();
        assert!(is_workspace_origin_allowed(&launcher, active));

        // Wrong port
        let wrong_port = Url::parse("https://mail.home.lan:9443/mail").unwrap();
        assert!(!is_workspace_origin_allowed(&wrong_port, active));

        // Wrong scheme downgrade
        let wrong_scheme = Url::parse("http://mail.home.lan:8443/mail").unwrap();
        assert!(!is_workspace_origin_allowed(&wrong_scheme, active));

        // Subdomain spoof / prefix spoof
        let spoof = Url::parse("https://mail.home.lan.evil.com:8443/").unwrap();
        assert!(!is_workspace_origin_allowed(&spoof, active));

        // No active server configured
        assert!(!is_workspace_origin_allowed(&allowed_same, None));
    }

    #[test]
    fn classify_external_mailto_and_dangerous_links() {
        let active = Some("http://192.168.1.10:8787");

        // Same-origin navigation allowed
        let inbox = Url::parse("http://192.168.1.10:8787/mail").unwrap();
        assert_eq!(
            classify_navigation(&inbox, active, false),
            NavigationDecision::AllowInWebview
        );

        // Safe iframe srcdoc allowed
        let srcdoc = Url::parse("about:srcdoc").unwrap();
        assert_eq!(
            classify_navigation(&srcdoc, active, false),
            NavigationDecision::AllowInWebview
        );

        // External link blocked from webview and routed to default browser
        let ext = Url::parse("https://github.com/gopkg-dev/damail").unwrap();
        assert_eq!(
            classify_navigation(&ext, active, false),
            NavigationDecision::OpenExternal("https://github.com/gopkg-dev/damail".into())
        );
        assert_eq!(
            classify_navigation(&ext, active, true),
            NavigationDecision::OpenExternal("https://github.com/gopkg-dev/damail".into())
        );

        // mailto routed to compose handler
        let mailto = Url::parse("mailto:alice@example.com?subject=Hello").unwrap();
        assert_eq!(
            classify_navigation(&mailto, active, true),
            NavigationDecision::HandleMailto("mailto:alice@example.com?subject=Hello".into())
        );

        // Dangerous schemes dropped
        for bad in [
            "javascript:alert(1)",
            "file:///C:/test.txt",
            "data:text/html,hi",
        ] {
            let u = Url::parse(bad).unwrap();
            assert!(matches!(
                classify_navigation(&u, active, false),
                NavigationDecision::BlockDangerous(_)
            ));
        }
    }
}
