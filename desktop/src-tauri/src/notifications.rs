//! Incremental deduplicated notification engine, quiet hours & AI/account filtering,
//! phishing-aware OTP extraction, burst folding, and Toast payload + activation codecs.
//! Re-exported from shared `damail-core` crate.

pub use damail_core::notifications::{
    build_toast_payload_for_notification, extract_high_confidence_otp, is_in_quiet_hours,
    is_silenced_now, make_test_notification, parse_hhmm, parse_toast_activation, resolve_otp_code,
    AccountStatusItem, FailedDraftItem, FollowupDueItem, MailFilterMode, MailNotificationItem,
    MailSnapshot, NotificationKind, NotificationSettings, NotificationTracker,
    OutgoingNotification, PendingDraftItem, RecentNotificationEntry, RecentOtpEntry,
    SnapshotDiffOutcome, ToastActionButton, ToastActivation, ToastPayload,
};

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
        assert!(!is_in_quiet_hours("23:00", "08:00", 22 * 60 + 59));
        assert!(is_in_quiet_hours("23:00", "08:00", 23 * 60));
        assert!(is_in_quiet_hours("23:00", "08:00", 0));
        assert!(is_in_quiet_hours("23:00", "08:00", 7 * 60 + 59));
        assert!(!is_in_quiet_hours("23:00", "08:00", 8 * 60));

        assert!(!is_in_quiet_hours("12:30", "14:00", 12 * 60 + 29));
        assert!(is_in_quiet_hours("12:30", "14:00", 12 * 60 + 30));
        assert!(is_in_quiet_hours("12:30", "14:00", 13 * 60 + 59));
        assert!(!is_in_quiet_hours("12:30", "14:00", 14 * 60));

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

        let arrived = MailSnapshot {
            server_key: "http://localhost:8787".into(),
            unread_total: 1,
            pending_approval_total: 0,
            unread_items: vec![sample_mail(201, "Login", "您的验证码为：739104", vec![])],
            ..Default::default()
        };
        let out = tracker.process_snapshot(&arrived, &prefs, 2000, 75);
        assert!(out.notifications.is_empty());
        assert!(out.auto_copy_code.is_none());
        assert_eq!(tracker.recent_notifications().len(), 1);
        assert!(tracker.recent_notifications()[0].silenced);
        assert_eq!(tracker.recent_codes().len(), 1);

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

        assert_eq!(out.notifications.len(), 2);
        assert_eq!(out.notifications[0].kind, NotificationKind::NewMail);
        assert!(out.notifications[0]
            .attribution
            .as_deref()
            .unwrap()
            .contains("AI 高优先级"));
        assert_eq!(out.notifications[1].kind, NotificationKind::VerificationCode);
        assert_eq!(out.auto_copy_code.as_deref(), Some("492817"));
        assert!(!tracker.recent_codes().iter().any(|c| c.code == "998877"));
    }

    #[test]
    fn account_error_deduplicates_until_recovery_then_alerts_again() {
        let mut tracker = NotificationTracker::default();
        let prefs = NotificationSettings::default();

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

        let o2 = tracker.process_snapshot(&snap1, &prefs, 3000, 600);
        assert!(o2.notifications.is_empty());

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

        let e1 = tracker.process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 2000, 600);
        assert_eq!(e1.notifications.len(), 1);
        assert!(tracker
            .process_snapshot(&mk_snap("connecting", None), &prefs, 3000, 600)
            .notifications
            .is_empty());
        assert!(tracker
            .process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 4000, 600)
            .notifications
            .is_empty());
        assert!(tracker
            .process_snapshot(&mk_snap("syncing", None), &prefs, 5000, 600)
            .notifications
            .is_empty());
        assert!(tracker
            .process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 6000, 600)
            .notifications
            .is_empty());
        assert!(tracker
            .process_snapshot(&mk_snap("idle", None), &prefs, 7000, 600)
            .notifications
            .is_empty());
        let e2 = tracker.process_snapshot(&mk_snap("error", Some("ECONNREFUSED")), &prefs, 8000, 600);
        assert_eq!(e2.notifications.len(), 1);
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
        assert_eq!(out.notifications[1].kind, NotificationKind::FollowupDue);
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
        assert!(after_read.notifications.is_empty());
        assert!(after_read.auto_copy_code.is_none());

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
        assert!(!has_cjk(&n.title));
        assert!(!has_cjk(&n.body));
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
