//! Disk-backed `StaticAssetSource` for the HarmonyOS HAP.
//!
//! ArkTS copies `resources/rawfile/web/**` into the app sandbox on startup:
//! - `web/mobile/**`  — Vite build of `mobile/src` (5-tab mobile shell)
//! - `web/desktop/**` — Vite build of `desktop/src` + `web/src` (2in1/wide desktop shell)
//! - `web/probe/**`   — hidden debug self-check page served only under `/__probe/`
//!
//! The active shell is selected by ArkTS from device type + window width and can be switched at
//! runtime; both shells share the gateway root `/` (SPA routes like `/mail` fall back to the
//! active shell's `index.html`).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use damail_core::gateway::StaticAssetSource;

pub const SHELL_MOBILE: &str = "mobile";
pub const SHELL_DESKTOP: &str = "desktop";

pub struct DiskAssets {
    root: PathBuf,
    shell: Mutex<String>,
}

impl DiskAssets {
    pub fn new(root: PathBuf, initial_shell: &str) -> Self {
        let shell = if initial_shell == SHELL_DESKTOP {
            SHELL_DESKTOP
        } else {
            SHELL_MOBILE
        };
        Self {
            root,
            shell: Mutex::new(shell.to_string()),
        }
    }

    pub fn set_shell(&self, shell: &str) -> String {
        let next = if shell == SHELL_DESKTOP {
            SHELL_DESKTOP
        } else {
            SHELL_MOBILE
        };
        *self.shell.lock().unwrap() = next.to_string();
        next.to_string()
    }

    pub fn shell(&self) -> String {
        self.shell.lock().unwrap().clone()
    }

    fn read_in(dir: &Path, rel: &str) -> Option<(Vec<u8>, String)> {
        let candidate = dir.join(rel);
        if !candidate.is_file() {
            return None;
        }
        let bytes = fs::read(&candidate).ok()?;
        Some((bytes, guess_mime(&candidate).to_string()))
    }
}

impl StaticAssetSource for DiskAssets {
    fn get(&self, path: &str) -> Option<(Vec<u8>, String)> {
        let clean = path.trim_start_matches('/');
        if clean.contains("..") || clean.contains('\\') || clean.contains('\0') {
            return None;
        }
        // Hidden debug probe page (never linked from the production UI).
        if clean == "__probe" || clean == "__probe/" || clean == "__probe/index.html" {
            return Self::read_in(&self.root.join("probe"), "index.html");
        }
        if let Some(rest) = clean.strip_prefix("__probe/") {
            return Self::read_in(&self.root.join("probe"), rest);
        }

        let active = self.shell.lock().unwrap().clone();
        let active_dir = self.root.join(&active);
        if clean.is_empty() {
            return Self::read_in(&active_dir, "index.html");
        }
        if let Some(found) = Self::read_in(&active_dir, clean) {
            return Some(found);
        }
        // Hashed Vite assets are unique per shell; allow falling back to the other build so
        // in-flight navigations during a shell switch still load their chunks.
        let other = if active == SHELL_DESKTOP {
            SHELL_MOBILE
        } else {
            SHELL_DESKTOP
        };
        Self::read_in(&self.root.join(other), clean)
    }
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
        Some("json") | Some("map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        Some("webmanifest") => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (PathBuf, DiskAssets) {
        let dir = std::env::temp_dir().join(format!(
            "damail-harmony-assets-test-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        for (shell, marker) in [(SHELL_MOBILE, "mobile-index"), (SHELL_DESKTOP, "desktop-index")] {
            let d = dir.join(shell).join("assets");
            fs::create_dir_all(&d).unwrap();
            fs::write(dir.join(shell).join("index.html"), format!("<html>{marker}</html>")).unwrap();
            fs::write(d.join(format!("index-{shell}.js")), format!("console.log('{shell}')")).unwrap();
        }
        fs::create_dir_all(dir.join("probe")).unwrap();
        fs::write(dir.join("probe").join("index.html"), "<html>probe</html>").unwrap();
        fs::write(dir.join("probe").join("selfcheck.js"), "// probe").unwrap();
        let assets = DiskAssets::new(dir.clone(), SHELL_MOBILE);
        (dir, assets)
    }

    #[test]
    fn switches_active_shell_and_serves_hidden_probe() {
        let (dir, assets) = setup();
        let (idx, mime) = assets.get("").unwrap();
        assert!(String::from_utf8_lossy(&idx).contains("mobile-index"));
        assert_eq!(mime, "text/html; charset=utf-8");

        assets.set_shell(SHELL_DESKTOP);
        let (idx, _) = assets.get("index.html").unwrap();
        assert!(String::from_utf8_lossy(&idx).contains("desktop-index"));

        // Hashed assets from the inactive shell remain reachable during a switch.
        assert!(assets.get("assets/index-mobile.js").is_some());
        assert!(assets.get("assets/index-desktop.js").is_some());

        let (probe, _) = assets.get("__probe/").unwrap();
        assert!(String::from_utf8_lossy(&probe).contains("probe"));
        assert!(assets.get("__probe/selfcheck.js").is_some());

        // Path traversal is rejected.
        assert!(assets.get("../secrets").is_none());
        assert!(assets.get("assets/../../probe/index.html").is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
