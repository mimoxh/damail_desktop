//! Shared notification settings, server profile metadata, incremental high-watermark
//! notification engine, quiet hours & AI/account filtering, phishing-aware OTP extraction,
//! burst folding, and Toast/notification payload codecs.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::OnceLock;

use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use regex::Regex;
use serde::{Deserialize, Serialize};

const MAX_SEEN_IDS: usize = 2000;
const MAX_RECENT_CODES: usize = 12;
const MAX_RECENT_NOTIFICATIONS: usize = 30;
const MAX_NOTIFICATIONS_PER_SYNC: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub last_connected_at: Option<String>,
    #[serde(default)]
    pub last_status: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MailFilterMode {
    All,
    ImportantOnly,
    Off,
}

impl Default for MailFilterMode {
    fn default() -> Self {
        Self::All
    }
}

fn default_true() -> bool {
    true
}

fn default_quiet_hours_start() -> String {
    "23:00".to_string()
}

fn default_quiet_hours_end() -> String {
    "08:00".to_string()
}

fn normalize_hhmm(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    if let Some((h_str, m_str)) = trimmed.split_once(':') {
        if let (Ok(h), Ok(m)) = (h_str.parse::<u8>(), m_str.parse::<u8>()) {
            if h < 24 && m < 60 {
                return format!("{h:02}:{m:02}");
            }
        }
    }
    fallback.to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotificationSettingsWire {
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    do_not_disturb: bool,
    #[serde(default = "default_true")]
    new_mail: bool,
    #[serde(default)]
    mail_filter_mode: Option<MailFilterMode>,
    #[serde(default = "default_true")]
    sound_enabled: bool,
    #[serde(default = "default_true")]
    taskbar_badge: bool,
    #[serde(default)]
    quiet_hours_enabled: bool,
    #[serde(default = "default_quiet_hours_start")]
    quiet_hours_start: String,
    #[serde(default = "default_quiet_hours_end")]
    quiet_hours_end: String,
    #[serde(default)]
    muted_account_ids: Vec<i64>,
    #[serde(default = "default_true")]
    pending_approval: bool,
    #[serde(default = "default_true")]
    otp_alert: bool,
    #[serde(default)]
    auto_copy_otp: bool,
    #[serde(default = "default_true")]
    draft_failed: bool,
    #[serde(default = "default_true")]
    followup_due: bool,
    #[serde(default = "default_true")]
    account_error: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", from = "NotificationSettingsWire")]
pub struct NotificationSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub do_not_disturb: bool,
    #[serde(default = "default_true")]
    pub new_mail: bool,
    #[serde(default)]
    pub mail_filter_mode: MailFilterMode,
    #[serde(default = "default_true")]
    pub sound_enabled: bool,
    #[serde(default = "default_true")]
    pub taskbar_badge: bool,
    #[serde(default)]
    pub quiet_hours_enabled: bool,
    #[serde(default = "default_quiet_hours_start")]
    pub quiet_hours_start: String,
    #[serde(default = "default_quiet_hours_end")]
    pub quiet_hours_end: String,
    #[serde(default)]
    pub muted_account_ids: Vec<i64>,
    #[serde(default = "default_true")]
    pub pending_approval: bool,
    #[serde(default = "default_true")]
    pub otp_alert: bool,
    #[serde(default)]
    pub auto_copy_otp: bool,
    #[serde(default = "default_true")]
    pub draft_failed: bool,
    #[serde(default = "default_true")]
    pub followup_due: bool,
    #[serde(default = "default_true")]
    pub account_error: bool,
}

impl From<NotificationSettingsWire> for NotificationSettings {
    fn from(w: NotificationSettingsWire) -> Self {
        let mode = w.mail_filter_mode.unwrap_or(if w.new_mail {
            MailFilterMode::All
        } else {
            MailFilterMode::Off
        });
        let mut muted = w.muted_account_ids;
        muted.sort_unstable();
        muted.dedup();
        Self {
            enabled: w.enabled,
            do_not_disturb: w.do_not_disturb,
            new_mail: mode != MailFilterMode::Off,
            mail_filter_mode: mode,
            sound_enabled: w.sound_enabled,
            taskbar_badge: w.taskbar_badge,
            quiet_hours_enabled: w.quiet_hours_enabled,
            quiet_hours_start: normalize_hhmm(&w.quiet_hours_start, "23:00"),
            quiet_hours_end: normalize_hhmm(&w.quiet_hours_end, "08:00"),
            muted_account_ids: muted,
            pending_approval: w.pending_approval,
            otp_alert: w.otp_alert,
            auto_copy_otp: w.auto_copy_otp,
            draft_failed: w.draft_failed,
            followup_due: w.followup_due,
            account_error: w.account_error,
        }
    }
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            do_not_disturb: false,
            new_mail: true,
            mail_filter_mode: MailFilterMode::All,
            sound_enabled: true,
            taskbar_badge: true,
            quiet_hours_enabled: false,
            quiet_hours_start: default_quiet_hours_start(),
            quiet_hours_end: default_quiet_hours_end(),
            muted_account_ids: Vec::new(),
            pending_approval: true,
            otp_alert: true,
            auto_copy_otp: false,
            draft_failed: true,
            followup_due: true,
            account_error: true,
        }
    }
}

