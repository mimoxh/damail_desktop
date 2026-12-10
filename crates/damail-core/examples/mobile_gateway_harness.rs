//! Lightweight CLI harness around the real `damail_core::gateway` + `ProfileCookieStore`
//! for automated narrow-viewport E2E verification against `mobile/dist/`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use damail_core::cookie_jar::ProfileCookieStore;
use damail_core::gateway::{start_gateway, ActiveUpstream, StaticAssetSource};
use std::io::BufRead;

struct DiskAssetSource {
    root: PathBuf,
}

fn guess_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

impl StaticAssetSource for DiskAssetSource {
    fn get(&self, rel: &str) -> Option<(Vec<u8>, String)> {
        let clean = rel.trim_start_matches('/');
        let key = if clean.is_empty() { "index.html" } else { clean };
        if key.contains("..") {
            return None;
        }
        let candidate = self.root.join(key);
        if candidate.is_file() {
            let bytes = fs::read(&candidate).ok()?;
            return Some((bytes, guess_mime(&candidate).to_string()));
        }
        None
    }
}

#[tokio::main]
async fn main() {
    let dist_dir = std::env::var("DAMAIL_DIST_DIR")
        .map(PathBuf::from)
        .expect("DAMAIL_DIST_DIR env var required");
    let data_dir = std::env::var("DAMAIL_DATA_DIR")
        .map(PathBuf::from)
        .expect("DAMAIL_DATA_DIR env var required");
    let upstream_url = std::env::var("DAMAIL_UPSTREAM_URL").ok();
    let profile_id = std::env::var("DAMAIL_PROFILE_ID").unwrap_or_else(|_| "srv-a".into());

    let cookie_file = data_dir.join("cookies.dat");
    let cookies = Arc::new(ProfileCookieStore::load_sandbox_aes(cookie_file.clone()));
    let assets = Arc::new(DiskAssetSource { root: dist_dir });

    let gw = start_gateway(Arc::clone(&cookies), assets, None, Some(0))
        .await
        .expect("start_gateway");

    if let Some(base_url) = upstream_url {
        gw.set_active_upstream(Some(ActiveUpstream {
            profile_id,
            base_url,
        }));
    }

    let bootstrap_url = gw.mobile_bootstrap_url("/");
    println!(
        "{}",
        serde_json::json!({
            "origin": gw.origin(),
            "port": gw.port(),
            "bootstrapUrl": bootstrap_url,
            "cookieFile": cookie_file.to_string_lossy(),
        })
    );

    // Read line-delimited JSON commands from stdin to switch upstreams at runtime
    let gw_for_stdin = Arc::clone(&gw);
    let _ = tokio::task::spawn_blocking(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                if let Some(sw) = val.get("switch") {
                    let pid = sw["profileId"].as_str().unwrap_or("srv-b").to_string();
                    let url = sw["baseUrl"].as_str().unwrap_or("").to_string();
                    if url.is_empty() {
                        gw_for_stdin.set_active_upstream(None);
                    } else {
                        gw_for_stdin.set_active_upstream(Some(ActiveUpstream {
                            profile_id: pid,
                            base_url: url,
                        }));
                    }
                    println!(r#"{{"switched":true}}"#);
                }
            }
        }
    })
    .await;
}
