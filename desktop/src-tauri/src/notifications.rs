//! Incremental deduplicated notification engine, baseline cursor state machine,
//! quiet hours & AI/account filtering, phishing-aware OTP extraction, burst folding,
//! recent notification/OTP caches, and WinRT Toast payload + activation codecs.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::OnceLock;

use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::config::{MailFilterMode, NotificationSettings};
use crate::win::{ToastActionButton, ToastPayload};

const MAX_SEEN_IDS: usize = 2000;
const MAX_RECENT_CODES: usize = 12;
const MAX_RECENT_NOTIFICATIONS: usize = 30;
const MAX_NOTIFICATIONS_PER_SYNC: usize = 3;

/// Summary of an unread mail item reported from the authenticated DaMail WebView.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailNotificationItem {
    pub message_id: i64,
    pub thread_id: String,
    #[serde(default)]
    pub copy_thread_ids: Vec<String>,
    #[serde(default)]
    pub account_ids: Vec<i64>,
    #[serde(default)]
    pub account_name: Option<String>,
    #[serde(default)]
    pub account_email: Option<String>,
    pub from: String,
    pub subject: String,
    #[serde(default)]
    pub snippet: String,
    #[serde(default)]
    pub category: Option<String>,
    /// Upstream `insight.priority`: `"high"` | `"normal"` | `"low"`.
    #[serde(default)]
    pub priority: Option<String>,
    /// Upstream `insight.needsReply`.
    #[serde(default)]
    pub needs_reply: bool,
    /// Upstream phishing risk verdict (`"suspicious"` | `"dangerous"` | `None`).
    #[serde(default)]
    pub risk: Option<String>,
    #[serde(default)]
    pub ai_codes: Vec<String>,
    /// Epoch milliseconds of the thread's latest message timestamp (`lastDate`), used alongside
    /// `message_id` high-water mark to prevent historical unread messages from sliding into `limit=20`.
    #[serde(default)]
    pub received_at_ms: Option<i64>,
}

/// Summary of an AI Agent pending approval draft reported from `/api/v1/drafts?status=pending`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDraftItem {
    pub id: i64,
    #[serde(default)]
    pub account_id: Option<i64>,
    #[serde(default)]
    pub account_email: Option<String>,
    pub subject: String,
    #[serde(default)]
    pub to_summary: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub note: Option<String>,
}

/// Summary of a failed outgoing draft reported from `/api/v1/drafts?status=failed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedDraftItem {
    pub id: i64,
    #[serde(default)]
    pub account_id: Option<i64>,
    #[serde(default)]
    pub account_email: Option<String>,
    pub subject: String,
    #[serde(default)]
    pub to_summary: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Summary of a due follow-up item reported from `/api/v1/threads?view=waiting`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowupDueItem {
    pub followup_id: i64,
    pub thread_id: String,
    #[serde(default)]
    pub account_ids: Vec<i64>,
    #[serde(default)]
    pub account_name: Option<String>,
    #[serde(default)]
    pub account_email: Option<String>,
    pub subject: String,
    #[serde(default)]
    pub to_summary: String,
    #[serde(default)]
    pub due_at: Option<String>,
}

/// Summary of a mailbox account status reported from `/api/v1/accounts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatusItem {
    pub id: i64,
    pub name: String,
    pub email: String,
    pub status: String,
    #[serde(default)]
    pub last_error: Option<String>,
}

/// Snapshot synced from the same-origin DaMail WebView bridge.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSnapshot {
    /// Active server origin / profile key so switching servers resets the baseline cursor!
    pub server_key: String,
    /// Active UI locale (`"zh-CN"` | `"en"`) so native OS notifications match user language.
    #[serde(default)]
    pub locale: Option<String>,
    pub unread_total: u32,
    pub pending_approval_total: u32,
    #[serde(default)]
    pub unread_items: Vec<MailNotificationItem>,
    #[serde(default)]
    pub pending_drafts: Vec<PendingDraftItem>,
    #[serde(default)]
    pub failed_drafts: Vec<FailedDraftItem>,
    #[serde(default)]
    pub due_followups: Vec<FollowupDueItem>,
    #[serde(default)]
    pub account_statuses: Vec<AccountStatusItem>,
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
    DraftFailed,
    FollowupDue,
    AccountError,
    Summary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingNotification {
    pub kind: NotificationKind,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub attribution: Option<String>,
    pub otp_code: Option<String>,
    pub thread_id: Option<String>,
    #[serde(default)]
    pub copy_thread_ids: Vec<String>,
    pub draft_id: Option<i64>,
    #[serde(default)]
    pub route: Option<String>,
    #[serde(default)]
    pub is_test: bool,
    #[serde(default)]
    pub locale: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentNotificationEntry {
    pub id: String,
    pub kind: NotificationKind,
    pub title: String,
    pub body: String,
    pub attribution: Option<String>,
    pub otp_code: Option<String>,
    pub thread_id: Option<String>,
    pub route: Option<String>,
    pub received_at_ms: u64,
    pub silenced: bool,
}

#[derive(Debug, Clone, Default)]
pub struct SnapshotDiffOutcome {
    pub notifications: Vec<OutgoingNotification>,
    pub auto_copy_code: Option<String>,
    pub baseline_seeded: bool,
}

/// Parsed WinRT Toast click / button activation instruction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToastActivation {
    CopyOtp(String),
    MarkRead(Vec<String>),
    TestMarkRead,
    OpenThread(String),
    OpenPendingApprovals,
    OpenUnread,
    OpenPath(String),
}

/// Parse `HH:mm` into minutes since midnight (`0..1440`).
pub fn parse_hhmm(raw: &str) -> Option<u16> {
    let trimmed = raw.trim();
    let (h_str, m_str) = trimmed.split_once(':')?;
    let h: u16 = h_str.parse().ok()?;
    let m: u16 = m_str.parse().ok()?;
    if h < 24 && m < 60 {
        Some(h * 60 + m)
    } else {
        None
    }
}

/// Evaluate whether `local_minute` (`0..1440`) falls inside `[start, end)`.
/// Supports both cross-midnight windows (e.g. `23:00` -> `08:00`) and same-day windows (`12:30` -> `14:00`).
pub fn is_in_quiet_hours(start: &str, end: &str, local_minute: u16) -> bool {
    let (Some(s), Some(e)) = (parse_hhmm(start), parse_hhmm(end)) else {
        return false;
    };
    if s == e {
        return false;
    }
    let now = local_minute % 1440;
    if s < e {
        now >= s && now < e
    } else {
        now >= s || now < e
    }
}

/// Whether notifications are currently silenced by manual DND or active quiet hours.
pub fn is_silenced_now(prefs: &NotificationSettings, local_minute: u16) -> bool {
    prefs.do_not_disturb
        || (prefs.quiet_hours_enabled
            && is_in_quiet_hours(&prefs.quiet_hours_start, &prefs.quiet_hours_end, local_minute))
}

fn format_mailbox_label(name: Option<&str>, email: Option<&str>) -> Option<String> {
    let n = name.map(str::trim).filter(|s| !s.is_empty());
    let e = email.map(str::trim).filter(|s| !s.is_empty());
    match (n, e) {
        (Some(n), Some(e)) if !n.eq_ignore_ascii_case(e) => Some(format!("{n} · {e}")),
        (Some(n), _) => Some(n.to_string()),
        (None, Some(e)) => Some(e.to_string()),
        (None, None) => None,
    }
}

fn is_mail_muted(account_ids: &[i64], muted: &HashSet<i64>) -> bool {
    !account_ids.is_empty() && account_ids.iter().all(|id| muted.contains(id))
}

fn is_important_mail(item: &MailNotificationItem) -> bool {
    if item.risk.as_deref() == Some("dangerous") {
        return false;
    }
    item.priority.as_deref() == Some("high") || item.needs_reply
}

