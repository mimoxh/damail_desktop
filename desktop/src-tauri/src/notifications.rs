//! Incremental deduplicated notification engine, baseline cursor state machine,
//! phishing-aware high-confidence OTP extraction, burst folding, and recent code cache.

use std::collections::{HashSet, VecDeque};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::config::NotificationSettings;

const MAX_SEEN_IDS: usize = 2000;
const MAX_RECENT_CODES: usize = 12;
const MAX_NOTIFICATIONS_PER_SYNC: usize = 3;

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
    /// Upstream phishing risk verdict (`"suspicious"` | `"dangerous"` | `None`).
    #[serde(default)]
    pub risk: Option<String>,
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
    Summary,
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
    /// Reset all cursor state AND cached verification codes (e.g. when switching servers).
    pub fn reset(&mut self) {
        self.active_server_key = None;
        self.initialized = false;
        self.seen_message_ids.clear();
        self.seen_message_order.clear();
        self.seen_pending_draft_ids.clear();
        self.seen_pending_order.clear();
        self.recent_codes.clear();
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
        self.recent_codes.retain(|existing| {
            !(existing.message_id == entry.message_id && existing.code == entry.code)
        });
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
        let server_changed =
            self.active_server_key.as_deref() != Some(snapshot.server_key.as_str());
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
        let mut raw_notifications: Vec<OutgoingNotification> = Vec::new();
        let mut new_pending_count = 0usize;
        let mut new_mail_count = 0usize;

        // 1. Check new AI Agent pending approvals first (high-priority DaMail safety gate)
        for draft in &snapshot.pending_drafts {
            if !self.remember_pending_draft(draft.id) {
                continue;
            }
            if can_notify && prefs.pending_approval {
                new_pending_count += 1;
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
                raw_notifications.push(OutgoingNotification {
                    kind: NotificationKind::PendingApproval,
                    title: format!("待审批发信 · {source_label}"),
                    body: format!("{recipient_hint}{subject}"),
                    otp_code: None,
                    thread_id: None,
                    draft_id: Some(draft.id),
                });
            }
        }

        // 2. Check new unread emails & phishing-guarded OTP codes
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
                // Never silently overwrite clipboard while notifications are disabled or in DND
                if can_notify && prefs.auto_copy_otp && outcome.auto_copy_code.is_none() {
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
                new_mail_count += 1;
                let copy_hint = if prefs.auto_copy_otp {
                    "（已自动复制到剪贴板）"
                } else {
                    "（点击通知或按钮可复制）"
                };
                raw_notifications.push(OutgoingNotification {
                    kind: NotificationKind::VerificationCode,
                    title: format!("验证码：{code} · {}", item.from),
                    body: format!("{subject} {copy_hint}"),
                    otp_code: Some(code),
                    thread_id: Some(item.thread_id.clone()),
                    draft_id: None,
                });
            } else if prefs.new_mail {
                new_mail_count += 1;
                let body = if item.snippet.trim().is_empty() {
                    subject
                } else {
                    format!("{subject}\n{}", truncate_chars(item.snippet.trim(), 100))
                };
                raw_notifications.push(OutgoingNotification {
                    kind: NotificationKind::NewMail,
                    title: format!("新邮件 · {}", item.from),
                    body,
                    otp_code: None,
                    thread_id: Some(item.thread_id.clone()),
                    draft_id: None,
                });
            }
        }

        // 3. Burst folding: if a single sync produces > 3 notifications, fold into 1 concise summary
        if raw_notifications.len() > MAX_NOTIFICATIONS_PER_SYNC {
            let mut parts: Vec<String> = Vec::new();
            if new_pending_count > 0 {
                parts.push(format!("{new_pending_count} 封待审批发信"));
            }
            if new_mail_count > 0 {
                parts.push(format!("{new_mail_count} 封新邮件"));
            }
            let summary_title = format!("DaMail 收到 {} 条新动态", raw_notifications.len());
            let summary_body = format!(
                "包含 {}，点击打开 DaMail 查看详情。",
                parts.join("、")
            );
            outcome.notifications.push(OutgoingNotification {
                kind: if new_pending_count > 0 {
                    NotificationKind::PendingApproval
                } else {
                    NotificationKind::Summary
                },
                title: summary_title,
                body: summary_body,
                otp_code: None,
                thread_id: None,
                draft_id: None,
            });
        } else {
            outcome.notifications = raw_notifications;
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
/// falling back to strict context-aware regex extraction.
///
/// Mirrors upstream `guardInsight` (`server/src/services/security.ts`):
/// NEVER extracts or auto-copies verification codes from `risk == "dangerous"` phishing emails.
pub fn resolve_otp_code(item: &MailNotificationItem) -> Option<String> {
    if item.risk.as_deref() == Some("dangerous") {
        return None;
    }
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
    token.chars().all(|c| c.is_ascii_alphanumeric())
        && token.chars().any(|c| c.is_ascii_digit())
        && !token.chars().any(|c| c.is_ascii_lowercase())
}

fn has_disqualifying_neighbors(text: &str, start: usize, end: usize) -> bool {
    let prev = text[..start].chars().next_back();
    let next_chars: Vec<char> = text[end..].chars().take(2).collect();
    let next = next_chars.first().copied();
    let next2 = next_chars.get(1).copied();

    // Exclude hex colors (#519204, #FF5500), currency/date/decimal prefixes, or glued alphanumerics
    if matches!(prev, Some('#' | '-' | '/' | '.' | '$' | '¥' | '€')) {
        return true;
    }
    if prev.map(|c| c.is_ascii_alphanumeric()).unwrap_or(false) {
        return true;
    }
    if next.map(|c| c.is_ascii_alphanumeric()).unwrap_or(false) {
        return true;
    }
    // Exclude dates like 2026-12-08, 2026/12/08, 2026.12.08, 2026年, 2026月, percentages
    if matches!(next, Some('年' | '月' | '日' | '%')) {
        return true;
    }
    if matches!(next, Some('-' | '/' | '.')) && next2.map(|c| c.is_ascii_digit()).unwrap_or(false) {
        return true;
    }
    false
}

/// Extract a 4–8 character verification code ONLY when an explicit OTP keyword is directly
/// adjacent to the code with strict punctuation/connector boundaries.
///
/// Explicitly rejects:
/// - Distant numbers separated by unrelated words ("验证码，客服热线：95588", "账单编号：88492019")
/// - Hex color codes ("#519204", "OTP: #FF5500")
/// - Dates and calendar years ("2026-12-08", "安全码政策更新（2026）")
pub fn extract_high_confidence_otp(text: &str) -> Option<String> {
    static KEYWORD_BEFORE: OnceLock<Regex> = OnceLock::new();
    static KEYWORD_AFTER: OnceLock<Regex> = OnceLock::new();

    // Strict delimiter between keyword and code: only whitespace, `is`/`为`/`是`, `:`/`：`,
    // and at most 2 opening bracket/quote chars (NO arbitrary words, NO `#`).
    let re_before = KEYWORD_BEFORE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:验证码|校验码|动态码|安全码|确认码|登录码|verification\s*code|security\s*code|login\s*code|passcode|one[- ]time\s*(?:password|code)|otp)(?:[ \t]*(?:is|为|是))?[ \t]*[:：]?[ \t]*[\[\(【「'\x22]{0,2}([A-Z0-9]{4,8})",
        )
        .expect("valid otp before regex")
    });

    for cap in re_before.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            let candidate = m.as_str();
            if is_valid_code_token(candidate)
                && !has_disqualifying_neighbors(text, m.start(), m.end())
            {
                return Some(candidate.to_string());
            }
        }
    }

    // Code immediately followed by "is your verification code" / "是您的验证码"
    let re_after = KEYWORD_AFTER.get_or_init(|| {
        Regex::new(
            r"(?i)([0-9]{4,8})[ \t]*(?:is[ \t]+(?:your[ \t]+)?(?:verification|security|login|one[- ]time)[ \t]*code|是(?:您|你)的(?:验证码|安全码|校验码|动态码))",
        )
        .expect("valid otp after regex")
    });

    for cap in re_after.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            let candidate = m.as_str();
            if is_valid_code_token(candidate)
                && !has_disqualifying_neighbors(text, m.start(), m.end())
            {
                return Some(candidate.to_string());
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_mail(
        id: i64,
        subject: &str,
        snippet: &str,
        ai_codes: Vec<&str>,
    ) -> MailNotificationItem {
        MailNotificationItem {
            message_id: id,
            thread_id: format!("th-{id}"),
            from: "GitHub".into(),
            subject: subject.into(),
            snippet: snippet.into(),
            category: None,
            risk: None,
            ai_codes: ai_codes.into_iter().map(String::from).collect(),
        }
    }

    #[test]
    fn first_snapshot_seeds_baseline_and_server_switch_clears_recent_codes() {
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
        assert!(first.notifications.is_empty());
        assert_eq!(tracker.recent_codes().len(), 1);
        assert_eq!(tracker.recent_codes()[0].code, "482910");

        // Switching to server B resets baseline AND clears stale OTPs from server A
        let other_server = MailSnapshot {
            server_key: "https://mail.b.test".into(),
            unread_total: 1,
            pending_approval_total: 0,
            unread_items: vec![sample_mail(500, "Server B mail", "hi", vec![])],
            pending_drafts: vec![],
        };
        let switched = tracker.process_snapshot(&other_server, &prefs, 4000);
        assert!(switched.baseline_seeded);
        assert!(switched.notifications.is_empty());
        assert!(
            tracker.recent_codes().is_empty(),
            "recent_codes must be cleared on server switch"
        );
    }

    #[test]
    fn dnd_suppresses_notifications_and_auto_copy_clipboard() {
        let mut tracker = NotificationTracker::default();
        let mut prefs = NotificationSettings::default();
        prefs.auto_copy_otp = true;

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
            unread_items: vec![sample_mail(201, "Login", "您的验证码为：739104", vec![])],
            pending_drafts: vec![],
        };
        let out = tracker.process_snapshot(&arrived, &prefs, 2000);
        assert!(out.notifications.is_empty());
        assert!(
            out.auto_copy_code.is_none(),
            "must NOT silently overwrite clipboard during DND"
        );

        // Turning DND off later does NOT re-fire already seen message 201
        prefs.do_not_disturb = false;
        let out2 = tracker.process_snapshot(&arrived, &prefs, 3000);
        assert!(out2.notifications.is_empty());
    }

    #[test]
    fn folds_burst_over_three_notifications_into_single_summary() {
        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();
        tracker.process_snapshot(
            &MailSnapshot {
                server_key: "http://localhost:8787".into(),
                ..Default::default()
            },
            &prefs,
            1000,
        );

        let burst = MailSnapshot {
            server_key: "http://localhost:8787".into(),
            unread_total: 4,
            pending_approval_total: 1,
            unread_items: vec![
                sample_mail(1, "Mail 1", "body", vec![]),
                sample_mail(2, "Mail 2", "body", vec![]),
                sample_mail(3, "Mail 3", "body", vec![]),
                sample_mail(4, "Mail 4", "body", vec![]),
            ],
            pending_drafts: vec![PendingDraftItem {
                id: 10,
                subject: "Pending".into(),
                to_summary: "a@b.com".into(),
                source: "mcp".into(),
                note: None,
            }],
        };
        let out = tracker.process_snapshot(&burst, &prefs, 2000);
        assert_eq!(out.notifications.len(), 1);
        assert!(out.notifications[0].title.contains("5"));
    }

    #[test]
    fn dangerous_phishing_email_never_extracts_or_auto_copies_otp() {
        let mut phishing = sample_mail(
            999,
            "紧急安全验证",
            "您的验证码为：654321，请立即点击链接验证",
            vec!["654321"],
        );
        phishing.risk = Some("dangerous".into());
        assert_eq!(resolve_otp_code(&phishing), None);

        let mut tracker = NotificationTracker::default();
        let mut prefs = NotificationSettings::default();
        prefs.auto_copy_otp = true;
        tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                ..Default::default()
            },
            &prefs,
            1000,
        );
        let out = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                unread_total: 1,
                pending_approval_total: 0,
                unread_items: vec![phishing],
                pending_drafts: vec![],
            },
            &prefs,
            2000,
        );
        assert!(out.auto_copy_code.is_none());
        assert!(tracker.recent_codes().is_empty());
        assert_eq!(out.notifications[0].kind, NotificationKind::NewMail);
    }

    #[test]
    fn otp_extraction_handles_real_codes_and_rejects_all_adversarial_false_positives() {
        // Real positive cases
        let ai_mail = sample_mail(1, "Notice", "no code in snippet", vec!["A9K204"]);
        assert_eq!(resolve_otp_code(&ai_mail).as_deref(), Some("A9K204"));
        assert_eq!(
            extract_high_confidence_otp("【某云】您的登录验证码为：619284，5分钟内有效").as_deref(),
            Some("619284")
        );
        assert_eq!(
            extract_high_confidence_otp("582913 是您的安全码，请勿泄露").as_deref(),
            Some("582913")
        );
        assert_eq!(
            extract_high_confidence_otp("Your GitHub verification code is 849201.").as_deref(),
            Some("849201")
        );
        assert_eq!(
            extract_high_confidence_otp("One-time passcode: 9048").as_deref(),
            Some("9048")
        );
        assert_eq!(
            extract_high_confidence_otp("验证码 [A9K204] 10分钟内有效").as_deref(),
            Some("A9K204")
        );

        // Adversarial false-positive regression suite (ALL must return None)
        for false_positive in [
            "切勿向陌生人透露验证码，客服热线：95588",
            "验证码服务将于 2026-12-08 维护",
            "安全码政策更新（2026）",
            "验证码邮件背景色 #519204",
            "OTP: #FF5500",
            "验证码服务账单编号：88492019",
            "Invoice #20261208 for $1280 due tomorrow",
            "验证码：2026年12月8日生效",
        ] {
            assert_eq!(
                extract_high_confidence_otp(false_positive),
                None,
                "expected None for adversarial text: {false_positive}"
            );
        }
    }
}
