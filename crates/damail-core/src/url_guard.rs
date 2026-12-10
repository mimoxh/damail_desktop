//! Strict URL normalization, gateway origin allowlist enforcement, and external link isolation.

use url::Url;

/// Classification for navigation and new-window requests inside the main WebView.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NavigationDecision {
    /// Safe internal navigation (local loopback gateway origin or safe iframe srcdoc).
    AllowInWebview,
    /// Same-origin authenticated file download (`/attachments/:idx` without `inline=1` or `/raw`).
    /// Must stay inside the authenticated client session so gateway auth & profile cookies apply.
    DownloadInWebview(String),
    /// Same-origin `_blank` / `window.open` (e.g. OAuth `/api/oauth/:provider/start`, inline preview).
    /// Must open in a zero-capability restricted popup WebviewWindow (or external browser on mobile).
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
        return Err("[dm:url_empty] Please enter a DaMail server URL".into());
    }

    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(
            "[dm:url_invalid_chars] Server URL cannot contain spaces or control characters".into(),
        );
    }

    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else if has_non_host_scheme(trimmed) {
        return Err(
            "[dm:url_scheme_unsupported] Only http:// and https:// URLs are supported".into(),
        );
    } else {
        format!("http://{trimmed}")
    };

    let mut parsed = Url::parse(&candidate)
        .map_err(|_| "[dm:url_invalid_format] Invalid server URL format".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(
            "[dm:url_scheme_unsupported] Only http:// and https:// URLs are supported".into(),
        );
    }
    if parsed.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return Err("[dm:url_missing_host] Server URL is missing a valid hostname".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(
            "[dm:url_embedded_credentials] Embedded username/password in URL is not supported"
                .into(),
        );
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

/// Extract canonical ASCII origin from a raw or normalized URL string.
pub fn url_origin(raw_url: &str) -> Option<String> {
    let parsed = Url::parse(raw_url.trim())
        .or_else(|_| {
            normalize_server_url(raw_url).and_then(|n| Url::parse(&n).map_err(|_| String::new()))
        })
        .ok()?;
    canonical_origin(&parsed)
}

/// Return true if `raw_url` uses the `https` scheme.
pub fn is_https_url(raw_url: &str) -> bool {
    Url::parse(raw_url.trim())
        .map(|u| u.scheme().eq_ignore_ascii_case("https"))
        .unwrap_or(false)
}

/// Check whether a host refers to the local loopback interface (`127.0.0.1`, `localhost`, `::1`).
pub fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim().trim_matches(['[', ']']).to_ascii_lowercase();
    lower == "127.0.0.1"
        || lower == "localhost"
        || lower == "::1"
        || lower.ends_with(".localhost")
}

/// Strictly check whether `url` belongs to the built-in local loopback gateway origin.
pub fn is_gateway_origin(url: &Url, gateway_origin: &str) -> bool {
    let Some(caller_origin) = canonical_origin(url) else {
        return false;
    };
    caller_origin.eq_ignore_ascii_case(gateway_origin)
}