fn is_zh_locale(locale: Option<&str>) -> bool {
    match locale.map(str::trim).filter(|s| !s.is_empty()) {
        None => true,
        Some(l) => l.to_ascii_lowercase().starts_with("zh"),
    }
}

#[derive(Debug, Default)]
pub struct NotificationTracker {
    active_server_key: Option<String>,
    initialized: bool,
    /// Monotonic high-water mark over `MailNotificationItem.message_id` (`M-5`).
    /// Messages at or below this watermark sliding into the `limit=20` unread window are never alerted as new.
    high_water_message_id: Option<i64>,
    /// Monotonic floor timestamp (`received_at_ms`) recorded when the unread window is saturated (`>= 20` or `unread_total > len`).
    /// Prevents older historical unread messages from a newly added/backfilled mailbox from false-alerting when top items are read.
    window_floor_received_at_ms: Option<i64>,
    seen_message_ids: HashSet<i64>,
    seen_message_order: VecDeque<i64>,
    seen_pending_draft_ids: HashSet<i64>,
    seen_pending_order: VecDeque<i64>,
    seen_failed_draft_keys: HashSet<String>,
    seen_failed_order: VecDeque<String>,
    seen_followup_due_keys: HashSet<String>,
    seen_followup_order: VecDeque<String>,
    /// Map of `account_id -> last_error` currently in error state; cleared when account recovers.
    seen_account_errors: HashMap<i64, String>,
    recent_codes: VecDeque<RecentOtpEntry>,
    recent_notifications: VecDeque<RecentNotificationEntry>,
    notif_seq: u64,
}

impl NotificationTracker {
    /// Reset all cursor state, cached verification codes, and recent notification records
    /// (called on server switch, disconnect, logout, or 401 session expiry).
    pub fn reset(&mut self) {
        self.active_server_key = None;
        self.initialized = false;
        self.high_water_message_id = None;
        self.window_floor_received_at_ms = None;
        self.seen_message_ids.clear();
        self.seen_message_order.clear();
        self.seen_pending_draft_ids.clear();
        self.seen_pending_order.clear();
        self.seen_failed_draft_keys.clear();
        self.seen_failed_order.clear();
        self.seen_followup_due_keys.clear();
        self.seen_followup_order.clear();
        self.seen_account_errors.clear();
        self.recent_codes.clear();
        self.recent_notifications.clear();
    }

    pub fn recent_codes(&self) -> Vec<RecentOtpEntry> {
        self.recent_codes.iter().cloned().collect()
    }

    pub fn recent_notifications(&self) -> Vec<RecentNotificationEntry> {
        self.recent_notifications.iter().cloned().collect()
    }

