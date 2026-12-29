//! Authenticated attachment & raw-message handling for DaMail Mobile.
//!
//! Intercepts same-origin `/api/v1/messages/:id/attachments/:idx` (non-inline) and `/raw`
//! requests:
//! - iOS / Android: builds a one-time authenticated loopback gateway URL and opens it in the
//!   system in-app browser (`tauri-plugin-opener` `open_url` with `with = "inAppBrowser"`, i.e.
//!   `SFSafariViewController` / Chrome Custom Tabs), which previews safe types inline and
//!   downloads everything else through the gateway. The opener plugin's mobile `open_path` is
//!   unusable: 2.7.3 serializes a bare JSON string while both native plugins decode
//!   `{ url, with }`, and neither native plugin can present a local file path.
//! - Desktop: streams to the app cache directory with strict filename sanitization and opens
//!   the saved file with the OS default handler.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use damail_core::cookie_jar::ProfileCookieStore;
use damail_core::gateway::{ActiveUpstream, GatewayState};
use damail_core::reqwest;
use damail_core::url_guard::is_same_origin_download_path;
use futures_util::StreamExt;
use http::header;
use tauri::AppHandle;
#[cfg(not(mobile))]
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use url::Url;

const MAX_DOWNLOAD_BYTES: usize = 128 * 1024 * 1024; // 128 MiB

/// `with` value understood by `tauri-plugin-opener`'s mobile `open` command to present a URL in
/// the in-app browser (`SFSafariViewController` on iOS, Chrome Custom Tabs on Android).
pub const MOBILE_IN_APP_BROWSER: &str = "inAppBrowser";

fn parse_download_target(relative_or_gateway_url: &str) -> Result<Url, String> {
    if relative_or_gateway_url.starts_with('/') {
        Url::parse(&format!("http://127.0.0.1{relative_or_gateway_url}"))
    } else {
        Url::parse(relative_or_gateway_url)
    }
    .map_err(|_| "[dm:download_invalid_url] Invalid attachment URL".to_string())
}

fn is_attachment_endpoint_path(path: &str) -> bool {
    path.rsplit('/').nth(1) == Some("attachments")
        && path
            .rsplit('/')
            .next()
            .is_some_and(|last| !last.is_empty() && last.chars().all(|c| c.is_ascii_digit()))
}

/// Gateway-relative path the mobile in-app browser requests for a validated download link.
/// `/attachments/:index` asks for `inline=1` so the server may render safe types (images, PDF,
/// plain text) directly; the server still forces `Content-Disposition: attachment` for every
/// other type, so the in-app browser downloads those instead of rendering them.
pub fn mobile_preview_path(target: &Url) -> String {
    let path = target.path();
    if !is_attachment_endpoint_path(path) {
        return match target.query() {
            Some(q) if !q.is_empty() => format!("{path}?{q}"),
            _ => path.to_string(),
        };
    }
    let mut segments: Vec<&str> = target
        .query()
        .map(|q| {
            q.split('&')
                .filter(|part| !part.is_empty() && !part.starts_with("inline="))
                .collect()
        })
        .unwrap_or_default();
    segments.push("inline=1");
    format!("{path}?{}", segments.join("&"))
}

/// Build the one-time authenticated loopback gateway URL (`__mobile_bootstrap?token=...`) that
/// the mobile in-app browser opens to preview/download a same-origin attachment or raw message.
pub fn mobile_attachment_bootstrap_url(
    gateway: &GatewayState,
    relative_or_gateway_url: &str,
) -> Result<String, String> {
    let parsed = parse_download_target(relative_or_gateway_url)?;
    let next = mobile_preview_path(&parsed);
    if !is_same_origin_download_path(&parsed) || !next.starts_with("/api/v1/messages/") {
        return Err(
            "[dm:download_blocked] Only email attachments and raw messages can be downloaded".into(),
        );
    }
    Ok(gateway.mobile_bootstrap_url(&next))
}

