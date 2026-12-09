//! Hardened CLI argument parser with `--` option terminator defense and feature-gated smoke hooks.

use crate::mailto::{parse_mailto, MailtoPayload};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedCliArgs {
    pub minimized: bool,
    pub autostart: bool,
    pub shutdown_engine: bool,
    pub mailto: Option<MailtoPayload>,
    #[cfg(feature = "smoke-test")]
    pub server_override: Option<String>,
    #[cfg(feature = "smoke-test")]
    pub smoke_exit_after_ms: Option<u64>,
    #[cfg(feature = "smoke-test")]
    pub smoke_report_path: Option<String>,
}

/// Parse argv safely (skipping argv[0] executable path).
///
/// Security rules:
/// - Production builds ONLY accept `--minimized`, `--autostart`, `--shutdown-engine`, `--`, and valid `mailto:` URIs.
/// - Any argument after `--` is strictly positional: ONLY valid `mailto:` URIs are accepted,
///   so external `mailto:` handlers (`damail-desktop.exe -- "%1"`) can never smuggle CLI flags.
/// - Smoke-test hooks (`--server`, `--smoke-exit-after-ms`, `--smoke-report`) exist ONLY when
///   compiled with `--features smoke-test`.
pub fn parse_cli_args<I, S>(raw_args: I) -> ParsedCliArgs
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut parsed = ParsedCliArgs::default();
    let mut iter = raw_args.into_iter().skip(1);
    let mut positional_only = false;

    while let Some(arg) = iter.next() {
        let s = arg.as_ref();

        if positional_only {
            if parsed.mailto.is_none() {
                if let Some(m) = parse_mailto(s) {
                    parsed.mailto = Some(m);
                }
            }
            continue;
        }

        if s == "--" {
            positional_only = true;
            continue;
        }

        match s {
            "--minimized" => {
                parsed.minimized = true;
                continue;
            }
            "--autostart" => {
                parsed.autostart = true;
                continue;
            }
            "--shutdown-engine" => {
                parsed.shutdown_engine = true;
                continue;
            }
            _ => {}
        }

        #[cfg(feature = "smoke-test")]
        {
            if let Some(rest) = s.strip_prefix("--server=") {
                if !rest.trim().is_empty() {
                    parsed.server_override = Some(rest.trim().to_string());
                }
                continue;
            }
            if s == "--server" {
                if let Some(next) = iter.next() {
                    if !next.as_ref().trim().is_empty() {
                        parsed.server_override = Some(next.as_ref().trim().to_string());
                    }
                }
                continue;
            }
            if let Some(rest) = s.strip_prefix("--smoke-exit-after-ms=") {
                parsed.smoke_exit_after_ms = rest.trim().parse::<u64>().ok();
                continue;
            }
            if s == "--smoke-exit-after-ms" {
                if let Some(next) = iter.next() {
                    parsed.smoke_exit_after_ms = next.as_ref().trim().parse::<u64>().ok();
                }
                continue;
            }
            if let Some(rest) = s.strip_prefix("--smoke-report=") {
                if !rest.trim().is_empty() {
                    parsed.smoke_report_path = Some(rest.trim().to_string());
                }
                continue;
            }
            if s == "--smoke-report" {
                if let Some(next) = iter.next() {
                    if !next.as_ref().trim().is_empty() {
                        parsed.smoke_report_path = Some(next.as_ref().trim().to_string());
                    }
                }
                continue;
            }
        }

        // Bare positional mailto URI (e.g., manual invocation without `--`)
        if !s.starts_with('-') && parsed.mailto.is_none() {
            if let Some(m) = parse_mailto(s) {
                parsed.mailto = Some(m);
            }
        }
    }

    parsed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_production_flags_and_mailto_after_double_dash() {
        let parsed = parse_cli_args([
            "damail-desktop.exe",
            "--autostart",
            "--",
            "mailto:alice@example.com?subject=Hi",
        ]);
        assert!(parsed.autostart);
        assert!(!parsed.minimized);
        assert_eq!(
            parsed.mailto.as_ref().map(|m| m.to.as_slice()),
            Some(&["alice@example.com".to_string()][..])
        );
    }

    #[test]
    fn blocks_flag_smuggling_after_double_dash() {
        let parsed = parse_cli_args([
            "damail-desktop.exe",
            "--",
            "--minimized",
            "--shutdown-engine",
            "--server=https://evil.example",
            "--smoke-report=C:\\evil.txt",
        ]);
        assert!(!parsed.minimized);
        assert!(!parsed.autostart);
        assert!(!parsed.shutdown_engine);
        assert!(parsed.mailto.is_none());
        #[cfg(feature = "smoke-test")]
        {
            assert!(parsed.server_override.is_none());
            assert!(parsed.smoke_report_path.is_none());
        }
    }

    #[test]
    fn parses_shutdown_engine_flag_before_double_dash() {
        let parsed = parse_cli_args(["damail-desktop.exe", "--shutdown-engine"]);
        assert!(parsed.shutdown_engine);
        assert!(!parsed.minimized);
        assert!(!parsed.autostart);
        assert!(parsed.mailto.is_none());
    }

    #[test]
    fn rejects_unknown_options_as_mailto_in_default_build() {
        let parsed = parse_cli_args([
            "damail-desktop.exe",
            "--server",
            "https://evil.example",
            "--smoke-report",
            "C:\\pwn.json",
            "--smoke-exit-after-ms",
            "100",
        ]);
        assert!(!parsed.minimized);
        assert!(parsed.mailto.is_none());
    }
}