/// Returns `true` when `locale` requests Simplified Chinese (or defaults to Chinese when unset).
pub fn is_zh_locale(locale: Option<&str>) -> bool {
    match locale.map(str::trim).filter(|s| !s.is_empty()) {
        None => true,
        Some(l) => l.to_ascii_lowercase().starts_with("zh"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToastActionButton {
    pub label: String,
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToastPayload {
    pub title: String,
    pub body_lines: Vec<String>,
    pub attribution: Option<String>,
    pub sound_enabled: bool,
    pub launch_args: String,
    pub buttons: Vec<ToastActionButton>,
}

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
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub needs_reply: bool,
    #[serde(default)]
    pub risk: Option<String>,
    #[serde(default)]
    pub ai_codes: Vec<String>,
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
    pub server_key: String,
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

#[derive(Debug, Default)]
pub struct NotificationTracker {
    active_server_key: Option<String>,
    initialized: bool,
    high_water_message_id: Option<i64>,
    window_floor_received_at_ms: Option<i64>,
    seen_message_ids: HashSet<i64>,
    seen_message_order: VecDeque<i64>,
    seen_pending_draft_ids: HashSet<i64>,
    seen_pending_order: VecDeque<i64>,
    seen_failed_draft_keys: HashSet<String>,
    seen_failed_order: VecDeque<String>,
    seen_followup_due_keys: HashSet<String>,
    seen_followup_order: VecDeque<String>,
    seen_account_errors: HashMap<i64, String>,
    recent_codes: VecDeque<RecentOtpEntry>,
    recent_notifications: VecDeque<RecentNotificationEntry>,
    notif_seq: u64,
}

impl NotificationTracker {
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
        let notif_locale = Some(if zh {
            "zh-CN".to_string()
        } else {
            "en".to_string()
        });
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
            let silenced = is_silenced_now(prefs, local_minute_of_day);
            let can_popup = prefs.enabled && !silenced;
            let can_record = prefs.enabled;
            let mut baseline_reauth_notifications: Vec<OutgoingNotification> = Vec::new();
            for acc in &snapshot.account_statuses {
                if acc.status == "error" {
                    let err_key = normalize_error_key(acc.last_error.as_deref());
                    self.seen_account_errors.insert(acc.id, err_key);
                    if is_permanent_oauth_reauth_error(acc.last_error.as_deref())
                        && can_record
                        && prefs.account_error
                    {
                        let notif = build_account_error_notification(acc, zh, notif_locale.clone());
                        self.record_notification(&notif, now_ms, !can_popup);
                        baseline_reauth_notifications.push(notif);
                    }
                }
            }
            let baseline_other_count = baseline_reauth_notifications.len();
            let notifications = if can_popup {
                fold_burst_notifications(
                    baseline_reauth_notifications,
                    0,
                    0,
                    baseline_other_count,
                    zh,
                    notif_locale,
                )
            } else {
                Vec::new()
            };
            return SnapshotDiffOutcome {
                notifications,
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
                    "assistant" => {
                        if zh {
                            "AI 助手"
                        } else {
                            "AI Assistant"
                        }
                    }
                    "rule" => {
                        if zh {
                            "自动化规则"
                        } else {
                            "Rule"
                        }
                    }
                    _ => {
                        if zh {
                            "外部来源"
                        } else {
                            "External"
                        }
                    }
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
        let prev_high_water = self.high_water_message_id;
        let prev_floor_ts = self.window_floor_received_at_ms;
        let mut next_high_water = prev_high_water;

        for item in &snapshot.unread_items {
            next_high_water = Some(
                next_high_water.map_or(item.message_id, |hw| hw.max(item.message_id)),
            );
            if !self.remember_message(item.message_id) {
                continue;
            }
            if prev_high_water.is_some_and(|hw| item.message_id <= hw) {
                continue;
            }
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

        // 3. Failed outgoing drafts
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

        // 4. Due follow-up reminders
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

        // 5. Mailbox account connection/sync errors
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
                        raw_notifications.push(build_account_error_notification(
                            acc,
                            zh,
                            notif_locale.clone(),
                        ));
                    }
                }
            } else if matches!(acc.status.as_str(), "idle" | "disabled") {
                self.seen_account_errors.remove(&acc.id);
            }
        }

        for notif in &raw_notifications {
            self.record_notification(notif, now_ms, !can_popup);
        }

        if !can_popup {
            return outcome;
        }

        // 6. Burst folding: > 3 notifications in one sync -> 1 concise summary
        outcome.notifications = fold_burst_notifications(
            raw_notifications,
            new_pending_count,
            new_mail_count,
            new_other_count,
            zh,
            notif_locale,
        );

        outcome
    }
}

fn fold_burst_notifications(
    raw_notifications: Vec<OutgoingNotification>,
    new_pending_count: usize,
    new_mail_count: usize,
    new_other_count: usize,
    zh: bool,
    notif_locale: Option<String>,
) -> Vec<OutgoingNotification> {
    if raw_notifications.len() <= MAX_NOTIFICATIONS_PER_SYNC {
        return raw_notifications;
    }
    let total = raw_notifications.len();
    let all_account_errors = raw_notifications
        .iter()
        .all(|n| n.kind == NotificationKind::AccountError);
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
        format!("DaMail 收到 {total} 条新动态")
    } else {
        format!("{total} new updates in DaMail")
    };
    let summary_body = if zh {
        format!("包含 {}，点击打开 DaMail 查看详情。", parts.join("、"))
    } else {
        format!("Includes {}. Click to open DaMail.", parts.join(", "))
    };
    let route = if new_pending_count > 0 {
        "/outbox?tab=pending".to_string()
    } else if all_account_errors {
        "/settings/accounts".to_string()
    } else {
        "/mail?view=unread".to_string()
    };
    vec![OutgoingNotification {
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
        route: Some(route),
        is_test: false,
        locale: notif_locale,
    }]
}

