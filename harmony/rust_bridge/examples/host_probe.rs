//! Host (macOS) dry-run harness for the HarmonyOS probe gateway + mock upstream + self-check page.
//! It reuses the exact `mock_upstream.rs` and embedded `web/` assets shipped in the OHOS bridge so
//! the ArkWeb self-check page and gateway routes can be exercised in a desktop browser before an
//! emulator image is available. ArkTS-only checks (Asset Kit) remain unimplemented on host.

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;

#[path = "../src/mock_upstream.rs"]
mod mock_upstream;

use damail_core::cookie_jar::ProfileCookieStore;
use damail_core::gateway::{start_gateway, ActiveUpstream, StaticAssetSource};
use mock_upstream::MockServer;

const INDEX_HTML: &str = include_str!("../web/index.html");
const SELFCHECK_JS: &str = include_str!("../web/selfcheck.js");

struct HostAssets;

impl StaticAssetSource for HostAssets {
    fn get(&self, path: &str) -> Option<(Vec<u8>, String)> {
        match path.trim_start_matches('/') {
            "" | "index.html" => Some((
                INDEX_HTML.as_bytes().to_vec(),
                "text/html; charset=utf-8".to_string(),
            )),
            "selfcheck.js" => Some((
                SELFCHECK_JS.as_bytes().to_vec(),
                "application/javascript; charset=utf-8".to_string(),
            )),
            _ => None,
        }
    }
}

#[tokio::main]
async fn main() {
    let data_dir = std::env::var("DAMAIL_PROBE_DATA_DIR")
        .unwrap_or_else(|_| "/tmp/damail-harmony-probe-host".to_string());
    let preferred: u16 = std::env::var("DAMAIL_PROBE_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(43873);
    let _ = std::fs::create_dir_all(&data_dir);

    let cookies = Arc::new(ProfileCookieStore::load_sandbox_aes(
        PathBuf::from(&data_dir).join("cookies.dat"),
    ));
    let gw = start_gateway(cookies, Arc::new(HostAssets), None, Some(preferred))
        .await
        .expect("start_gateway");
    let mock = MockServer::start(Arc::clone(&gw))
        .await
        .expect("mock server");
    gw.set_active_upstream(Some(ActiveUpstream {
        profile_id: "host-probe".to_string(),
        base_url: format!("http://127.0.0.1:{}", mock.port),
    }));

    println!("origin={}", gw.origin());
    println!("mock_port={}", mock.port);
    println!("bootstrap={}", gw.mobile_bootstrap_url("/"));
    let _ = std::io::stdout().flush();

    let mut line = String::new();
    let _ = std::io::stdin().read_line(&mut line);
    gw.simulate_listener_drop().await;
    mock.stop();
}