    pub fn record_notification(
        &mut self,
        notif: &OutgoingNotification,
        now_ms: u64,
        silenced: bool,
    ) {
        self.notif_seq = self.notif_seq.wrapping_add(1);
        let entry = RecentNotificationEntry {
            id: format!("ntf-{now_ms}-{}", self.notif_seq),
            kind: notif.kind.clone(),
            title: notif.title.clone(),
            body: notif.body.clone(),
            attribution: notif.attribution.clone(),
            otp_code: notif.otp_code.clone(),
            thread_id: notif.thread_id.clone(),
            route: notif.route.clone(),
            received_at_ms: now_ms,
            silenced,
        };
        self.recent_notifications.push_front(entry);
        while self.recent_notifications.len() > MAX_RECENT_NOTIFICATIONS {
            self.recent_notifications.pop_back();
        }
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

    fn remember_failed_draft(&mut self, key: String) -> bool {
        if !self.seen_failed_draft_keys.insert(key.clone()) {
            return false;
        }
        self.seen_failed_order.push_back(key);
        while self.seen_failed_order.len() > MAX_SEEN_IDS {
            if let Some(old) = self.seen_failed_order.pop_front() {
                self.seen_failed_draft_keys.remove(&old);
            }
        }
        true
    }

    fn remember_followup_due(&mut self, key: String) -> bool {
        if !self.seen_followup_due_keys.insert(key.clone()) {
            return false;
        }
        self.seen_followup_order.push_back(key);
        while self.seen_followup_order.len() > MAX_SEEN_IDS {
            if let Some(old) = self.seen_followup_order.pop_front() {
                self.seen_followup_due_keys.remove(&old);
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
        local_minute_of_day: u16,
    ) -> SnapshotDiffOutcome {
        let muted: HashSet<i64> = prefs.muted_account_ids.iter().copied().collect();
        let zh = is_zh_locale(snapshot.locale.as_deref());
        let notif_locale = Some(if zh { "zh-CN".to_string() } else { "en".to_string() });
        let window_saturated = snapshot.unread_items.len() >= 20
            || (snapshot.unread_total as usize) > snapshot.unread_items.len();

        let server_changed =
            self.active_server_key.as_deref() != Some(snapshot.server_key.as_str());
        if server_changed || !self.initialized {
            self.reset();
            self.active_server_key = Some(snapshot.server_key.clone());
            self.initialized = true;
            for item in &snapshot.unread_items {
                self.remember_message(item.message_id);
                self.high_water_message_id = Some(
                    self.high_water_message_id
                        .map_or(item.message_id, |hw| hw.max(item.message_id)),
                );
                if !is_mail_muted(&item.account_ids, &muted) {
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
            }
            if window_saturated {
                self.window_floor_received_at_ms = snapshot
                    .unread_items
                    .iter()
                    .filter_map(|i| i.received_at_ms)
                    .min();
            }
            for draft in &snapshot.pending_drafts {
                self.remember_pending_draft(draft.id);
            }
            for draft in &snapshot.failed_drafts {
                self.remember_failed_draft(failed_draft_key(draft));
            }
            for fu in &snapshot.due_followups {
                self.remember_followup_due(followup_due_key(fu));
            }
            for acc in &snapshot.account_statuses {
                if acc.status == "error" {
                    self.seen_account_errors
                        .insert(acc.id, normalize_error_key(acc.last_error.as_deref()));
                }
            }
            return SnapshotDiffOutcome {
                notifications: Vec::new(),
                auto_copy_code: None,
                baseline_seeded: true,
            };
        }

        let mut outcome = SnapshotDiffOutcome::default();
        let silenced = is_silenced_now(prefs, local_minute_of_day);
        let can_popup = prefs.enabled && !silenced;
        let can_record = prefs.enabled;
        let mut raw_notifications: Vec<OutgoingNotification> = Vec::new();
        let mut new_pending_count = 0usize;
        let mut new_mail_count = 0usize;
        let mut new_other_count = 0usize;
        let no_subject = if zh { "(无主题)" } else { "(No subject)" };

        // 1. AI Agent pending approvals
        for draft in &snapshot.pending_drafts {
            if !self.remember_pending_draft(draft.id) {
                continue;
            }
            if can_record && prefs.pending_approval {
                new_pending_count += 1;
                let source_label = match draft.source.as_str() {
                    "mcp" => "AI Agent (MCP)",
                    "api" => "API",
                    "assistant" => if zh { "AI 助手" } else { "AI Assistant" },
                    "rule" => if zh { "自动化规则" } else { "Rule" },
                    _ => if zh { "外部来源" } else { "External" },
                };
                let subject = non_empty_or(&draft.subject, no_subject);
                let recipient_hint = if draft.to_summary.trim().is_empty() {
                    String::new()
                } else if zh {
                    format!("收件人：{} · ", draft.to_summary.trim())
                } else {
                    format!("To: {} · ", draft.to_summary.trim())
                };
                let attribution = match draft.account_email.as_deref().map(str::trim) {
                    Some(email) if !email.is_empty() => Some(if zh {
                        format!("待审批发信 · {email}")
                    } else {
                        format!("Pending Approval · {email}")
                    }),
                    _ => Some(if zh {
                        "AI Agent 安全门禁".to_string()
                    } else {
                        "AI Agent Approval Gate".to_string()
                    }),
                };
                raw_notifications.push(OutgoingNotification {
                    kind: NotificationKind::PendingApproval,
                    title: if zh {
                        format!("待审批发信 · {source_label}")
                    } else {
                        format!("Pending Approval · {source_label}")
                    },
                    body: format!("{recipient_hint}{subject}"),
                    attribution,
                    otp_code: None,
                    thread_id: None,
                    copy_thread_ids: Vec::new(),
                    draft_id: Some(draft.id),
                    route: Some("/outbox?tab=pending".to_string()),
                    is_test: false,
                    locale: notif_locale.clone(),
                });
            }
        }

        // 2. New unread emails & phishing-guarded OTP codes
        // Capture high-water mark BEFORE iterating so multiple new messages in descending order
        // within the same snapshot are all evaluated against the prior watermark (`M-5`).
        let prev_high_water = self.high_water_message_id;
        let prev_floor_ts = self.window_floor_received_at_ms;
        let mut next_high_water = prev_high_water;

        for item in &snapshot.unread_items {
            next_high_water = Some(next_high_water.map_or(item.message_id, |hw| hw.max(item.message_id)));
            if !self.remember_message(item.message_id) {
                continue;
            }
            // Reject older unread emails sliding into the `limit=20` window after newer items were read/archived
            if prev_high_water.is_some_and(|hw| item.message_id <= hw) {
                continue;
            }
            // Reject historical unread emails from a backfilled mailbox whose date predates the saturated window floor
            if prev_floor_ts.is_some_and(|floor| item.received_at_ms.is_some_and(|ts| ts < floor)) {
                continue;
            }
            if is_mail_muted(&item.account_ids, &muted) {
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
                // Never silently overwrite clipboard while notifications are disabled, muted, or silenced
                if can_popup && prefs.auto_copy_otp && outcome.auto_copy_code.is_none() {
                    outcome.auto_copy_code = Some(code.clone());
                }
            }

            if !can_record {
                continue;
            }

            let subject = non_empty_or(&item.subject, no_subject);
            let mailbox = format_mailbox_label(
                item.account_name.as_deref(),
                item.account_email.as_deref(),
            );
            let route = Some(format!(
                "/mail?view=all&thread={}",
                utf8_percent_encode(&item.thread_id, NON_ALPHANUMERIC)
            ));

            if let (Some(code), true) = (otp, prefs.otp_alert) {
                new_mail_count += 1;
                let copy_hint = if can_popup && prefs.auto_copy_otp {
                    if zh {
                        "已自动复制到剪贴板"
                    } else {
                        "Copied to clipboard automatically"
                    }
                } else if zh {
                    "点击下方按钮可在后台复制或标为已读"
                } else {
                    "Use the actions below to copy or mark as read"
                };
                let attribution = Some(match mailbox {
                    Some(m) => {
                        if zh {
                            format!("验证码 · {m}")
                        } else {
                            format!("Verification Code · {m}")
                        }
                    }
                    None => {
                        if zh {
                            "验证码提醒".to_string()
                        } else {
                            "Verification Code".to_string()
                        }
                    }
                });
                raw_notifications.push(OutgoingNotification {
                    kind: NotificationKind::VerificationCode,
                    title: if zh {
                        format!("验证码：{code} · {}", item.from)
                    } else {
                        format!("Code: {code} · {}", item.from)
                    },
                    body: format!("{subject}\n{copy_hint}"),
                    attribution,
                    otp_code: Some(code),
                    thread_id: Some(item.thread_id.clone()),
                    copy_thread_ids: item.copy_thread_ids.clone(),
                    draft_id: None,
                    route,
                    is_test: false,
                    locale: notif_locale.clone(),
                });
            } else {
                let important = is_important_mail(item);
                let should_notify_mail = match prefs.mail_filter_mode {
                    MailFilterMode::All => true,
                    MailFilterMode::ImportantOnly => important,
                    MailFilterMode::Off => false,
                };
                if should_notify_mail {
                    new_mail_count += 1;
                    let body = if item.snippet.trim().is_empty() {
                        subject.clone()
                    } else {
                        format!("{subject}\n{}", truncate_chars(item.snippet.trim(), 100))
                    };
                    let is_high = item.risk.as_deref() != Some("dangerous")
                        && item.priority.as_deref() == Some("high");
                    let ai_prefix = if is_high {
                        Some(if zh { "AI 高优先级" } else { "High Priority" })
                    } else if item.risk.as_deref() != Some("dangerous") && item.needs_reply {
                        Some(if zh { "建议回复" } else { "Needs Reply" })
                    } else {
                        None
                    };
                    let attribution = match (ai_prefix, mailbox) {
                        (Some(tag), Some(m)) => Some(format!("{tag} · {m}")),
                        (Some(tag), None) => Some(tag.to_string()),
                        (None, Some(m)) => Some(m),
                        (None, None) => None,
                    };
                    let title_prefix = if is_high {
                        if zh { "重要邮件" } else { "Important Mail" }
                    } else if zh {
                        "新邮件"
                    } else {
                        "New Mail"
                    };
                    raw_notifications.push(OutgoingNotification {
                        kind: NotificationKind::NewMail,
                        title: format!("{title_prefix} · {}", item.from),
                        body,
                        attribution,
                        otp_code: None,
                        thread_id: Some(item.thread_id.clone()),
                        copy_thread_ids: item.copy_thread_ids.clone(),
                        draft_id: None,
                        route,
                        is_test: false,
                        locale: notif_locale.clone(),
                    });
                }
            }
        }
        self.high_water_message_id = next_high_water;
        if window_saturated {
            if let Some(min_ts) = snapshot
                .unread_items
                .iter()
                .filter_map(|i| i.received_at_ms)
                .min()
            {
                self.window_floor_received_at_ms = Some(
                    self.window_floor_received_at_ms
                        .map_or(min_ts, |prev| prev.max(min_ts)),
                );
            }
        }

        // 3. Failed outgoing drafts (`/api/v1/drafts?status=failed`)
        for draft in &snapshot.failed_drafts {
            if !self.remember_failed_draft(failed_draft_key(draft)) {
                continue;
            }
            if can_record && prefs.draft_failed {
                new_other_count += 1;
                let subject = non_empty_or(&draft.subject, no_subject);
                let reason = draft
                    .error
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| truncate_chars(s, 96))
                    .unwrap_or_else(|| {
                        if zh {
                            "请前往发件箱查看原因并重试".to_string()
                        } else {
                            "Open Outbox to review and retry".to_string()
                        }
                    });
                let body = if draft.to_summary.trim().is_empty() {
                    format!("{subject}\n{reason}")
                } else if zh {
                    format!("收件人：{} · {subject}\n{reason}", draft.to_summary.trim())
                } else {
                    format!("To: {} · {subject}\n{reason}", draft.to_summary.trim())
                };
                let attribution = Some(match draft.account_email.as_deref().map(str::trim) {
                    Some(email) if !email.is_empty() => {
                        if zh {
                            format!("发信失败 · {email}")
                        } else {
                            format!("Send Failed · {email}")
                        }
                    }
                    _ => {
                        if zh {
                            "发信失败".to_string()
                        } else {
                            "Send Failed".to_string()
                        }
                    }
                });
                raw_notifications.push(OutgoingNotification {
                    kind: NotificationKind::DraftFailed,
                    title: if zh {
                        "邮件发送失败".to_string()
                    } else {
                        "Failed to Send Mail".to_string()
                    },
                    body,
                    attribution,
                    otp_code: None,
                    thread_id: None,
                    copy_thread_ids: Vec::new(),
                    draft_id: Some(draft.id),
                    route: Some("/outbox?tab=failed".to_string()),
                    is_test: false,
                    locale: notif_locale.clone(),
                });
            }
        }

        // 4. Due follow-up reminders (`/api/v1/threads?view=waiting`)
        for fu in &snapshot.due_followups {
            if !self.remember_followup_due(followup_due_key(fu)) {
                continue;
            }
            if can_record && prefs.followup_due {
                new_other_count += 1;
                let subject = non_empty_or(&fu.subject, no_subject);
                let target = if fu.to_summary.trim().is_empty() {
                    if zh {
                        "对方尚未回复".to_string()
                    } else {
                        "No reply received yet".to_string()
                    }
                } else if zh {
                    format!("{} 尚未回复", fu.to_summary.trim())
                } else {
                    format!("{} has not replied yet", fu.to_summary.trim())
                };
                let mailbox = format_mailbox_label(
                    fu.account_name.as_deref(),
                    fu.account_email.as_deref(),
                );
                let attribution = Some(match mailbox {
                    Some(m) => {
                        if zh {
                            format!("跟进到期 · {m}")
                        } else {
                            format!("Follow-up Due · {m}")
                        }
                    }
                    None => {
                        if zh {
                            "跟进提醒到期".to_string()
                        } else {
                            "Follow-up Due".to_string()
                        }
                    }
                });
                let route = if fu.thread_id.trim().is_empty() {
                    "/mail?view=waiting".to_string()
                } else {
                    format!(
                        "/mail?view=waiting&thread={}",
                        utf8_percent_encode(&fu.thread_id, NON_ALPHANUMERIC)
                    )
                };
                raw_notifications.push(OutgoingNotification {
                    kind: NotificationKind::FollowupDue,
                    title: if zh {
                        format!("跟进提醒到期 · {subject}")
                    } else {
                        format!("Follow-up Due · {subject}")
                    },
                    body: target,
                    attribution,
                    otp_code: None,
                    thread_id: Some(fu.thread_id.clone()),
                    copy_thread_ids: Vec::new(),
                    draft_id: None,
                    route: Some(route),
                    is_test: false,
                    locale: notif_locale.clone(),
                });
            }
        }

        // 5. Mailbox account connection/sync errors (deduplicated until account recovers!)
        let present_ids: HashSet<i64> = snapshot.account_statuses.iter().map(|a| a.id).collect();
        self.seen_account_errors
            .retain(|id, _| present_ids.contains(id));

        for acc in &snapshot.account_statuses {
            if acc.status == "error" {
                let err_key = normalize_error_key(acc.last_error.as_deref());
                let already_reported = self
                    .seen_account_errors
                    .get(&acc.id)
                    .map(|prev| prev == &err_key)
                    .unwrap_or(false);
                if !already_reported {
                    self.seen_account_errors.insert(acc.id, err_key);
                    if can_record && prefs.account_error {
                        new_other_count += 1;
                        let detail = acc
                            .last_error
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(|s| truncate_chars(s, 110))
                            .unwrap_or_else(|| {
                                if zh {
                                    "邮箱同步连接出现异常，请检查账户配置。".to_string()
                                } else {
                                    "Mailbox sync encountered an error. Check account settings.".to_string()
                                }
                            });
                        let label = format_mailbox_label(Some(&acc.name), Some(&acc.email))
                            .unwrap_or_else(|| acc.email.clone());
                        raw_notifications.push(OutgoingNotification {
                            kind: NotificationKind::AccountError,
                            title: if zh {
                                format!("邮箱连接异常 · {}", non_empty_or(&acc.name, &acc.email))
                            } else {
                                format!("Mailbox Error · {}", non_empty_or(&acc.name, &acc.email))
                            },
                            body: detail,
                            attribution: Some(if zh {
                                format!("账户状态 · {label}")
                            } else {
                                format!("Account Status · {label}")
                            }),
                            otp_code: None,
                            thread_id: None,
                            copy_thread_ids: Vec::new(),
                            draft_id: None,
                            route: Some("/settings/accounts".to_string()),
                            is_test: false,
                            locale: notif_locale.clone(),
                        });
                    }
                }
            } else if matches!(acc.status.as_str(), "idle" | "disabled") {
                // Only clear error cursor once the mailbox genuinely recovers to idle or is disabled
                // (matches upstream server/src/sync/status.ts: connecting/syncing retry states must NOT clear).
                self.seen_account_errors.remove(&acc.id);
            }
        }

        // Record every matched notification into local recent history (even during DND / quiet hours)
        for notif in &raw_notifications {
            self.record_notification(notif, now_ms, !can_popup);
        }

        if !can_popup {
            return outcome;
        }

        // 6. Burst folding: if a single sync produces > 3 notifications, fold into 1 concise summary
        if raw_notifications.len() > MAX_NOTIFICATIONS_PER_SYNC {
            let mut parts: Vec<String> = Vec::new();
            if new_pending_count > 0 {
                parts.push(if zh {
                    format!("{new_pending_count} 封待审批发信")
                } else {
                    format!("{new_pending_count} pending approval(s)")
                });
            }
            if new_mail_count > 0 {
                parts.push(if zh {
                    format!("{new_mail_count} 封新邮件")
                } else {
                    format!("{new_mail_count} new message(s)")
                });
            }
            if new_other_count > 0 {
                parts.push(if zh {
                    format!("{new_other_count} 条系统与协同提醒")
                } else {
                    format!("{new_other_count} other alert(s)")
                });
            }
            let summary_title = if zh {
                format!("DaMail 收到 {} 条新动态", raw_notifications.len())
            } else {
                format!("{} new updates in DaMail", raw_notifications.len())
            };
            let summary_body = if zh {
                format!("包含 {}，点击打开 DaMail 查看详情。", parts.join("、"))
            } else {
                format!("Includes {}. Click to open DaMail.", parts.join(", "))
            };
            outcome.notifications.push(OutgoingNotification {
                kind: if new_pending_count > 0 {
                    NotificationKind::PendingApproval
                } else {
                    NotificationKind::Summary
                },
                title: summary_title,
                body: summary_body,
                attribution: Some(if zh {
                    "DaMail 汇总通知".to_string()
                } else {
                    "DaMail Summary".to_string()
                }),
                otp_code: None,
                thread_id: None,
                copy_thread_ids: Vec::new(),
                draft_id: None,
                route: Some(if new_pending_count > 0 {
                    "/outbox?tab=pending".to_string()
                } else {
                    "/mail?view=unread".to_string()
                }),
                is_test: false,
                locale: notif_locale,
            });
        } else {
            outcome.notifications = raw_notifications;
        }

        outcome
    }
}

fn failed_draft_key(d: &FailedDraftItem) -> String {
    format!("{}:{}", d.id, d.updated_at.as_deref().unwrap_or(""))
}

fn followup_due_key(f: &FollowupDueItem) -> String {
    format!("{}:{}", f.followup_id, f.due_at.as_deref().unwrap_or(""))
}

fn normalize_error_key(raw: Option<&str>) -> String {
    raw.unwrap_or("").trim().to_string()
}

fn non_empty_or(s: &str, fallback: &str) -> String {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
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

fn pct_encode(s: &str) -> String {
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

fn pct_decode(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().into_owned()
}

/// Build a localized test notification (`"verification"` or `"newMail"`) for live user verification.
pub fn make_test_notification(kind: &str, locale: Option<&str>) -> OutgoingNotification {
    let zh = is_zh_locale(locale);
    let notif_locale = Some(if zh { "zh-CN".to_string() } else { "en".to_string() });
    match kind {
        "verification" | "otp" => OutgoingNotification {
            kind: NotificationKind::VerificationCode,
            title: if zh {
                "验证码：849201 · DaMail Desktop 测试".to_string()
            } else {
                "Code: 849201 · DaMail Desktop Test".to_string()
            },
            body: if zh {
                #[cfg(target_os = "macos")]
                {
                    "这是一条 macOS 系统验证码测试通知\n点击「复制验证码」或「标为已读」即可在后台快速处理"
                        .to_string()
                }
                #[cfg(not(target_os = "macos"))]
                {
                    "这是一条 Windows 11 系统验证码测试通知\n点击「复制验证码」或「标为已读」不会抢占当前焦点"
                        .to_string()
                }
            } else {
                "Interactive verification code test notification\nCopy Code or Mark as Read runs silently in the background"
                    .to_string()
            },
            attribution: Some(if zh {
                "测试通知 · 验证码助手".to_string()
            } else {
                "Test Notification · Verification Code".to_string()
            }),
            otp_code: Some("849201".to_string()),
            thread_id: Some("__test_thread__".to_string()),
            copy_thread_ids: Vec::new(),
            draft_id: None,
            route: Some("/notify/desktop".to_string()),
            is_test: true,
            locale: notif_locale,
        },
        _ => OutgoingNotification {
            kind: NotificationKind::NewMail,
            title: if zh {
                "新邮件 · DaMail Desktop 测试".to_string()
            } else {
                "New Mail · DaMail Desktop Test".to_string()
            },
            body: if zh {
                #[cfg(target_os = "macos")]
                {
                    "这是一条 macOS 系统通知测试\n点击卡片可唤醒主窗口，点击「标为已读」将在后台静默完成"
                        .to_string()
                }
                #[cfg(not(target_os = "macos"))]
                {
                    "Windows 11 系统通知测试\n点击卡片可唤醒主窗口，点击「标为已读」将在后台静默完成"
                        .to_string()
                }
            } else {
                "Desktop notification test\nClick to open DaMail, or Mark as Read silently in the background"
                    .to_string()
            },
            attribution: Some(if zh {
                "测试通知 · 收件箱".to_string()
            } else {
                "Test Notification · Inbox".to_string()
            }),
            otp_code: None,
            thread_id: Some("__test_thread__".to_string()),
            copy_thread_ids: Vec::new(),
            draft_id: None,
            route: Some("/mail?view=unread".to_string()),
            is_test: true,
            locale: notif_locale,
        },
    }
}

/// Build the WinRT Adaptive Toast payload (lines, attribution, buttons, audio, launch args)
/// for an `OutgoingNotification`.
pub fn build_toast_payload_for_notification(
    notif: &OutgoingNotification,
    sound_enabled: bool,
) -> ToastPayload {
    let zh = is_zh_locale(notif.locale.as_deref());
    let body_lines: Vec<String> = notif
        .body
        .split('\n')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(2)
        .collect();

    let mark_read_args = || -> Option<String> {
        if notif.is_test {
            return Some("test-mark-read".to_string());
        }
        let tid = notif.thread_id.as_deref()?.trim();
        if tid.is_empty() {
            return None;
        }
        let mut all_ids = vec![pct_encode(tid)];
        for extra in &notif.copy_thread_ids {
            let trimmed = extra.trim();
            if !trimmed.is_empty() && trimmed != tid {
                all_ids.push(pct_encode(trimmed));
            }
        }
        Some(format!("mark-read:{}", all_ids.join(",")))
    };

    let (launch_args, buttons) = match notif.kind {
        NotificationKind::VerificationCode => {
            let launch = if notif.is_test {
                format!(
                    "open-path:{}",
                    pct_encode(notif.route.as_deref().unwrap_or("/notify/desktop"))
                )
            } else if let Some(tid) = notif.thread_id.as_deref().filter(|s| !s.is_empty()) {
                format!("open-thread:{}", pct_encode(tid))
            } else {
                "open-unread".to_string()
            };
            let mut btns = Vec::new();
            if let Some(code) = notif.otp_code.as_deref().filter(|s| !s.is_empty()) {
                btns.push(ToastActionButton {
                    label: if zh { "复制验证码" } else { "Copy Code" }.to_string(),
                    arguments: format!("copy-otp:{}", pct_encode(code)),
                });
            }
            if let Some(mr) = mark_read_args() {
                btns.push(ToastActionButton {
                    label: if zh { "标为已读" } else { "Mark as Read" }.to_string(),
                    arguments: mr,
                });
            }
            (launch, btns)
        }
        NotificationKind::NewMail => {
            let launch = if notif.is_test {
                format!(
                    "open-path:{}",
                    pct_encode(notif.route.as_deref().unwrap_or("/mail?view=unread"))
                )
            } else if let Some(tid) = notif.thread_id.as_deref().filter(|s| !s.is_empty()) {
                format!("open-thread:{}", pct_encode(tid))
            } else {
                "open-unread".to_string()
            };
            let mut btns = vec![ToastActionButton {
                label: if zh { "打开邮件" } else { "Open Mail" }.to_string(),
                arguments: launch.clone(),
            }];
            if let Some(mr) = mark_read_args() {
                btns.push(ToastActionButton {
                    label: if zh { "标为已读" } else { "Mark as Read" }.to_string(),
                    arguments: mr,
                });
            }
            (launch, btns)
        }
        NotificationKind::PendingApproval => (
            "open-pending".to_string(),
            vec![ToastActionButton {
                label: if zh { "前往审批" } else { "Review Draft" }.to_string(),
                arguments: "open-pending".to_string(),
            }],
        ),
        NotificationKind::DraftFailed => {
            let path = notif.route.as_deref().unwrap_or("/outbox?tab=failed");
            let arg = format!("open-path:{}", pct_encode(path));
            (
                arg.clone(),
                vec![ToastActionButton {
                    label: if zh { "查看失败发件" } else { "View Failed" }.to_string(),
                    arguments: arg,
                }],
            )
        }
        NotificationKind::FollowupDue => {
            let path = notif.route.as_deref().unwrap_or("/mail?view=waiting");
            let arg = format!("open-path:{}", pct_encode(path));
            (
                arg.clone(),
                vec![ToastActionButton {
                    label: if zh { "前往跟进" } else { "Open Follow-up" }.to_string(),
                    arguments: arg,
                }],
            )
        }
        NotificationKind::AccountError => {
            let path = notif.route.as_deref().unwrap_or("/settings/accounts");
            let arg = format!("open-path:{}", pct_encode(path));
            (
                arg.clone(),
                vec![ToastActionButton {
                    label: if zh { "检查邮箱设置" } else { "Check Mailboxes" }.to_string(),
                    arguments: arg,
                }],
            )
        }
        NotificationKind::Summary => (
            "open-unread".to_string(),
            vec![ToastActionButton {
                label: if zh { "查看未读" } else { "View Unread" }.to_string(),
                arguments: "open-unread".to_string(),
            }],
        ),
    };

    ToastPayload {
        title: notif.title.clone(),
        body_lines,
        attribution: notif.attribution.clone(),
        sound_enabled,
        launch_args,
        buttons,
    }
}

/// Parse a WinRT Toast activation argument string into a structured `ToastActivation`.
pub fn parse_toast_activation(raw: Option<&str>) -> Option<ToastActivation> {
    let arg = raw?.trim();
    if arg.is_empty() {
        return None;
    }
    if arg == "test-mark-read" {
        return Some(ToastActivation::TestMarkRead);
    }
    if arg == "open-pending" {
        return Some(ToastActivation::OpenPendingApprovals);
    }
    if arg == "open-unread" {
        return Some(ToastActivation::OpenUnread);
    }
    if let Some(rest) = arg.strip_prefix("copy-otp:") {
        let code = pct_decode(rest);
        if !code.trim().is_empty() {
            return Some(ToastActivation::CopyOtp(code));
        }
        return None;
    }
    if let Some(rest) = arg.strip_prefix("mark-read:") {
        let ids: Vec<String> = rest
            .split(',')
            .map(pct_decode)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !ids.is_empty() {
            return Some(ToastActivation::MarkRead(ids));
        }
        return None;
    }
    if let Some(rest) = arg.strip_prefix("open-thread:") {
        let tid = pct_decode(rest);
        if !tid.trim().is_empty() {
            return Some(ToastActivation::OpenThread(tid));
        }
        return None;
    }
    if let Some(rest) = arg.strip_prefix("open-path:") {
        let path = pct_decode(rest);
        if path.starts_with('/') && !path.starts_with("//") && !path.contains('\\') {
            return Some(ToastActivation::OpenPath(path));
        }
        return None;
    }
    None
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

    if matches!(prev, Some('#' | '-' | '/' | '.' | '$' | '¥' | '€')) {
        return true;
    }
    if prev.map(|c| c.is_ascii_alphanumeric()).unwrap_or(false) {
        return true;
    }
    if next.map(|c| c.is_ascii_alphanumeric()).unwrap_or(false) {
        return true;
    }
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
pub fn extract_high_confidence_otp(text: &str) -> Option<String> {
    static KEYWORD_BEFORE: OnceLock<Regex> = OnceLock::new();
    static KEYWORD_AFTER: OnceLock<Regex> = OnceLock::new();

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
            copy_thread_ids: Vec::new(),
            account_ids: vec![1],
            account_name: Some("工作邮箱".into()),
            account_email: Some("work@example.com".into()),
            from: "GitHub".into(),
            subject: subject.into(),
            snippet: snippet.into(),
            category: None,
            priority: Some("normal".into()),
            needs_reply: false,
            risk: None,
            ai_codes: ai_codes.into_iter().map(String::from).collect(),
            received_at_ms: Some(1_700_000_000_000 + id * 1000),
        }
    }

    #[test]
    fn quiet_hours_handles_cross_midnight_and_same_day_boundaries() {
        // Cross-midnight: 23:00 -> 08:00
        assert!(!is_in_quiet_hours("23:00", "08:00", 22 * 60 + 59));
        assert!(is_in_quiet_hours("23:00", "08:00", 23 * 60));
        assert!(is_in_quiet_hours("23:00", "08:00", 0));
        assert!(is_in_quiet_hours("23:00", "08:00", 7 * 60 + 59));
        assert!(!is_in_quiet_hours("23:00", "08:00", 8 * 60));

        // Same-day: 12:30 -> 14:00
        assert!(!is_in_quiet_hours("12:30", "14:00", 12 * 60 + 29));
        assert!(is_in_quiet_hours("12:30", "14:00", 12 * 60 + 30));
        assert!(is_in_quiet_hours("12:30", "14:00", 13 * 60 + 59));
        assert!(!is_in_quiet_hours("12:30", "14:00", 14 * 60));

        // Degenerate / invalid
        assert!(!is_in_quiet_hours("09:00", "09:00", 9 * 60));
        assert!(!is_in_quiet_hours("bad", "08:00", 23 * 60));
    }

    #[test]
    fn first_snapshot_seeds_baseline_and_server_switch_clears_codes_and_recent_history() {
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
                account_id: Some(1),
                account_email: Some("work@example.com".into()),
                subject: "Existing pending".into(),
                to_summary: "boss@example.com".into(),
                source: "mcp".into(),
                note: None,
            }],
            ..Default::default()
        };

        let first = tracker.process_snapshot(&initial, &prefs, 1000, 600);
        assert!(first.baseline_seeded);
        assert!(first.notifications.is_empty());
        assert_eq!(tracker.recent_codes().len(), 1);
        assert_eq!(tracker.recent_codes()[0].code, "482910");

        // Trigger one notification on server A so recent_notifications is non-empty
        let next_a = MailSnapshot {
            server_key: "https://mail.a.test".into(),
            unread_total: 3,
            pending_approval_total: 1,
            unread_items: vec![sample_mail(103, "New mail on A", "body", vec![])],
            ..Default::default()
        };
        let out_a = tracker.process_snapshot(&next_a, &prefs, 2000, 600);
        assert_eq!(out_a.notifications.len(), 1);
        assert_eq!(tracker.recent_notifications().len(), 1);

        // Switching to server B resets baseline AND clears stale OTPs + recent notification history
        let other_server = MailSnapshot {
            server_key: "https://mail.b.test".into(),
            unread_total: 1,
            pending_approval_total: 0,
            unread_items: vec![sample_mail(500, "Server B mail", "hi", vec![])],
            ..Default::default()
        };
        let switched = tracker.process_snapshot(&other_server, &prefs, 4000, 600);
        assert!(switched.baseline_seeded);
        assert!(switched.notifications.is_empty());
        assert!(tracker.recent_codes().is_empty());
        assert!(tracker.recent_notifications().is_empty());
    }

    #[test]
    fn dnd_and_quiet_hours_record_history_but_suppress_toast_and_auto_copy() {
        let mut tracker = NotificationTracker::default();
        let mut prefs = NotificationSettings::default();
        prefs.auto_copy_otp = true;
        prefs.quiet_hours_enabled = true;
        prefs.quiet_hours_start = "23:00".into();
        prefs.quiet_hours_end = "08:00".into();

        tracker.process_snapshot(
            &MailSnapshot {
                server_key: "http://localhost:8787".into(),
                ..Default::default()
            },
            &prefs,
            1000,
            600,
        );

        // 01:15 falls inside 23:00 -> 08:00 quiet hours
        let arrived = MailSnapshot {
            server_key: "http://localhost:8787".into(),
            unread_total: 1,
            pending_approval_total: 0,
            unread_items: vec![sample_mail(201, "Login", "您的验证码为：739104", vec![])],
            ..Default::default()
        };
        let out = tracker.process_snapshot(&arrived, &prefs, 2000, 75);
        assert!(out.notifications.is_empty());
        assert!(
            out.auto_copy_code.is_none(),
            "must NOT overwrite clipboard during quiet hours"
        );
        // Recorded in local recent notification history as silenced
        assert_eq!(tracker.recent_notifications().len(), 1);
        assert!(tracker.recent_notifications()[0].silenced);
        assert_eq!(tracker.recent_codes().len(), 1);

        // Turning quiet hours off later does NOT re-fire already seen message 201
        prefs.quiet_hours_enabled = false;
        let out2 = tracker.process_snapshot(&arrived, &prefs, 3000, 600);
        assert!(out2.notifications.is_empty());
    }

    #[test]
    fn important_only_and_muted_account_filtering_work_correctly() {
        let mut tracker = NotificationTracker::default();
        let mut prefs = NotificationSettings::default();
        prefs.mail_filter_mode = MailFilterMode::ImportantOnly;
        prefs.muted_account_ids = vec![2];
        prefs.auto_copy_otp = true;

        tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                ..Default::default()
            },
            &prefs,
            1000,
            600,
        );