fn failed_draft_key(d: &FailedDraftItem) -> String {
    format!("{}:{}", d.id, d.updated_at.as_deref().unwrap_or(""))
}

fn followup_due_key(f: &FollowupDueItem) -> String {
    format!("{}:{}", f.followup_id, f.due_at.as_deref().unwrap_or(""))
}

fn build_account_error_notification(
    acc: &AccountStatusItem,
    zh: bool,
    notif_locale: Option<String>,
) -> OutgoingNotification {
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
    OutgoingNotification {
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
        locale: notif_locale,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountErrorClass {
    OAuthPermanentReauth,
    OAuthClientConfig,
    OAuthTransient,
    Other,
}

/// Extract the authoritative server-generated prefix before the first `:` or `：` so
/// free-text provider `error_description` tails cannot hijack fault classification.
fn structured_error_prefix(trimmed: &str) -> &str {
    match trimmed.find(|c| c == ':' || c == '：') {
        Some(idx) => trimmed[..idx].trim(),
        None => trimmed,
    }
}

/// Classify an account error strictly by authoritative structured prefixes emitted by
/// `server/src/services/oauth.ts`, `server/src/sync/graph.ts`, and `server/src/sync/imap.ts`,
/// plus exact unprefixed OAuth error codes. Never scan the free-text detail tail after `:`/`：`
/// of unrecognized error prefixes (e.g. TLS/Graph/IMAP proxy errors).
pub fn classify_account_error(raw: Option<&str>) -> AccountErrorClass {
    let trimmed = raw.unwrap_or("").trim();
    if trimmed.is_empty() {
        return AccountErrorClass::Other;
    }
    let has_colon = trimmed.contains(':') || trimmed.contains('：');
    let prefix = structured_error_prefix(trimmed).to_ascii_lowercase();

    // 1. Authoritative structured server prefixes (never overridden by provider tails)
    if prefix.ends_with("authorization has expired; re-authorize it under mailboxes")
        || prefix.ends_with("authorization has expired")
        || prefix == "oauth authorization was rejected"
        || prefix == "no permission to access the mailbox"
        || prefix.ends_with("授权已失效，请在邮箱管理里重新授权")
        || prefix.ends_with("授权已失效")
        || prefix == "oauth 授权被拒绝"
        || prefix == "没有访问邮箱的权限"
    {
        return AccountErrorClass::OAuthPermanentReauth;
    }

    if prefix.ends_with("oauth app settings are invalid; check the client id and secret under settings → oauth apps")
        || prefix.ends_with("应用配置有误，请在设置 → 授权应用里检查 client id 和密钥")
        || prefix.contains("oauth app settings are invalid")
        || prefix.contains("应用配置有误")
    {
        return AccountErrorClass::OAuthClientConfig;
    }

    if (prefix.starts_with("failed to refresh ") && prefix.contains("will retry automatically"))
        || (prefix.starts_with("刷新") && prefix.contains("稍后会自动重试"))
    {
        return AccountErrorClass::OAuthTransient;
    }

    // 2. Any unrecognized structured prefix (`TLS handshake failed: ...`, `Microsoft Graph error: ...`,
    //    `IMAP proxy ...: ...`) must NEVER have its free-text tail scanned for OAuth keywords.
    if has_colon {
        return AccountErrorClass::Other;
    }

    // 3. Exact bare OAuth token error codes only (when no prefix/colon is present).
    match prefix.as_str() {
        "invalid_grant" | "interaction_required" | "consent_required" => {
            AccountErrorClass::OAuthPermanentReauth
        }
        "invalid_client" | "unauthorized_client" => AccountErrorClass::OAuthClientConfig,
        _ => AccountErrorClass::Other,
    }
}

/// Detect permanent OAuth authorization expiry/revocation terminal states where upstream
/// workers stop retrying and require manual user re-authorization.
pub fn is_permanent_oauth_reauth_error(raw: Option<&str>) -> bool {
    classify_account_error(raw) == AccountErrorClass::OAuthPermanentReauth
}

/// Normalize account errors into deduplication keys:
/// - `OAuthTransient` collapses alternating transient OAuth refresh failures (`ETIMEDOUT` <-> `HTTP 503`)
/// - `OAuthClientConfig` & `OAuthPermanentReauth` have distinct category keys so escalation always alerts
/// - All other (non-OAuth) errors retain their exact normalized message so e.g. IMAP timeout -> IMAP auth
///   failure or OAuth transient -> "Google app is not configured" are never swallowed.
fn normalize_error_key(raw: Option<&str>) -> String {
    match classify_account_error(raw) {
        AccountErrorClass::OAuthPermanentReauth => "oauth_reauth".to_string(),
        AccountErrorClass::OAuthClientConfig => "oauth_client_config".to_string(),
        AccountErrorClass::OAuthTransient => "oauth_transient".to_string(),
        AccountErrorClass::Other => format!("exact:{}", raw.unwrap_or("").trim()),
    }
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

/// Build a localized desktop test notification (`"verification"` or `"newMail"`).
pub fn make_test_notification(kind: &str, locale: Option<&str>) -> OutgoingNotification {
    let zh = is_zh_locale(locale);
    let notif_locale = Some(if zh {
        "zh-CN".to_string()
    } else {
        "en".to_string()
    });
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

/// Build a localized mobile test notification (`"verification"`, `"pendingApproval"`, or `"newMail"`).
pub fn make_mobile_test_notification(kind: &str, locale: Option<&str>) -> OutgoingNotification {
    let zh = is_zh_locale(locale);
    let notif_locale = Some(if zh {
        "zh-CN".to_string()
    } else {
        "en".to_string()
    });
    match kind {
        "verification" | "otp" => OutgoingNotification {
            kind: NotificationKind::VerificationCode,
            title: if zh {
                "验证码：849201 · DaMail 测试".to_string()
            } else {
                "Code: 849201 · DaMail Test".to_string()
            },
            body: if zh {
                "这是一条移动端验证码测试通知，点击可快速打开 DaMail 查看。".to_string()
            } else {
                "Mobile verification code test notification. Tap to open DaMail.".to_string()
            },
            attribution: Some(if zh {
                "测试通知 · 验证码提醒".to_string()
            } else {
                "Test Notification · Verification Code".to_string()
            }),
            otp_code: Some("849201".to_string()),
            thread_id: Some("__test_thread__".to_string()),
            copy_thread_ids: Vec::new(),
            draft_id: None,
            route: Some("/notify/mobile".to_string()),
            is_test: true,
            locale: notif_locale,
        },
        "pendingApproval" | "pending" => OutgoingNotification {
            kind: NotificationKind::PendingApproval,
            title: if zh {
                "待审批发信 · DaMail 测试".to_string()
            } else {
                "Pending Approval · DaMail Test".to_string()
            },
            body: if zh {
                "有一封待你确认的草稿等待审批，点击前往发件箱处理。".to_string()
            } else {
                "A draft is waiting for your approval. Tap to open Outbox.".to_string()
            },
            attribution: Some(if zh {
                "测试通知 · 待审批".to_string()
            } else {
                "Test Notification · Pending Approval".to_string()
            }),
            otp_code: None,
            thread_id: None,
            copy_thread_ids: Vec::new(),
            draft_id: None,
            route: Some("/outbox?tab=pending".to_string()),
            is_test: true,
            locale: notif_locale,
        },
        _ => OutgoingNotification {
            kind: NotificationKind::NewMail,
            title: if zh {
                "新邮件 · DaMail 测试".to_string()
            } else {
                "New Mail · DaMail Test".to_string()
            },
            body: if zh {
                "这是一条系统通知测试，通知通道与提醒设置均工作正常。".to_string()
            } else {
                "System notification test. Alerts and notification settings are working properly."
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

/// Build the interactive notification payload (lines, attribution, buttons, audio, launch args).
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

/// Parse an activation argument string into a structured `ToastActivation`.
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
    if matches!(next, Some('-' | '/' | '.'))
        && next2.map(|c| c.is_ascii_digit()).unwrap_or(false)
    {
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

    fn sample_mail(id: i64, subject: &str, snippet: &str, ai_codes: Vec<&str>) -> MailNotificationItem {
        MailNotificationItem {
            message_id: id,
            thread_id: format!("th-{id}"),
            copy_thread_ids: Vec::new(),
            account_ids: vec![1],
            account_name: Some("Work".into()),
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
    fn quiet_hours_cross_midnight_and_high_watermark_and_phishing_otp_guard() {
        assert!(is_in_quiet_hours("23:00", "08:00", 23 * 60 + 30));
        assert!(is_in_quiet_hours("23:00", "08:00", 1 * 60));
        assert!(!is_in_quiet_hours("23:00", "08:00", 8 * 60));

        let mut phishing = sample_mail(10, "Urgent", "验证码：654321", vec!["654321"]);
        phishing.risk = Some("dangerous".into());
        assert_eq!(resolve_otp_code(&phishing), None);

        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();
        let seed_items: Vec<MailNotificationItem> = (81..=100)
            .rev()
            .map(|id| sample_mail(id, &format!("Old {id}"), "body", vec![]))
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

        // Old unread sliding into window must not notify
        let slid = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                unread_total: 25,
                unread_items: vec![sample_mail(75, "Old slid", "Your verification code is 123456", vec![])],
                ..Default::default()
            },
            &prefs,
            2000,
            600,
        );
        assert!(slid.notifications.is_empty());

        // Burst of 4 new items folds into 1 summary
        let burst = tracker.process_snapshot(
            &MailSnapshot {
                server_key: "https://mail.test".into(),
                unread_total: 29,
                unread_items: vec![
                    sample_mail(104, "M4", "b", vec![]),
                    sample_mail(103, "M3", "b", vec![]),
                    sample_mail(102, "M2", "b", vec![]),
                    sample_mail(101, "M1", "b", vec![]),
                ],
                ..Default::default()
            },
            &prefs,
            3000,
            600,
        );
        assert_eq!(burst.notifications.len(), 1);
        assert_eq!(burst.notifications[0].kind, NotificationKind::Summary);
    }

    #[test]
    fn mobile_test_notifications_are_bilingual_and_free_of_cjk_in_english() {
        let has_cjk = |s: &str| s.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));
        for kind in ["verification", "pendingApproval", "newMail"] {
            let en = make_mobile_test_notification(kind, Some("en"));
            assert!(!has_cjk(&en.title));
            assert!(!has_cjk(&en.body));
            assert!(!has_cjk(en.attribution.as_deref().unwrap_or("")));
            let zh = make_mobile_test_notification(kind, Some("zh-CN"));
            assert!(!zh.title.is_empty());
            assert!(!zh.body.is_empty());
        }
    }

    #[test]
    fn oauth_transient_refresh_retry_dedupes_then_alerts_on_expired_grant_escalation() {
        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();

        let mk = |status: &str, last_error: Option<&str>| MailSnapshot {
            server_key: "https://mail.test".into(),
            locale: Some("en".into()),
            account_statuses: vec![AccountStatusItem {
                id: 3,
                name: "Gmail".into(),
                email: "me@gmail.com".into(),
                status: status.into(),
                last_error: last_error.map(String::from),
            }],
            ..Default::default()
        };

        // Seed baseline in healthy idle state
        assert!(tracker.process_snapshot(&mk("idle", None), &prefs, 1000, 600).baseline_seeded);

        // 1. Alternating transient OAuth refresh failures (ETIMEDOUT <-> HTTP 503) with connecting retries
        //    must produce [1, 0, 0, 0] instead of spamming on every raw tail change.
        let transient_timeout =
            "Failed to refresh Google authorization; will retry automatically: ETIMEDOUT";
        let transient_503 =
            "Failed to refresh Google authorization; will retry automatically: HTTP 503";
        let transient_counts = [
            tracker
                .process_snapshot(&mk("error", Some(transient_timeout)), &prefs, 2000, 600)
                .notifications
                .len(),
            tracker
                .process_snapshot(&mk("error", Some(transient_503)), &prefs, 2500, 600)
                .notifications
                .len(),
            {
                assert!(tracker
                    .process_snapshot(&mk("connecting", None), &prefs, 3000, 600)
                    .notifications
                    .is_empty());
                tracker
                    .process_snapshot(&mk("error", Some(transient_timeout)), &prefs, 3500, 600)
                    .notifications
                    .len()
            },
            tracker
                .process_snapshot(&mk("error", Some(transient_503)), &prefs, 4000, 600)
                .notifications
                .len(),
        ];
        assert_eq!(transient_counts, [1, 0, 0, 0]);

        // 2. Escalation to permanent expired/revoked grant -> distinct fault category emits fresh alert immediately
        let expired =
            "Google authorization has expired; re-authorize it under Mailboxes: invalid_grant";
        let o2 = tracker.process_snapshot(&mk("error", Some(expired)), &prefs, 5000, 600);
        assert_eq!(o2.notifications.len(), 1);
        assert_eq!(o2.notifications[0].kind, NotificationKind::AccountError);
        assert!(o2.notifications[0].body.contains("invalid_grant"));

        // 3. Stays deduped while expired, then re-alerts after recovery to idle and a new failure
        assert!(tracker
            .process_snapshot(&mk("error", Some(expired)), &prefs, 6000, 600)
            .notifications
            .is_empty());
        assert!(tracker
            .process_snapshot(&mk("idle", None), &prefs, 7000, 600)
            .notifications
            .is_empty());
        let o3 = tracker.process_snapshot(&mk("error", Some(transient_503)), &prefs, 8000, 600);
        assert_eq!(o3.notifications.len(), 1);
    }

    #[test]
    fn cold_start_baseline_alerts_once_for_terminal_oauth_reauth_but_keeps_transient_silent() {
        let prefs = NotificationSettings::default();
        let mk_snap = |status: &str, last_error: Option<&str>| MailSnapshot {
            server_key: "https://mail.test".into(),
            locale: Some("zh-CN".into()),
            account_statuses: vec![AccountStatusItem {
                id: 9,
                name: "Outlook".into(),
                email: "user@outlook.com".into(),
                status: status.into(),
                last_error: last_error.map(String::from),
            }],
            ..Default::default()
        };

        // 1. Cold start with account already stuck in permanent OAuth reauth terminal state -> immediate 1 alert
        let mut tracker = NotificationTracker::default();
        let expired_zh = "微软授权已失效，请在邮箱管理里重新授权：invalid_grant";
        let first = tracker.process_snapshot(&mk_snap("error", Some(expired_zh)), &prefs, 1000, 600);
        assert!(first.baseline_seeded);
        assert_eq!(first.notifications.len(), 1);
        assert_eq!(first.notifications[0].kind, NotificationKind::AccountError);
        assert_eq!(
            first.notifications[0].route.as_deref(),
            Some("/settings/accounts")
        );

        // 2. Identical follow-up snapshot -> 0 duplicates
        let second =
            tracker.process_snapshot(&mk_snap("error", Some(expired_zh)), &prefs, 2000, 600);
        assert_eq!(second.notifications.len(), 0);

        // 3. Re-authorized -> idle -> later expires again -> 1 alert
        assert!(tracker
            .process_snapshot(&mk_snap("idle", None), &prefs, 3000, 600)
            .notifications
            .is_empty());
        let third = tracker.process_snapshot(&mk_snap("error", Some(expired_zh)), &prefs, 4000, 600);
        assert_eq!(third.notifications.len(), 1);

        // 4. Cold start with transient error stays silent on baseline (no startup flood)
        let mut transient_tracker = NotificationTracker::default();
        let transient_zh = "刷新微软授权失败，稍后会自动重试：ETIMEDOUT";
        let base_transient = transient_tracker.process_snapshot(
            &mk_snap("error", Some(transient_zh)),
            &prefs,
            1000,
            600,
        );
        assert!(base_transient.baseline_seeded);
        assert!(base_transient.notifications.is_empty());

        // 5. Cold start with DND enabled silences popup while recording history & deduplicating
        let mut dnd_prefs = NotificationSettings::default();
        dnd_prefs.do_not_disturb = true;
        let mut dnd_tracker = NotificationTracker::default();
        let dnd_first =
            dnd_tracker.process_snapshot(&mk_snap("error", Some(expired_zh)), &dnd_prefs, 1000, 600);
        assert!(dnd_first.baseline_seeded);
        assert!(dnd_first.notifications.is_empty());
        assert_eq!(dnd_tracker.recent_notifications().len(), 1);
        assert!(dnd_tracker.recent_notifications()[0].silenced);
    }

    #[test]
    fn oauth_prefix_classifier_resists_adversarial_provider_tails() {
        let prefs = NotificationSettings::default();
        let mk = |status: &str, last_error: Option<&str>| MailSnapshot {
            server_key: "https://mail.test".into(),
            locale: Some("en".into()),
            account_statuses: vec![AccountStatusItem {
                id: 11,
                name: "Gmail".into(),
                email: "dev@gmail.com".into(),
                status: status.into(),
                last_error: last_error.map(String::from),
            }],
            ..Default::default()
        };

        // 1. Client-config prefix + "client secret expired" must classify as OAuthClientConfig,
        //    so transient -> client-config("client secret expired") -> true grant expiry emits [1, 1, 1].
        let client_cfg_secret_expired =
            "Google OAuth app settings are invalid; check the Client ID and secret under Settings → OAuth apps: AADSTS7000222 client secret expired";
        assert_eq!(
            classify_account_error(Some(client_cfg_secret_expired)),
            AccountErrorClass::OAuthClientConfig
        );
        let transient =
            "Failed to refresh Google authorization; will retry automatically: ETIMEDOUT";
        let true_grant_expired =
            "Google authorization has expired; re-authorize it under Mailboxes: invalid_grant";

        let mut tracker = NotificationTracker::default();
        assert!(tracker.process_snapshot(&mk("idle", None), &prefs, 1000, 600).baseline_seeded);
        let escalation_counts = [
            tracker
                .process_snapshot(&mk("error", Some(transient)), &prefs, 2000, 600)
                .notifications
                .len(),
            tracker
                .process_snapshot(&mk("error", Some(client_cfg_secret_expired)), &prefs, 3000, 600)
                .notifications
                .len(),
            tracker
                .process_snapshot(&mk("error", Some(true_grant_expired)), &prefs, 4000, 600)
                .notifications
                .len(),
        ];
        assert_eq!(escalation_counts, [1, 1, 1]);

        // 2. Transient prefix whose provider tail contains "invalid_client" must stay OAuthTransient -> [1, 0, 0]
        let transient_with_invalid_client =
            "Failed to refresh Google authorization; will retry automatically: HTTP 503 upstream body mentioned invalid_client";
        assert_eq!(
            classify_account_error(Some(transient_with_invalid_client)),
            AccountErrorClass::OAuthTransient
        );
        let transient_502 =
            "Failed to refresh Google authorization; will retry automatically: HTTP 502 Bad Gateway";
        let mut t2 = NotificationTracker::default();
        assert!(t2.process_snapshot(&mk("idle", None), &prefs, 1000, 600).baseline_seeded);
        let transient_counts = [
            t2.process_snapshot(&mk("error", Some(transient)), &prefs, 2000, 600)
                .notifications
                .len(),
            t2.process_snapshot(&mk("error", Some(transient_with_invalid_client)), &prefs, 3000, 600)
                .notifications
                .len(),
            t2.process_snapshot(&mk("error", Some(transient_502)), &prefs, 4000, 600)
                .notifications
                .len(),
        ];
        assert_eq!(transient_counts, [1, 0, 0]);

        // 3. Permanent prefix whose provider tail contains "will retry automatically" / "稍后会自动重试"
        //    must remain OAuthPermanentReauth (never downgraded).
        let perm_en_with_retry_tail =
            "Google authorization has expired; re-authorize it under Mailboxes: provider note will retry automatically";
        let perm_zh_with_retry_tail =
            "微软授权已失效，请在邮箱管理里重新授权：服务端提示稍后会自动重试";
        assert_eq!(
            classify_account_error(Some(perm_en_with_retry_tail)),
            AccountErrorClass::OAuthPermanentReauth
        );
        assert_eq!(
            classify_account_error(Some(perm_zh_with_retry_tail)),
            AccountErrorClass::OAuthPermanentReauth
        );
        let mut t3 = NotificationTracker::default();
        let cold = t3.process_snapshot(&mk("error", Some(perm_en_with_retry_tail)), &prefs, 1000, 600);
        assert!(cold.baseline_seeded);
        assert_eq!(cold.notifications.len(), 1);
    }

    #[test]
    fn non_oauth_and_unconfigured_account_errors_are_never_swallowed_as_transient() {
        let prefs = NotificationSettings::default();
        let mk = |id: i64, status: &str, last_error: Option<&str>| MailSnapshot {
            server_key: "https://mail.test".into(),
            locale: Some("en".into()),
            account_statuses: vec![AccountStatusItem {
                id,
                name: "Mailbox".into(),
                email: "user@example.com".into(),
                status: status.into(),
                last_error: last_error.map(String::from),
            }],
            ..Default::default()
        };

        // 1. Regular password IMAP: timeout -> authentication failure must emit [1, 1]
        let mut imap_tracker = NotificationTracker::default();
        assert!(imap_tracker
            .process_snapshot(&mk(1, "idle", None), &prefs, 1000, 600)
            .baseline_seeded);
        let imap_timeout =
            "Connection timed out: the server is unreachable (network, firewall or regional restrictions)";
        let imap_auth_failed =
            "Authentication failed: check the username and make sure you are using an authorization code / app password, not your web sign-in password";
        let imap_counts = [
            imap_tracker
                .process_snapshot(&mk(1, "error", Some(imap_timeout)), &prefs, 2000, 600)
                .notifications
                .len(),
            imap_tracker
                .process_snapshot(&mk(1, "error", Some(imap_auth_failed)), &prefs, 3000, 600)
                .notifications
                .len(),
        ];
        assert_eq!(imap_counts, [1, 1]);

        // 2. OAuth transient -> "Google app is not configured" (oauth.ts:227) must emit [1, 1]
        let mut oauth_tracker = NotificationTracker::default();
        assert!(oauth_tracker
            .process_snapshot(&mk(2, "idle", None), &prefs, 1000, 600)
            .baseline_seeded);
        let oauth_transient =
            "Failed to refresh Google authorization; will retry automatically: ETIMEDOUT";
        let app_unconfigured = "Google app is not configured";
        let oauth_counts = [
            oauth_tracker
                .process_snapshot(&mk(2, "error", Some(oauth_transient)), &prefs, 2000, 600)
                .notifications
                .len(),
            oauth_tracker
                .process_snapshot(&mk(2, "error", Some(app_unconfigured)), &prefs, 3000, 600)
                .notifications
                .len(),
        ];
        assert_eq!(oauth_counts, [1, 1]);
    }

    #[test]
    fn cold_start_folds_over_three_permanent_oauth_reauth_accounts_into_single_summary() {
        let prefs = NotificationSettings::default();
        let expired_accounts: Vec<AccountStatusItem> = (1..=8)
            .map(|id| AccountStatusItem {
                id,
                name: format!("OAuth {id}"),
                email: format!("user{id}@outlook.com"),
                status: "error".into(),
                last_error: Some(
                    "Microsoft authorization has expired; re-authorize it under Mailboxes: invalid_grant"
                        .into(),
                ),
            })
            .collect();

        let snap = MailSnapshot {
            server_key: "https://mail.test".into(),
            locale: Some("en".into()),
            account_statuses: expired_accounts,
            ..Default::default()
        };

        let mut tracker = NotificationTracker::default();
        let first = tracker.process_snapshot(&snap, &prefs, 1000, 600);
        assert!(first.baseline_seeded);
        assert_eq!(first.notifications.len(), 1);
        assert_eq!(first.notifications[0].kind, NotificationKind::Summary);
        assert!(first.notifications[0].title.contains('8'));
        assert_eq!(
            first.notifications[0].route.as_deref(),
            Some("/settings/accounts")
        );
        assert_eq!(tracker.recent_notifications().len(), 8);

        // Next poll with same 8 expired accounts emits 0 duplicate alerts
        let second = tracker.process_snapshot(&snap, &prefs, 2000, 600);
        assert!(second.notifications.is_empty());
    }

    #[test]
    fn unrecognized_prefixed_errors_never_trigger_oauth_classification_or_cold_start_alerts() {
        let prefs = NotificationSettings::default();
        let samples = [
            "TLS handshake failed: proxy says re-authorize access to its TLS tunnel",
            "Microsoft Graph error: backend resource says interaction_required",
            "IMAP proxy transient session error: invalid_client in response metadata",
        ];

        for (idx, err_text) in samples.iter().enumerate() {
            assert_eq!(
                classify_account_error(Some(err_text)),
                AccountErrorClass::Other,
                "unrecognized prefix must stay Other: {err_text}"
            );
            assert!(!is_permanent_oauth_reauth_error(Some(err_text)));

            let mut tracker = NotificationTracker::default();
            let snap = MailSnapshot {
                server_key: "https://mail.test".into(),
                locale: Some("en".into()),
                account_statuses: vec![AccountStatusItem {
                    id: (idx as i64) + 100,
                    name: "Corp".into(),
                    email: "corp@example.com".into(),
                    status: "error".into(),
                    last_error: Some((*err_text).to_string()),
                }],
                ..Default::default()
            };
            let cold = tracker.process_snapshot(&snap, &prefs, 1000, 600);
            assert!(cold.baseline_seeded);
            assert_eq!(
                cold.notifications.len(),
                0,
                "cold start must not alert for unrecognized non-OAuth error: {err_text}"
            );
        }
    }
}
