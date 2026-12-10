//! Shared platform-independent Rust core for DaMail Desktop (Windows & macOS)
//! and DaMail Mobile (Android & iOS).
//!
//! Contains zero platform UI dependencies so Windows, macOS, Android, and iOS share
//! one rigorously tested implementation of:
//! - Strict URL normalization, gateway origin validation, and external link isolation (`url_guard`)
//! - RFC 6068 `mailto:` URI parsing (`mailto`)
//! - Origin-bound, `Secure`-aware, AES-256-GCM / DPAPI pluggable persistent cookie jar (`cookie_jar`)
//! - Local `127.0.0.1` loopback HTTP/SSE reverse-proxy gateway with `dm_gw_auth` & self-healing (`gateway`)
//! - Remote DaMail server connectivity probe with safe redirect enforcement (`probe`)
//! - Deduplicated high-watermark notification engine, quiet hours, and phishing-guarded OTP extractor (`notifications`)
//! - Community client release update checker isolated to `mimoxh/damail_desktop` (`updates`)
//! - Local timezone helpers (`time`)

pub use reqwest;

pub mod cookie_jar;
pub mod gateway;
pub mod mailto;
pub mod notifications;
pub mod probe;
pub mod time;
pub mod updates;
pub mod url_guard;