        let mut normal_mail = sample_mail(1, "Newsletter", "weekly digest", vec![]);
        normal_mail.account_ids = vec![1];

        let mut high_mail = sample_mail(2, "Urgent outage", "prod down", vec![]);
        high_mail.account_ids = vec![1];
        high_mail.priority = Some("high".into());

        let mut otp_mail = sample_mail(3, "Login OTP", "验证码：492817", vec![]);
        otp_mail.account_ids = vec![1];

        let mut muted_high_otp = sample_mail(4, "Muted OTP", "验证码：998877", vec!["998877"]);
        muted_high_otp.account_ids = vec![2];
        muted_high_otp.priority = Some("high".into());

        let out = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                unread_total: 4,
                unread_items: vec![normal_mail, high_mail, otp_mail, muted_high_otp],
                ..Default::default()
            },
            &prefs,
            2000,
            600,
        );

        // Normal mail filtered out, muted account mail filtered out; high priority + OTP remain
        assert_eq!(out.notifications.len(), 2);
        assert_eq!(out.notifications[0].kind, NotificationKind::NewMail);
        assert!(out.notifications[0]
            .attribution
            .as_deref()
            .unwrap()
            .contains("AI 高优先级"));
        assert_eq!(out.notifications[1].kind, NotificationKind::VerificationCode);
        assert_eq!(out.auto_copy_code.as_deref(), Some("492817"));
        // Muted account's OTP must NOT be cached or copied
        assert!(!tracker.recent_codes().iter().any(|c| c.code == "998877"));
    }

    #[test]
    fn account_error_deduplicates_until_recovery_then_alerts_again() {
        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();

        // Baseline seeds pre-existing error on account 1 without popping
        tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                account_statuses: vec![AccountStatusItem {
                    id: 1,
                    name: "Gmail".into(),
                    email: "a@gmail.com".into(),
                    status: "error".into(),
                    last_error: Some("IMAP auth failed".into()),
                }],
                ..Default::default()
            },
            &prefs,
            1000,
            600,
        );

        // Account 2 enters error -> notifies once
        let snap1 = MailSnapshot {
            server_key: "https://mail.test".into(),
            account_statuses: vec![
                AccountStatusItem {
                    id: 1,
                    name: "Gmail".into(),
                    email: "a@gmail.com".into(),
                    status: "error".into(),
                    last_error: Some("IMAP auth failed".into()),
                },
                AccountStatusItem {
                    id: 2,
                    name: "Work".into(),
                    email: "b@corp.com".into(),
                    status: "error".into(),
                    last_error: Some("Connection refused".into()),
                },
            ],
            ..Default::default()
        };
        let o1 = tracker.process_snapshot(&snap1, &prefs, 2000, 600);
        assert_eq!(o1.notifications.len(), 1);
        assert_eq!(o1.notifications[0].kind, NotificationKind::AccountError);
        assert_eq!(
            o1.notifications[0].route.as_deref(),
            Some("/settings/accounts")
        );

        // Same error repeats -> suppressed
        let o2 = tracker.process_snapshot(&snap1, &prefs, 3000, 600);
        assert!(o2.notifications.is_empty());

        // Account 2 recovers to idle -> resets cursor
        let snap_recovered = MailSnapshot {
            server_key: "https://mail.test".into(),
            account_statuses: vec![AccountStatusItem {
                id: 2,
                name: "Work".into(),
                email: "b@corp.com".into(),
                status: "idle".into(),
                last_error: None,
            }],
            ..Default::default()
        };
        assert!(tracker
            .process_snapshot(&snap_recovered, &prefs, 4000, 600)
            .notifications
            .is_empty());

        // Account 2 errors again with same message -> alerts once again!
        let snap_again = MailSnapshot {
            server_key: "https://mail.test".into(),
            account_statuses: vec![AccountStatusItem {
                id: 2,
                name: "Work".into(),
                email: "b@corp.com".into(),
                status: "error".into(),
                last_error: Some("Connection refused".into()),
            }],
            ..Default::default()
        };
        let o3 = tracker.process_snapshot(&snap_again, &prefs, 5000, 600);
        assert_eq!(o3.notifications.len(), 1);
        assert_eq!(o3.notifications[0].kind, NotificationKind::AccountError);
    }

    #[test]
    fn account_error_ignores_connecting_and_syncing_retry_transitions() {
        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();

        // Seed baseline with healthy idle account
        tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                account_statuses: vec![AccountStatusItem {
                    id: 7,
                    name: "Corp".into(),
                    email: "corp@example.com".into(),
                    status: "idle".into(),
                    last_error: None,
                }],
                ..Default::default()
            },
            &prefs,
            1000,
            600,
        );

        let mk_snap = |status: &str, err: Option<&str>| MailSnapshot {
            server_key: "https://mail.test".into(),
            account_statuses: vec![AccountStatusItem {
                id: 7,
                name: "Corp".into(),
                email: "corp@example.com".into(),
                status: status.into(),
                last_error: err.map(String::from),
            }],
            ..Default::default()
        };

        // 1. First failure -> notifies once
        let e1 = tracker.process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 2000, 600);
        assert_eq!(e1.notifications.len(), 1);
        assert_eq!(e1.notifications[0].kind, NotificationKind::AccountError);

        // 2. Backoff retry: error -> connecting -> error MUST NOT re-notify
        assert!(tracker
            .process_snapshot(&mk_snap("connecting", None), &prefs, 3000, 600)
            .notifications
            .is_empty());
        assert!(tracker
            .process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 4000, 600)
            .notifications
            .is_empty());

        // 3. Graph poll retry: error -> syncing -> error MUST NOT re-notify
        assert!(tracker
            .process_snapshot(&mk_snap("syncing", None), &prefs, 5000, 600)
            .notifications
            .is_empty());
        assert!(tracker
            .process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 6000, 600)
            .notifications
            .is_empty());

        // 4. Genuine recovery: error -> idle -> error MUST re-notify once
        assert!(tracker
            .process_snapshot(&mk_snap("idle", None), &prefs, 7000, 600)
            .notifications
            .is_empty());
        let e2 = tracker.process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 8000, 600);
        assert_eq!(e2.notifications.len(), 1);
        assert_eq!(e2.notifications[0].kind, NotificationKind::AccountError);

        // 5. Account disabled -> re-enabled and fails -> MUST re-notify once
        assert!(tracker
            .process_snapshot(&mk_snap("disabled", None), &prefs, 9000, 600)
            .notifications
            .is_empty());
        let e3 = tracker.process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 10000, 600);
        assert_eq!(e3.notifications.len(), 1);
    }

    #[test]
    fn draft_failed_and_followup_due_incremental_cursors_seed_and_notify() {
        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();

        // Baseline seed with existing failed draft & due follow-up
        let init = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                failed_drafts: vec![FailedDraftItem {
                    id: 10,
                    account_id: Some(1),
                    account_email: Some("work@example.com".into()),
                    subject: "Old fail".into(),
                    to_summary: "x@y.com".into(),
                    error: Some("SMTP 550".into()),
                    updated_at: Some("2026-12-08T01:00:00Z".into()),
                }],
                due_followups: vec![FollowupDueItem {
                    followup_id: 20,
                    thread_id: "th-old".into(),
                    account_ids: vec![1],
                    account_name: Some("Work".into()),
                    account_email: Some("work@example.com".into()),
                    subject: "Old followup".into(),
                    to_summary: "Alice".into(),
                    due_at: Some("2026-12-08T01:00:00Z".into()),
                }],
                ..Default::default()
            },
            &prefs,
            1000,
            600,
        );
        assert!(init.baseline_seeded);
        assert!(init.notifications.is_empty());

        // New failed draft + new due follow-up arrive
        let snap = MailSnapshot {
            server_key: "https://mail.test".into(),
            failed_drafts: vec![
                FailedDraftItem {
                    id: 10,
                    account_id: Some(1),
                    account_email: Some("work@example.com".into()),
                    subject: "Old fail".into(),
                    to_summary: "x@y.com".into(),
                    error: Some("SMTP 550".into()),
                    updated_at: Some("2026-12-08T01:00:00Z".into()),
                },
                FailedDraftItem {
                    id: 11,
                    account_id: Some(1),
                    account_email: Some("work@example.com".into()),
                    subject: "Contract PDF".into(),
                    to_summary: "client@corp.com".into(),
                    error: Some("TLS handshake timeout".into()),
                    updated_at: Some("2026-12-08T02:00:00Z".into()),
                },
            ],
            due_followups: vec![FollowupDueItem {
                followup_id: 21,
                thread_id: "th-follow-21".into(),
                account_ids: vec![1],
                account_name: Some("Work".into()),
                account_email: Some("work@example.com".into()),
                subject: "Q4 Proposal".into(),
                to_summary: "Bob".into(),
                due_at: Some("2026-12-08T02:00:00Z".into()),
            }],
            ..Default::default()
        };
        let out = tracker.process_snapshot(&snap, &prefs, 2000, 600);
        assert_eq!(out.notifications.len(), 2);
        assert_eq!(out.notifications[0].kind, NotificationKind::DraftFailed);
        assert_eq!(
            out.notifications[0].route.as_deref(),
            Some("/outbox?tab=failed")
        );
        assert_eq!(out.notifications[1].kind, NotificationKind::FollowupDue);
        assert_eq!(
            out.notifications[1].route.as_deref(),
            Some("/mail?view=waiting&thread=th%2Dfollow%2D21")
        );

        // Re-syncing identical snapshot emits nothing
        assert!(tracker
            .process_snapshot(&snap, &prefs, 3000, 600)
            .notifications
            .is_empty());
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
            600,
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
                account_id: Some(1),
                account_email: Some("work@example.com".into()),
                subject: "Pending".into(),
                to_summary: "a@b.com".into(),
                source: "mcp".into(),
                note: None,
            }],
            ..Default::default()
        };
        let out = tracker.process_snapshot(&burst, &prefs, 2000, 600);
        assert_eq!(out.notifications.len(), 1);
        assert!(out.notifications[0].title.contains("5"));
        // Individual entries still recorded in recent history
        assert_eq!(tracker.recent_notifications().len(), 5);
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
            600,
        );
        let out = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                unread_total: 1,
                pending_approval_total: 0,
                unread_items: vec![phishing],
                ..Default::default()
            },
            &prefs,
            2000,
            600,
        );
        assert!(out.auto_copy_code.is_none());
        assert!(tracker.recent_codes().is_empty());
        assert_eq!(out.notifications[0].kind, NotificationKind::NewMail);
    }

    #[test]
    fn toast_payload_and_activation_parsing_roundtrip_all_actions() {
        let otp_notif = OutgoingNotification {
            kind: NotificationKind::VerificationCode,
            title: "验证码：849201 · GitHub".into(),
            body: "Sign in\nClick button".into(),
            attribution: Some("验证码 · work@example.com".into()),
            otp_code: Some("849201".into()),
            thread_id: Some("th:special/1".into()),
            copy_thread_ids: vec!["th:copy/2".into()],
            draft_id: None,
            route: None,
            is_test: false,
            locale: Some("zh-CN".into()),
        };
        let payload = build_toast_payload_for_notification(&otp_notif, true);
        assert_eq!(payload.buttons.len(), 2);
        assert_eq!(payload.buttons[0].label, "复制验证码");
        assert_eq!(payload.buttons[1].label, "标为已读");
        assert_eq!(
            parse_toast_activation(Some(&payload.buttons[0].arguments)),
            Some(ToastActivation::CopyOtp("849201".into()))
        );
        assert_eq!(
            parse_toast_activation(Some(&payload.buttons[1].arguments)),
            Some(ToastActivation::MarkRead(vec![
                "th:special/1".into(),
                "th:copy/2".into()
            ]))
        );
        assert_eq!(
            parse_toast_activation(Some(&payload.launch_args)),
            Some(ToastActivation::OpenThread("th:special/1".into()))
        );

        // Dangerous external open-path must be rejected
        assert_eq!(parse_toast_activation(Some("open-path:%2F%2Fevil.com")), None);
        assert_eq!(
            parse_toast_activation(Some("open-path:%2Foutbox%3Ftab%3Dfailed")),
            Some(ToastActivation::OpenPath("/outbox?tab=failed".into()))
        );
        assert_eq!(
            parse_toast_activation(Some("test-mark-read")),
            Some(ToastActivation::TestMarkRead)
        );
    }

    #[test]
    fn otp_extraction_handles_real_codes_and_rejects_all_adversarial_false_positives() {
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

    #[test]
    fn high_watermark_blocks_old_unread_sliding_into_window_and_preserves_clipboard() {
        let mut tracker = NotificationTracker::default();
        let mut prefs = NotificationSettings::default();
        prefs.auto_copy_otp = true;

        // Seed 20 unread messages (ids 81..=100, newest first just like `/api/v1/threads?view=unread&limit=20`)
        let seed_items: Vec<MailNotificationItem> = (81..=100)
            .rev()
            .map(|id| sample_mail(id, &format!("Unread {id}"), "body", vec![]))
            .collect();
        let seeded = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                unread_total: 30,
                unread_items: seed_items,
                ..Default::default()
            },
            &prefs,
            1000,
            600,
        );
        assert!(seeded.baseline_seeded);
        assert!(seeded.notifications.is_empty());

        // User reads top 5 unread (96..=100) -> old unread items 76..=80 (including one with OTP!) slide into limit=20
        let mut slid_items: Vec<MailNotificationItem> = (76..=95)
            .rev()
            .map(|id| {
                if id == 78 {
                    sample_mail(id, "Old Login Code", "Your verification code is 654321", vec!["654321"])
                } else {
                    sample_mail(id, &format!("Unread {id}"), "body", vec![])
                }
            })
            .collect();
        // Also simulate a newly backfilled Account 2 old email with a higher DB id (250) but older timestamp
        let mut backfilled_old = sample_mail(250, "Old Backfilled OTP", "Code: 991122", vec!["991122"]);
        backfilled_old.received_at_ms = Some(1_700_000_000_000 + 50 * 1000);
        slid_items.push(backfilled_old);

        let after_read = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                unread_total: 25,
                unread_items: slid_items,
                ..Default::default()
            },
            &prefs,
            2000,
            600,
        );
        assert!(
            after_read.notifications.is_empty(),
            "old unread messages sliding into limit=20 must NEVER trigger notifications"
        );
        assert!(
            after_read.auto_copy_code.is_none(),
            "old unread OTP sliding into limit=20 must NEVER overwrite clipboard"
        );

        // Two brand-new messages arrive in descending order [302, 301] -> BOTH must notify!
        let new_batch = MailSnapshot {
            server_key: "https://mail.test".into(),
            unread_total: 27,
            unread_items: vec![
                sample_mail(302, "Newest Mail", "hello 2", vec![]),
                sample_mail(301, "New OTP", "Your verification code is 123456", vec!["123456"]),
            ],
            ..Default::default()
        };
        let arrived = tracker.process_snapshot(&new_batch, &prefs, 3000, 600);
        assert_eq!(arrived.notifications.len(), 2);
        assert_eq!(arrived.auto_copy_code.as_deref(), Some("123456"));
    }

    #[test]
    fn english_locale_notifications_and_toast_buttons_contain_zero_cjk_characters() {
        let has_cjk = |s: &str| s.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));

        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();
        tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                locale: Some("en".into()),
                ..Default::default()
            },
            &prefs,
            1000,
            600,
        );

        let mut mail = sample_mail(501, "Security alert", "Code: 849201", vec!["849201"]);
        mail.account_name = Some("Work".into());
        let out = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                locale: Some("en".into()),
                unread_total: 1,
                unread_items: vec![mail],
                ..Default::default()
            },
            &prefs,
            2000,
            600,
        );
        assert_eq!(out.notifications.len(), 1);
        let n = &out.notifications[0];
        assert!(!has_cjk(&n.title), "unexpected CJK in title: {}", n.title);
        assert!(!has_cjk(&n.body), "unexpected CJK in body: {}", n.body);
        assert!(!has_cjk(n.attribution.as_deref().unwrap_or("")));

        let payload = build_toast_payload_for_notification(n, true);
        assert_eq!(payload.buttons[0].label, "Copy Code");
        assert_eq!(payload.buttons[1].label, "Mark as Read");

        for kind in ["verification", "newMail"] {
            let test_notif = make_test_notification(kind, Some("en"));
            assert!(!has_cjk(&test_notif.title));
            assert!(!has_cjk(&test_notif.body));
            assert!(!has_cjk(test_notif.attribution.as_deref().unwrap_or("")));
        }
    }
}