/// Extract a safe, traversal-free filename from Content-Disposition or URL path.
pub fn resolve_download_filename(content_disposition: Option<&str>, path: &str) -> String {
    if let Some(cd) = content_disposition {
        if let Some(name) = parse_content_disposition_filename(cd) {
            let safe = sanitize_filename(&name);
            if !safe.is_empty() {
                return safe;
            }
        }
    }
    if path.ends_with("/raw") {
        let msg_id = path
            .trim_end_matches("/raw")
            .rsplit('/')
            .next()
            .filter(|s| s.chars().all(|c| c.is_ascii_digit()))
            .unwrap_or("message");
        return format!("damail-message-{msg_id}.eml");
    }
    let fallback = path
        .rsplit('/')
        .next()
        .map(sanitize_filename)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "attachment".to_string());
    format!("damail-{fallback}")
}

fn parse_content_disposition_filename(cd: &str) -> Option<String> {
    for part in cd.split(';').skip(1) {
        let trimmed = part.trim();
        let lower = trimmed.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("filename*=") {
            let raw = &trimmed[trimmed.len() - rest.len()..];
            let encoded = raw
                .split_once("''")
                .map(|(_, v)| v)
                .unwrap_or(raw)
                .trim_matches('"');
            let decoded = percent_encoding::percent_decode_str(encoded)
                .decode_utf8_lossy()
                .into_owned();
            if !decoded.trim().is_empty() {
                return Some(decoded);
            }
        }
    }
    for part in cd.split(';').skip(1) {
        let trimmed = part.trim();
        let lower = trimmed.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("filename=") {
            let raw = &trimmed[trimmed.len() - rest.len()..];
            let unquoted = raw.trim().trim_matches('"').trim_matches('\'');
            if !unquoted.is_empty() {
                return Some(unquoted.to_string());
            }
        }
    }
    None
}

pub fn sanitize_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(120)
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        String::new()
    } else {
        trimmed.to_string()
    }
}

/// Stream an authenticated attachment/raw file from `upstream` into `downloads_dir` and return the saved path.
pub async fn download_to_dir(
    client: &reqwest::Client,
    cookies: &ProfileCookieStore,
    upstream: &ActiveUpstream,
    relative_or_gateway_url: &str,
    downloads_dir: &Path,
) -> Result<PathBuf, String> {
    let parsed_path = parse_download_target(relative_or_gateway_url)?;

    if !is_same_origin_download_path(&parsed_path) {
        return Err("[dm:download_blocked] Only email attachments and raw messages can be downloaded".into());
    }

    let path_and_query = match parsed_path.query() {
        Some(q) if !q.is_empty() => format!("{}?{q}", parsed_path.path()),
        _ => parsed_path.path().to_string(),
    };
    let target_url = format!("{}{}", upstream.base_url.trim_end_matches('/'), path_and_query);

    let mut req = client.get(&target_url).timeout(Duration::from_secs(180));
    if let Some(cookie_hdr) = cookies.cookie_header_for_url(&upstream.profile_id, &target_url) {
        req = req.header(header::COOKIE, cookie_hdr);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("[dm:download_network_failed|{e}] Unable to download attachment"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "[dm:download_http_failed|{}] Download failed (HTTP {})",
            resp.status().as_u16(),
            resp.status().as_u16()
        ));
    }

    let cd = resp
        .headers()
        .get(header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let filename = resolve_download_filename(cd.as_deref(), parsed_path.path());

    fs::create_dir_all(downloads_dir)
        .map_err(|e| format!("[dm:download_io_failed|{e}] Unable to prepare downloads directory"))?;

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest = downloads_dir.join(format!("{ts}-{filename}"));
    let mut file = File::create(&dest)
        .map_err(|e| format!("[dm:download_io_failed|{e}] Unable to create temporary file"))?;

    let mut total = 0usize;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk
            .map_err(|e| format!("[dm:download_network_failed|{e}] Attachment stream interrupted"))?;
        total = total.saturating_add(bytes.len());
        if total > MAX_DOWNLOAD_BYTES {
            drop(file);
            let _ = fs::remove_file(&dest);
            return Err("[dm:download_too_large] Attachment exceeds 128 MiB limit".into());
        }
        file.write_all(&bytes)
            .map_err(|e| format!("[dm:download_io_failed|{e}] Failed to save attachment"))?;
    }
    let _ = file.sync_all();
    Ok(dest)
}

