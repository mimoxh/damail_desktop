//! Incremental deduplicated notification engine, baseline cursor state machine,
//! high-confidence OTP extraction, and recent verification code cache.

use std::collections::{HashSet, VecDeque};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::config::NotificationSettings;

const MAX_SEEN_IDS: usize = 2000;
const MAX_RECENT_CODES: usize = 12;

/// Summary of an unread mail item reported from the authenticated DaMail WebView.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailNotificationItem {
    pub message_id: i64,
    pub thread_id: String,
    pub from: String,
    pub subject: String,
    #[serde(default)]
    pub snippet: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub ai_codes: Vec<String>,
}

/// Summary of an AI Agent pending approval draft reported from `/api/v1/drafts?status=pending`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDraftItem {
    pub id: i64,
    pub subject: String,
    #[serde(default)]
    pub to_summary: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub note: Option<String>,
}

/// Snapshot synced from the same-origin DaMail WebView bridge.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSnapshot {
    /// Active server origin / profile key so switching servers resets the baseline cursor!
    pub server_key: String,
    pub unread_total: u32,
    pub pending_approval_total: u32,
    #[serde(default)]
    pub unread_items: Vec<MailNotificationItem>,
    #[serde(default)]
    pub pending_drafts: Vec<PendingDraftItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentOtpEntry {
    pub code: String,
    pub message_id: i64,
    pub thread_id: String,
    pub from: String,
    pub subject: String,
    pub received_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NotificationKind {
    NewMail,
    VerificationCode,
    PendingApproval,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingNotification {
    pub kind: NotificationKind,
    pub title: String,
    pub body: String,
    pub otp_code: Option<String>,
    pub thread_id: Option<String>,
    pub draft_id: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct SnapshotDiffOutcome {
    pub notifications: Vec<OutgoingNotification>,
    pub auto_copy_code: Option<String>,
    pub baseline_seeded: bool,
}

/// Stateful incremental notification cursor.
///
/// Key invariant:
/// - On the FIRST snapshot after startup or after switching `server_key`, all currently unread
///   message IDs and pending draft IDs are recorded into the baseline cursor WITHOUT emitting
///   notifications (preventing initial startup flood!).
/// - Subsequent snapshots only emit notifications for newly appearing IDs not yet seen.
#[derive(Debug, Default)]
pub struct NotificationTracker {
    active_server_key: Option<String>,
    initialized: bool,
    seen_message_ids: HashSet<i64>,
    seen_message_order: VecDeque<i64>,
    seen_pending_draft_ids: HashSet<i64>,
    seen_pending_order: VecDeque<i64>,
    recent_codes: VecDeque<RecentOtpEntry>,
}

impl NotificationTracker {
    pub fn reset(&mut self) {
        self.active_server_key = None;
        self.initialized = false;
        self.seen_message_ids.clear();
        self.seen_message_order.clear();
        self.seen_pending_draft_ids.clear();
        self.seen_pending_order.clear();
    }

    pub fn recent_codes(&self) -> Vec<RecentOtpEntry> {
        self.recent_codes.iter().cloned().collect()
    }

    fn remember_message(&mut self, id: i64) -> bool {
        if !self.seen_message_ids.insert(id) {
            return false;
        }
        self.seen_message_order.push_back(id);
        while self.seen_message_order.len() > MAX_SEEN_IDS {
            if let Some(old) = self.seen_message_order.pop_front() {
                self.seen_message_ids.remove(&old);
            }
        }
        true
    }

    fn remember_pending_draft(&mut self, id: i64) -> bool {
        if !self.seen_pending_draft_ids.insert(id) {
            return false;
        }
        self.seen_pending_order.push_back(id);
        while self.seen_pending_order.len() > MAX_SEEN_IDS {
            if let Some(old) = self.seen_pending_order.pop_front() {
                self.seen_pending_draft_ids.remove(&old);
            }
        }
        true
    }

    fn push_recent_code(&mut self, entry: RecentOtpEntry) {
        self.recent_codes
            .retain(|existing| !(existing.message_id == entry.message_id && existing.code == entry.code));
        self.recent_codes.push_front(entry);
        while self.recent_codes.len() > MAX_RECENT_CODES {
            self.recent_codes.pop_back();
        }
    }

    pub fn process_snapshot(
        &mut self,
        snapshot: &MailSnapshot,
        prefs: &NotificationSettings,
        now_ms: u64,
    ) -> SnapshotDiffOutcome {
        let server_changed = self.active_server_key.as_deref() != Some(snapshot.server_key.as_str());
        if server_changed || !self.initialized {
            self.reset();
            self.active_server_key = Some(snapshot.server_key.clone());
            self.initialized = true;
            for item in &snapshot.unread_items {
                self.remember_message(item.message_id);
                if let Some(code) = resolve_otp_code(item) {
                    self.push_recent_code(RecentOtpEntry {
                        code,
                        message_id: item.message_id,
                        thread_id: item.thread_id.clone(),
                        from: item.from.clone(),
                        subject: item.subject.clone(),
                        received_at_ms: now_ms,
                    });
                }
            }
            for draft in &snapshot.pending_drafts {
                self.remember_pending_draft(draft.id);
            }
            return SnapshotDiffOutcome {
                notifications: Vec::new(),
                auto_copy_code: None,
                baseline_seeded: true,
            };
        }

        let mut outcome = SnapshotDiffOutcome::default();
        let can_notify = prefs.enabled && !prefs.do_not_disturb;

        // 1. Check new AI Agent pending approvals first (high priority DaMail safety gate)
        for draft in &snapshot.pending_drafts {
            if !self.remember_pending_draft(draft.id) {
                continue;
            }
            if can_notify && prefs.pending_approval {
                let source_label = match draft.source.as_str() {
                    "mcp" => "AI Agent (MCP)",
                    "api" => "API",
                    "assistant" => "AI 助手",
                    "rule" => "自动化规则",
                    _ => "外部来源",
                };
                let subject = if draft.subject.trim().is_empty() {
                    "(无主题)".to_string()
                } else {
                    draft.subject.clone()
                };
                let recipient_hint = if draft.to_summary.trim().is_empty() {
                    String::new()
                } else {
                    format!("收件人：{} · ", draft.to_summary.trim())
                };
                outcome.notifications.push(OutgoingNotification {
                    kind: NotificationKind::PendingApproval,
                    title: format!("待审批发信 · {source_label}"),
                    body: format!("{recipient_hint}{subject}"),
                    otp_code: None,
                    thread_id: None,
                    draft_id: Some(draft.id),
                });
            }
        }

        // 2. Check new unread emails & OTP codes
        for item in &snapshot.unread_items {
            if !self.remember_message(item.message_id) {
                continue;
            }
            let otp = resolve_otp_code(item);
            if let Some(code) = &otp {
                self.push_recent_code(RecentOtpEntry {
                    code: code.clone(),
                    message_id: item.message_id,
                    thread_id: item.thread_id.clone(),
                    from: item.from.clone(),
                    subject: item.subject.clone(),
                    received_at_ms: now_ms,
                });
                if prefs.auto_copy_otp && outcome.auto_copy_code.is_none() {
                    outcome.auto_copy_code = Some(code.clone());
                }
            }

            if !can_notify {
                continue;
            }

            let subject = if item.subject.trim().is_empty() {
                "(无主题)".to_string()
            } else {
                item.subject.clone()
            };

            if let (Some(code), true) = (otp, prefs.otp_alert) {
                let copy_hint = if prefs.auto_copy_otp {
                    "（已自动复制到剪贴板）"
                } else {
                    "（可在桌面端一键复制）"
                };
                outcome.notifications.push(OutgoingNotification {
                    kind: NotificationKind::VerificationCode,
                    title: format!("验证码：{code} · {}", item.from),
                    body: format!("{subject} {copy_hint}"),
                    otp_code: Some(code),
                    thread_id: Some(item.thread_id.clone()),
                    draft_id: None,
                });
            } else if prefs.new_mail {
                let body = if item.snippet.trim().is_empty() {
                    subject
                } else {
                    format!("{subject}\n{}", truncate_chars(item.snippet.trim(), 100))
                };
                outcome.notifications.push(OutgoingNotification {
                    kind: NotificationKind::NewMail,
                    title: format!("新邮件 · {}", item.from),
                    body,
                    otp_code: None,
                    thread_id: Some(item.thread_id.clone()),
                    draft_id: None,
                });
            }
        }

        outcome
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Resolve OTP verification code from DaMail AI extracted codes first,
/// falling back to high-confidence context-aware regex extraction.
pub fn resolve_otp_code(item: &MailNotificationItem) -> Option<String> {
    for code in &item.ai_codes {
        let trimmed = code.trim();
        if is_valid_code_token(trimmed) {
            return Some(trimmed.to_string());
        }
    }
    let combined = format!("{}\n{}", item.subject, item.snippet);
    extract_high_confidence_otp(&combined)
}

fn is_valid_code_token(token: &str) -> bool {
    let len = token.len();
    if !(4..=8).contains(&len) {
        return false;
    }
    // Must contain at least one digit and only ASCII alphanumerics
    token.chars().all(|c| c.is_ascii_alphanumeric()) && token.chars().any(|c| c.is_ascii_digit())
}

/// Extract a 4–8 character verification code ONLY when strong OTP context keywords appear nearby.
/// Avoids false positives on years (`2026`), order numbers, or prices.
pub fn extract_high_confidence_otp(text: &str) -> Option<String> {
    static KEYWORD_BEFORE: OnceLock<Regex> = OnceLock::new();
    static KEYWORD_AFTER: OnceLock<Regex> = OnceLock::new();

    // Keyword followed within short distance by 4..8 digit or uppercase-alnum code (at least 1 digit)
    let re_before = KEYWORD_BEFORE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:验证码|校验码|动态码|安全码|确认码|登录码|verification\s*code|security\s*code|login\s*code|passcode|one[- ]time\s*(?:password|code)|otp)[^\nA-Za-z0-9]{0,24}(?:is|为|是|:|：)?\s*([A-Z0-9]{4,8})\b",
        )
        .expect("valid otp before regex")
    });

    for cap in re_before.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            let candidate = m.as_str();
            if is_plausible_otp(candidate) {
                return Some(candidate.to_string());
            }
        }
    }

    // Code followed immediately by "is your verification code" / "是您的验证码"
    let re_after = KEYWORD_AFTER.get_or_init(|| {
        Regex::new(
            r"(?i)\b([0-9]{4,8})\s*(?:is\s+(?:your\s+)?(?:verification|security|login|one[- ]time)\s*code|是(?:您|你)的(?:验证码|安全码|校验码|动态码))",
        )
        .expect("valid otp after regex")
    });

    for cap in re_after.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            let candidate = m.as_str();
            if is_plausible_otp(candidate) {
                return Some(candidate.to_string());
            }
        }
    }

    None
}