/// Identify same-origin DaMail authenticated download paths (`/attachments/:index` without `inline=1`, or `/raw`).
pub fn is_same_origin_download_path(target: &Url) -> bool {
    let path = target.path();
    let is_inline = target
        .query_pairs()
        .any(|(k, v)| k == "inline" && v == "1");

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

/// Identify OAuth start paths (`/api/oauth/:provider/start`).
pub fn is_oauth_start_path(target: &Url) -> bool {
    let path = target.path();
    path.starts_with("/api/oauth/") && path.ends_with("/start")
}

/// Navigation guard for zero-capability same-origin popup windows (e.g. OAuth login popup).
/// Allows `http://`, `https://`, and `about:blank` while blocking dangerous schemes and `tauri:` origins.
pub fn is_safe_popup_navigation(target: &Url) -> bool {
    match target.scheme() {
        "http" | "https" => target.host_str().map(|h| !h.is_empty()).unwrap_or(false),
        "about" => target.path() == "blank",
        _ => false,
    }
}

/// Classify a top-level navigation or new-window target URL relative to the local loopback gateway origin.
pub fn classify_navigation(
    target: &Url,
    gateway_origin: &str,
    is_new_window: bool,
) -> NavigationDecision {
    let scheme = target.scheme();

    if scheme == "mailto" {
        return NavigationDecision::HandleMailto(target.as_str().to_string());
    }

    if !is_new_window && scheme == "about" && matches!(target.path(), "blank" | "srcdoc") {
        return NavigationDecision::AllowInWebview;
    }

    if !matches!(scheme, "http" | "https") {
        return NavigationDecision::BlockDangerous(target.as_str().to_string());
    }

    if is_gateway_origin(target, gateway_origin) {
        if !is_new_window {
            if is_same_origin_download_path(target) {
                return NavigationDecision::DownloadInWebview(target.as_str().to_string());
            }
            return NavigationDecision::AllowInWebview;
        }
        if is_same_origin_download_path(target) {
            return NavigationDecision::DownloadInWebview(target.as_str().to_string());
        }
        return NavigationDecision::OpenSameOriginPopup(target.as_str().to_string());
    }

    NavigationDecision::OpenExternal(target.as_str().to_string())
}

/// Verify an external URL before handing it to the OS browser launcher.
pub fn validate_external_http_url(raw: &str) -> Result<String, String> {
    let parsed = Url::parse(raw.trim())
        .map_err(|_| "[dm:external_url_invalid] Invalid external URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(
            "[dm:external_url_scheme_unsupported] Only http(s) links can be opened externally"
                .into(),
        );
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
    fn gateway_origin_check_is_strict() {
        let gw = "http://127.0.0.1:54321";
        assert!(is_gateway_origin(
            &Url::parse("http://127.0.0.1:54321/mail").unwrap(),
            gw
        ));
        assert!(!is_gateway_origin(
            &Url::parse("http://127.0.0.1:54322/mail").unwrap(),
            gw
        ));
        assert!(!is_gateway_origin(
            &Url::parse("http://localhost:54321/mail").unwrap(),
            gw
        ));
        assert!(!is_gateway_origin(
            &Url::parse("https://127.0.0.1:54321/mail").unwrap(),
            gw
        ));
    }

    #[test]
    fn classify_same_origin_downloads_oauth_popups_and_external_links() {
        let gw = "http://127.0.0.1:51234";

        let att = Url::parse("http://127.0.0.1:51234/api/v1/messages/42/attachments/0").unwrap();
        assert_eq!(
            classify_navigation(&att, gw, true),
            NavigationDecision::DownloadInWebview(att.as_str().into())
        );
        assert_eq!(
            classify_navigation(&att, gw, false),
            NavigationDecision::DownloadInWebview(att.as_str().into())
        );

        let raw = Url::parse("http://127.0.0.1:51234/api/v1/messages/42/raw").unwrap();
        assert_eq!(
            classify_navigation(&raw, gw, true),
            NavigationDecision::DownloadInWebview(raw.as_str().into())
        );

        let inline_att =
            Url::parse("http://127.0.0.1:51234/api/v1/messages/42/attachments/0?inline=1")
                .unwrap();
        assert_eq!(
            classify_navigation(&inline_att, gw, true),
            NavigationDecision::OpenSameOriginPopup(inline_att.as_str().into())
        );

        let oauth = Url::parse("http://127.0.0.1:51234/api/oauth/google/start").unwrap();
        assert!(is_oauth_start_path(&oauth));
        assert_eq!(
            classify_navigation(&oauth, gw, true),
            NavigationDecision::OpenSameOriginPopup(oauth.as_str().into())
        );

        let ext = Url::parse("https://github.com/mimoxh/damail_desktop").unwrap();
        assert_eq!(
            classify_navigation(&ext, gw, false),
            NavigationDecision::OpenExternal(ext.as_str().into())
        );
        assert_eq!(
            classify_navigation(&ext, gw, true),
            NavigationDecision::OpenExternal(ext.as_str().into())
        );

        let mailto = Url::parse("mailto:alice@example.com?subject=Hello").unwrap();
        assert_eq!(
            classify_navigation(&mailto, gw, true),
            NavigationDecision::HandleMailto(mailto.as_str().into())
        );

        for bad in [
            "javascript:alert(1)",
            "file:///C:/test.txt",
            "data:text/html,hi",
            "tauri://localhost/",
        ] {
            let u = Url::parse(bad).unwrap();
            assert!(matches!(
                classify_navigation(&u, gw, false),
                NavigationDecision::BlockDangerous(_)
            ));
            assert!(!is_safe_popup_navigation(&u));
        }
    }
}