/// Preview/open an authenticated attachment or raw message.
///
/// - iOS / Android: opens a one-time authenticated loopback gateway URL in the system in-app
///   browser. `tauri-plugin-opener` 2.7.3's mobile `open_path` sends a bare JSON string while the
///   iOS and Android native plugins both decode `{ "url", "with" }`, and neither native plugin
///   can present a local file path; `open_url(url, Some("inAppBrowser"))` sends the exact
///   `{ "url", "with" }` object both platforms accept and lets the browser preview or download
///   the attachment through the gateway.
/// - Desktop: downloads to the app cache directory and opens the saved file with the OS handler.
pub async fn download_and_open(
    app: &AppHandle,
    gateway: &GatewayState,
    client: &reqwest::Client,
    cookies: &ProfileCookieStore,
    upstream: &ActiveUpstream,
    relative_or_gateway_url: &str,
) -> Result<String, String> {
    #[cfg(mobile)]
    {
        let _ = (client, cookies, upstream);
        let bootstrap_url = mobile_attachment_bootstrap_url(gateway, relative_or_gateway_url)?;
        app.opener()
            .open_url(bootstrap_url.clone(), Some(MOBILE_IN_APP_BROWSER))
            .map_err(|e| format!("[dm:download_open_failed|{e}] Unable to open downloaded file"))?;
        Ok(bootstrap_url)
    }
    #[cfg(not(mobile))]
    {
        let _ = gateway;
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("[dm:download_io_failed|{e}] Unable to locate cache directory"))?;
        let downloads_dir = cache_dir.join("downloads");
        let saved_path =
            download_to_dir(client, cookies, upstream, relative_or_gateway_url, &downloads_dir).await?;
        let path_str = saved_path.to_string_lossy().to_string();

        app.opener()
            .open_path(path_str.clone(), None::<&str>)
            .map_err(|e| format!("[dm:download_open_failed|{e}] Unable to open downloaded file"))?;

        Ok(path_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use damail_core::gateway::{start_gateway, StaticAssetSource};
    use std::sync::Arc;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct NoAssets;
    impl StaticAssetSource for NoAssets {
        fn get(&self, _path: &str) -> Option<(Vec<u8>, String)> {
            None
        }
    }

    async fn start_test_gateway(dir: &Path) -> Arc<GatewayState> {
        let cookies = Arc::new(ProfileCookieStore::load_sandbox_aes(dir.join("cookies.dat")));
        start_gateway(cookies, Arc::new(NoAssets), None, Some(0))
            .await
            .unwrap()
    }

    #[test]
    fn filename_resolution_sanitizes_traversal_and_decodes_utf8() {
        assert_eq!(
            resolve_download_filename(
                Some(r#"attachment; filename*=UTF-8''%E5%90%88%E5%90%8C.pdf"#),
                "/api/v1/messages/12/attachments/0"
            ),
            "合同.pdf"
        );
        assert_eq!(
            resolve_download_filename(
                Some(r#"attachment; filename="../../etc/passwd""#),
                "/api/v1/messages/12/attachments/0"
            ),
            "passwd"
        );
        assert_eq!(
            resolve_download_filename(None, "/api/v1/messages/42/raw"),
            "damail-message-42.eml"
        );
    }

    #[tokio::test]
    async fn download_to_dir_sends_origin_cookie_and_rejects_non_download_paths() {
        let dir = tempdir().unwrap();
        let cookies = ProfileCookieStore::load_sandbox_aes(dir.path().join("cookies.dat"));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        cookies
            .apply_set_cookies_for_url(
                "p1",
                &format!("{base_url}/api/auth/login"),
                ["dm_session=att_tok_123; Path=/; HttpOnly; Max-Age=3600"],
            )
            .unwrap();

        let srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                assert!(req.contains("dm_session=att_tok_123"));
                let body = b"PDF-CONTENT-BYTES";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"invoice.pdf\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(body).await;
            }
        });

        let client = reqwest::Client::new();
        let upstream = ActiveUpstream {
            profile_id: "p1".into(),
            base_url,
        };

        // Non-download path must be rejected
        assert!(download_to_dir(
            &client,
            &cookies,
            &upstream,
            "/api/v1/accounts",
            &dir.path().join("dl")
        )
        .await
        .is_err());

        // Valid attachment path downloads with Cookie and saves sanitized filename
        let saved = download_to_dir(
            &client,
            &cookies,
            &upstream,
            "/api/v1/messages/7/attachments/0",
            &dir.path().join("dl"),
        )
        .await
        .unwrap();
        assert!(saved.file_name().unwrap().to_string_lossy().ends_with("-invoice.pdf"));
        assert_eq!(fs::read(&saved).unwrap(), b"PDF-CONTENT-BYTES");

        srv.await.unwrap();
    }

    #[test]
    fn mobile_preview_path_adds_inline_preview_only_for_attachment_endpoints() {
        let url = |suffix: &str| Url::parse(&format!("http://127.0.0.1{suffix}")).unwrap();
        assert_eq!(
            mobile_preview_path(&url("/api/v1/messages/7/attachments/0")),
            "/api/v1/messages/7/attachments/0?inline=1"
        );
        // Existing query parameters survive byte-for-byte; a stale inline flag is replaced.
        assert_eq!(
            mobile_preview_path(&url("/api/v1/messages/7/attachments/0?inline=0&x=a%20b")),
            "/api/v1/messages/7/attachments/0?x=a%20b&inline=1"
        );
        assert_eq!(
            mobile_preview_path(&url("/api/v1/messages/7/attachments/0?inline=1")),
            "/api/v1/messages/7/attachments/0?inline=1"
        );
        assert_eq!(
            mobile_preview_path(&url("/api/v1/messages/42/raw")),
            "/api/v1/messages/42/raw"
        );
        assert_eq!(
            mobile_preview_path(&url("/api/v1/messages/42/raw?inline=1")),
            "/api/v1/messages/42/raw?inline=1"
        );
        assert_eq!(
            mobile_preview_path(&url("/api/v1/messages/7/attachments/not-a-number")),
            "/api/v1/messages/7/attachments/not-a-number"
        );
    }

    #[tokio::test]
    async fn mobile_attachment_open_uses_one_time_bootstrap_url_with_inline_preview() {
        let dir = tempdir().unwrap();
        let gateway = start_test_gateway(dir.path()).await;
        let prefix = format!(
            "http://127.0.0.1:{}/__mobile_bootstrap?token=",
            gateway.port()
        );

        let url =
            mobile_attachment_bootstrap_url(&gateway, "/api/v1/messages/7/attachments/0").unwrap();
        assert!(url.starts_with(&prefix), "{url}");
        assert!(
            url.ends_with("&next=%2Fapi%2Fv1%2Fmessages%2F7%2Fattachments%2F0%3Finline%3D1"),
            "{url}"
        );
        // Every call mints a fresh single-use bootstrap token.
        let again =
            mobile_attachment_bootstrap_url(&gateway, "/api/v1/messages/7/attachments/0").unwrap();
        assert_ne!(url, again);

        // Raw messages keep their path untouched.
        let raw = mobile_attachment_bootstrap_url(&gateway, "/api/v1/messages/42/raw").unwrap();
        assert!(
            raw.ends_with("&next=%2Fapi%2Fv1%2Fmessages%2F42%2Fraw"),
            "{raw}"
        );

        // Existing query parameters are preserved and the preview flag is applied.
        let with_query = mobile_attachment_bootstrap_url(
            &gateway,
            "/api/v1/messages/7/attachments/0?inline=0&download=1",
        )
        .unwrap();
        assert!(
            with_query.ends_with(
                "&next=%2Fapi%2Fv1%2Fmessages%2F7%2Fattachments%2F0%3Fdownload%3D1%26inline%3D1"
            ),
            "{with_query}"
        );

        // Absolute URLs collapse to the validated gateway-relative path (host is never trusted).
        let absolute = mobile_attachment_bootstrap_url(
            &gateway,
            &format!(
                "http://127.0.0.1:{}/api/v1/messages/9/attachments/1",
                gateway.port()
            ),
        )
        .unwrap();
        assert!(
            absolute.ends_with("&next=%2Fapi%2Fv1%2Fmessages%2F9%2Fattachments%2F1%3Finline%3D1"),
            "{absolute}"
        );

        // Only same-origin attachment/raw downloads may be opened in the in-app browser.
        for rejected in [
            "/api/v1/accounts",
            "/api/v1/messages/7/attachments/0?inline=1",
            "javascript:alert(1)",
            "//evil.example/api/v1/messages/7/attachments/0",
        ] {
            let err = mobile_attachment_bootstrap_url(&gateway, rejected).unwrap_err();
            assert!(err.starts_with("[dm:download_blocked]"), "{rejected}: {err}");
        }

        assert_eq!(MOBILE_IN_APP_BROWSER, "inAppBrowser");
    }
}