fn is_plausible_otp(candidate: &str) -> bool {
    if !is_valid_code_token(candidate) {
        return false;
    }
    // Reject obvious standalone years like 2024..2035 if 4 digits? Actually keep 4-8 digits
    // only reject pure alpha words (already enforced by has_digit) and strings with mixed lowercase.
    if candidate.chars().any(|c| c.is_ascii_lowercase()) {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_mail(id: i64, subject: &str, snippet: &str, ai_codes: Vec<&str>) -> MailNotificationItem {
        MailNotificationItem {
            message_id: id,
            thread_id: format!("th-{id}"),
            from: "GitHub".into(),
            subject: subject.into(),
            snippet: snippet.into(),
            category: None,
            ai_codes: ai_codes.into_iter().map(String::from).collect(),
        }
    }

    #[test]
    fn first_snapshot_seeds_baseline_without_flooding() {
        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();

        let initial = MailSnapshot {
            server_key: "https://mail.a.test".into(),
            unread_total: 2,
            pending_approval_total: 1,
            unread_items: vec![
                sample_mail(101, "Old unread", "hello", vec![]),
                sample_mail(102, "Old code", "您的验证码是 482910", vec![]),
            ],
            pending_drafts: vec![PendingDraftItem {
                id: 9,
                subject: "Existing pending".into(),
                to_summary: "boss@example.com".into(),
                source: "mcp".into(),
                note: None,
            }],
        };

        let first = tracker.process_snapshot(&initial, &prefs, 1000);
        assert!(first.baseline_seeded);
        assert!(first.notifications.is_empty(), "baseline must NOT flood notifications");
        // Recent OTP panel still populates from existing unread OTP for convenience
        assert_eq!(tracker.recent_codes().len(), 1);
        assert_eq!(tracker.recent_codes()[0].code, "482910");

        // Second snapshot with same IDs produces zero notifications
        let repeat = tracker.process_snapshot(&initial, &prefs, 2000);
        assert!(!repeat.baseline_seeded);
        assert!(repeat.notifications.is_empty());

        // Third snapshot adds 1 new OTP mail + 1 new pending approval draft
        let mut prefs_auto = prefs.clone();
        prefs_auto.auto_copy_otp = true;
        let next = MailSnapshot {
            server_key: "https://mail.a.test".into(),
            unread_total: 3,
            pending_approval_total: 2,
            unread_items: vec![
                sample_mail(101, "Old unread", "hello", vec![]),
                sample_mail(103, "Login alert", "Your verification code: 739104", vec![]),
            ],
            pending_drafts: vec![
                PendingDraftItem {
                    id: 9,
                    subject: "Existing pending".into(),
                    to_summary: "boss@example.com".into(),
                    source: "mcp".into(),
                    note: None,
                },
                PendingDraftItem {
                    id: 10,
                    subject: "Quarterly report".into(),
                    to_summary: "team@example.com".into(),
                    source: "mcp".into(),
                    note: None,
                },
            ],
        };

        let third = tracker.process_snapshot(&next, &prefs_auto, 3000);
        assert_eq!(third.notifications.len(), 2);
        assert_eq!(third.notifications[0].kind, NotificationKind::PendingApproval);
        assert_eq!(third.notifications[0].draft_id, Some(10));
        assert_eq!(third.notifications[1].kind, NotificationKind::VerificationCode);
        assert_eq!(third.notifications[1].otp_code.as_deref(), Some("739104"));
        assert_eq!(third.auto_copy_code.as_deref(), Some("739104"));

        // Switching server resets baseline cleanly with zero flood
        let other_server = MailSnapshot {
            server_key: "https://mail.b.test".into(),
            unread_total: 1,
            pending_approval_total: 0,
            unread_items: vec![sample_mail(500, "Server B mail", "hi", vec![])],
            pending_drafts: vec![],
        };
        let switched = tracker.process_snapshot(&other_server, &prefs_auto, 4000);
        assert!(switched.baseline_seeded);
        assert!(switched.notifications.is_empty());
    }

    #[test]
    fn dnd_suppresses_notifications_but_tracks_cursor() {
        let mut tracker = NotificationTracker::default();
        let mut prefs = NotificationSettings::default();
        let base = MailSnapshot {
            server_key: "http://localhost:8787".into(),
            unread_total: 0,
            pending_approval_total: 0,
            unread_items: vec![],
            pending_drafts: vec![],
        };
        tracker.process_snapshot(&base, &prefs, 1000);

        prefs.do_not_disturb = true;
        let arrived = MailSnapshot {
            server_key: "http://localhost:8787".into(),
            unread_total: 1,
            pending_approval_total: 0,
            unread_items: vec![sample_mail(201, "Hello", "world", vec![])],
            pending_drafts: vec![],
        };
        let out = tracker.process_snapshot(&arrived, &prefs, 2000);
        assert!(out.notifications.is_empty());

        // Turning DND off later does NOT re-fire already seen message 201
        prefs.do_not_disturb = false;
        let out2 = tracker.process_snapshot(&arrived, &prefs, 3000);
        assert!(out2.notifications.is_empty());
    }

    #[test]
    fn otp_extraction_prefers_ai_and_handles_bilingual_patterns() {
        // AI extracted code wins
        let ai_mail = sample_mail(1, "Notice", "no code in snippet", vec!["A9K204"]);
        assert_eq!(resolve_otp_code(&ai_mail).as_deref(), Some("A9K204"));

        // Chinese contexts
        assert_eq!(
            extract_high_confidence_otp("【某云】您的登录验证码为：619284，5分钟内有效").as_deref(),
            Some("619284")
        );
        assert_eq!(
            extract_high_confidence_otp("582913 是您的安全码，请勿泄露").as_deref(),
            Some("582913")
        );

        // English contexts
        assert_eq!(
            extract_high_confidence_otp("Your GitHub verification code is 849201.").as_deref(),
            Some("849201")
        );
        assert_eq!(
            extract_high_confidence_otp("One-time passcode: 9048").as_deref(),
            Some("9048")
        );

        // Non-OTP ordinary numbers must NOT match
        assert_eq!(
            extract_high_confidence_otp("Invoice #20261208 for $1280 due tomorrow"),
            None
        );
    }
}
