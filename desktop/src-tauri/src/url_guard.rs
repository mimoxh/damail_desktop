//! Strict URL normalization, gateway origin allowlist enforcement, and external link isolation.
//! Re-exported from shared `damail-core` crate.

pub use damail_core::url_guard::*;

#[cfg(test)]
mod tests {
    use super::*;
    use url::Url;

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
