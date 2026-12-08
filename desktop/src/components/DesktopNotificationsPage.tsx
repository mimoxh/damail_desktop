import {
  BellOutlined,
  ClearOutlined,
  CopyOutlined,
  DownOutlined,
  EyeOutlined,
  SendOutlined,
} from '@ant-design/icons';
import {
  App,
  Button,
  Dropdown,
  Empty,
  Flex,
  Segmented,
  Space,
  Switch,
  Tag,
  TimePicker,
  Tooltip,
  Typography,
} from 'antd';
import dayjs from 'dayjs';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { SettingRow, SettingsPage } from '@web/components/SettingsPage';
import { useAccounts } from '@web/hooks/data';
import { useLocale } from '@web/i18n';
import { colorFor } from '@web/lib/format';
import { desktopApi } from '../desktop-api';
import type {
  DesktopState,
  MailFilterMode,
  NotificationKind,
  NotificationSettings,
} from '../types';

interface DesktopNotificationsPageProps {
  desktopState: DesktopState;
  onRefreshDesktopState: () => Promise<void>;
}

const KIND_META: Record<
  NotificationKind,
  { color: string; zh: string; en: string }
> = {
  verificationCode: { color: 'blue', zh: '验证码', en: 'OTP' },
  newMail: { color: 'geekblue', zh: '新邮件', en: 'New Mail' },
  pendingApproval: { color: 'gold', zh: '待审批', en: 'Approval' },
  draftFailed: { color: 'red', zh: '发信失败', en: 'Send Failed' },
  followupDue: { color: 'purple', zh: '跟进到期', en: 'Follow-up' },
  accountError: { color: 'error', zh: '邮箱异常', en: 'Account Error' },
  summary: { color: 'cyan', zh: '汇总', en: 'Summary' },
};

/**
 * Native Windows 11 Desktop Notifications center (`/notify/desktop`),
 * seamlessly mounted at the top of the left-sidebar Bell ("通知") section.
 */
export function DesktopNotificationsPage({
  desktopState,
  onRefreshDesktopState,
}: DesktopNotificationsPageProps) {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const zh = useLocale() === 'zh-CN';
  const accounts = useAccounts();

  const [sendingTest, setSendingTest] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);

  const n = desktopState.config.notifications;

  const patchNotifications = async (partial: Partial<NotificationSettings>) => {
    const next: NotificationSettings = {
      ...n,
      ...partial,
      newMail:
        partial.mailFilterMode !== undefined
          ? partial.mailFilterMode !== 'off'
          : (partial.newMail ?? n.newMail),
    };
    try {
      await desktopApi.updateSettings({ notifications: next });
      await onRefreshDesktopState();
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleSendTest = async (kind: 'verification' | 'newMail') => {
    setSendingTest(true);
    try {
      await desktopApi.sendTestNotification(kind);
      await onRefreshDesktopState();
      message.success(
        kind === 'verification'
          ? zh
            ? '已发送 Windows 11 测试验证码通知（可体验后台复制与标为已读）'
            : 'Sent test verification code Windows 11 Toast'
          : zh
            ? '已发送 Windows 11 测试新邮件通知'
            : 'Sent test new mail Windows 11 Toast',
      );
    } catch (e) {
      message.error(String(e));
    } finally {
      setSendingTest(false);
    }
  };

  const handleClearRecent = async () => {
    setClearingHistory(true);
    try {
      await desktopApi.clearRecentNotifications();
      await onRefreshDesktopState();
      message.success(zh ? '已清空本机最近桌面通知记录' : 'Cleared recent desktop notifications');
    } catch (e) {
      message.error(String(e));
    } finally {
      setClearingHistory(false);
    }
  };

  const toggleAccountNotify = (accountId: number, notifyEnabled: boolean) => {
    const current = new Set(n.mutedAccountIds);
    if (notifyEnabled) {
      current.delete(accountId);
    } else {
      current.add(accountId);
    }
    void patchNotifications({
      mutedAccountIds: Array.from(current).sort((a, b) => a - b),
    });
  };

  const mutedSet = new Set(n.mutedAccountIds);
  const accountList = accounts.data ?? [];

  const testMenu = {
    items: [
      {
        key: 'verification',
        label: zh ? '测试验证码通知（含复制与标已读按钮）' : 'Test Verification Code Toast',
      },
      {
        key: 'newMail',
        label: zh ? '测试新邮件通知（含打开与标已读按钮）' : 'Test New Mail Toast',
      },
    ],
    onClick: ({ key }: { key: string }) => {
      void handleSendTest(key === 'newMail' ? 'newMail' : 'verification');
    },
  };

  return (
    <SettingsPage
      title={zh ? '本机桌面通知' : 'Desktop Notifications'}
      description={
        zh
          ? '配置当前 Windows 设备的原生 Win11 交互式 Toast、任务栏未读角标、免打扰时段、AI/多邮箱过滤及本机通知记录。'
          : 'Configure native Windows 11 interactive Toast notifications, taskbar unread badge, quiet hours, AI/mailbox filters, and local history.'
      }
      extra={
        <Space.Compact>
          <Button
            type="primary"
            icon={<SendOutlined />}
            loading={sendingTest}
            onClick={() => void handleSendTest('verification')}
          >
            {zh ? '发送测试通知' : 'Send Test Toast'}
          </Button>
          <Dropdown menu={testMenu} trigger={['click']} placement="bottomRight">
            <Button
              type="primary"
              icon={<DownOutlined />}
              disabled={sendingTest}
              aria-label={zh ? '选择测试通知类型' : 'Choose test notification type'}
            />
          </Dropdown>
        </Space.Compact>
      }
    >
      <div className="desktop-settings-wrap">
        {/* 1. Master switches & Win11 presentation */}
        <section className="desktop-settings-section">
          <Flex align="center" justify="space-between" style={{ marginBottom: 8 }}>
            <Typography.Text strong style={{ fontSize: 15 }}>
              {zh ? '总控与呈现' : 'General & Presentation'}
            </Typography.Text>
            {!n.enabled ? (
              <Tag>{zh ? '已关闭' : 'Off'}</Tag>
            ) : n.doNotDisturb ? (
              <Tag color="warning">{zh ? '免打扰中' : 'Do Not Disturb'}</Tag>
            ) : (
              <Tag color="success">{zh ? '运行中' : 'Active'}</Tag>
            )}
          </Flex>
          <div className="setting-rows">
            <SettingRow
              title={zh ? '启用 Windows 11 原生系统通知' : 'Enable Native Windows 11 Notifications'}
              desc={
                zh
                  ? '首次启动或切换服务器时仅建立基线游标，绝不批量弹出历史未读；突发超过 3 条自动汇总。'
                  : 'Seeds baseline on startup/server switch without flooding; folds bursts over 3 items.'
              }
            >
              <Switch
                checked={n.enabled}
                onChange={(v) => void patchNotifications({ enabled: v })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '通知提示音' : 'Notification Sound'}
              desc={
                zh
                  ? '开启时使用 Windows 11 系统默认通知音效；关闭后以静音 Toast 弹出。'
                  : 'Uses the default Windows 11 notification sound; sends silent toasts when off.'
              }
            >
              <Switch
                checked={n.soundEnabled}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ soundEnabled: v })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? 'Windows 任务栏未读数字角标' : 'Windows Taskbar Unread Badge'}
              desc={
                zh
                  ? '在任务栏应用图标右下角实时绘制未读与待审批总数（1–99 / 99+），清零或退出登录时自动清除。'
                  : 'Displays numeric unread & pending count (1–99 / 99+) on the taskbar icon.'
              }
            >
              <Switch
                checked={n.taskbarBadge}
                onChange={(v) => void patchNotifications({ taskbarBadge: v })}
              />
            </SettingRow>
          </div>
        </section>

        {/* 2. DND & Scheduled Quiet Hours */}
        <section className="desktop-settings-section">
          <Typography.Text strong style={{ fontSize: 15, display: 'block', marginBottom: 8 }}>
            {zh ? '免打扰与定时静音' : 'Do Not Disturb & Quiet Hours'}
          </Typography.Text>
          <div className="setting-rows">
            <SettingRow
              title={zh ? '免打扰模式（DND）' : 'Do Not Disturb'}
              desc={
                zh
                  ? '与系统托盘右键菜单「免打扰模式」实时双向同步；期间仅更新角标与下方通知记录，不弹窗、不发声、不自动写剪贴板。'
                  : 'Synced bi-directionally with the system tray menu; pauses popups, sound, and OTP auto-copy.'
              }
            >
              <Switch
                checked={n.doNotDisturb}
                onChange={(v) => void patchNotifications({ doNotDisturb: v })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '每日定时静音时段' : 'Scheduled Quiet Hours'}
              desc={
                zh
                  ? '支持跨午夜（如 23:00 – 08:00）与同日（如 12:30 – 14:00）时段自动静音。'
                  : 'Automatically silence notifications during a daily time window (supports overnight).'
              }
            >
              <Flex align="center" gap={10} wrap="wrap">
                <Switch
                  checked={n.quietHoursEnabled}
                  disabled={!n.enabled}
                  onChange={(v) => void patchNotifications({ quietHoursEnabled: v })}
                />
                <TimePicker
                  value={dayjs(n.quietHoursStart, 'HH:mm')}
                  format="HH:mm"
                  allowClear={false}
                  needConfirm={false}
                  disabled={!n.enabled || !n.quietHoursEnabled}
                  style={{ width: 96 }}
                  onChange={(val) => {
                    if (val) void patchNotifications({ quietHoursStart: val.format('HH:mm') });
                  }}
                />
                <Typography.Text type="secondary">–</Typography.Text>
                <TimePicker
                  value={dayjs(n.quietHoursEnd, 'HH:mm')}
                  format="HH:mm"
                  allowClear={false}
                  needConfirm={false}
                  disabled={!n.enabled || !n.quietHoursEnabled}
                  style={{ width: 96 }}
                  onChange={(val) => {
                    if (val) void patchNotifications({ quietHoursEnd: val.format('HH:mm') });
                  }}
                />
              </Flex>
            </SettingRow>
          </div>
        </section>

        {/* 3. Mail Filter, OTP & Per-Account Control */}
        <section className="desktop-settings-section">
          <Typography.Text strong style={{ fontSize: 15, display: 'block', marginBottom: 8 }}>
            {zh ? '新邮件过滤、验证码与邮箱分控' : 'Mail Filter, Verification Codes & Accounts'}
          </Typography.Text>
          <div className="setting-rows">
            <SettingRow
              title={zh ? '新邮件提醒范围' : 'New Mail Filter'}
              desc={
                zh
                  ? '选择「仅 AI 重要邮件」时仅推送高优先级 / 建议回复邮件；开启验证码提醒后验证码不受此过滤阻挡。'
                  : 'Important Only notifies AI high-priority / needs-reply mail; verification codes remain delivered when enabled.'
              }
            >
              <Segmented<MailFilterMode>
                value={n.mailFilterMode}
                disabled={!n.enabled}
                onChange={(val) => void patchNotifications({ mailFilterMode: val })}
                options={[
                  { value: 'all', label: zh ? '全部新邮件' : 'All Mail' },
                  { value: 'importantOnly', label: zh ? '仅 AI 重要邮件' : 'AI Important Only' },
                  { value: 'off', label: zh ? '关闭' : 'Off' },
                ]}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '验证码醒目提醒' : 'Verification Code (OTP) Alerts'}
              desc={
                zh
                  ? '通知卡片直接附带「复制验证码」与「标为已读」后台快捷按钮，不抢占浏览器焦点；危险钓鱼邮件自动跳过。'
                  : 'Includes silent background Copy & Mark Read buttons; strictly skips dangerous phishing mail.'
              }
            >
              <Switch
                checked={n.otpAlert}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ otpAlert: v })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '收到验证码自动复制到剪贴板' : 'Auto-copy OTP to Clipboard'}
              desc={
                zh
                  ? '仅在非免打扰、非静音时段、非静音邮箱且邮件未被判为危险时生效。'
                  : 'Active only outside quiet/DND hours, for unmuted mailboxes, and never on dangerous mail.'
              }
            >
              <Switch
                checked={n.autoCopyOtp}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ autoCopyOtp: v })}
              />
            </SettingRow>
          </div>

          {/* Per-account independent notification switches */}
          <div style={{ marginTop: 14 }}>
            <Typography.Text strong style={{ fontSize: 13, display: 'block', marginBottom: 8 }}>
              {zh ? '按邮箱账户独立控制' : 'Per-Mailbox Notification Switches'}
            </Typography.Text>
            {accountList.length === 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                {zh ? '暂未添加邮箱账户。' : 'No mailbox accounts configured yet.'}
              </Typography.Text>
            ) : (
              <div className="desktop-account-notify-list">
                {accountList.map((acc) => {
                  const notifyOn = !mutedSet.has(acc.id);
                  return (
                    <div key={acc.id} className="desktop-account-notify-row">
                      <Flex align="center" gap={10} style={{ minWidth: 0 }}>
                        <span
                          className="desktop-account-dot"
                          style={{ background: acc.color ?? colorFor(acc.id) }}
                        />
                        <div style={{ minWidth: 0 }}>
                          <Flex align="center" gap={6}>
                            <Typography.Text strong ellipsis>
                              {acc.name}
                            </Typography.Text>
                            {acc.status === 'error' && (
                              <Tag color="error" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                                {zh ? '连接异常' : 'Error'}
                              </Tag>
                            )}
                            {!acc.enabled && (
                              <Tag style={{ marginInlineEnd: 0, fontSize: 11 }}>
                                {zh ? '已停用' : 'Disabled'}
                              </Tag>
                            )}
                          </Flex>
                          <Typography.Text
                            type="secondary"
                            ellipsis
                            style={{ fontSize: 12, display: 'block' }}
                          >
                            {acc.email}
                          </Typography.Text>
                        </div>
                      </Flex>
                      <Switch
                        size="small"
                        checked={notifyOn}
                        disabled={!n.enabled}
                        onChange={(checked) => toggleAccountNotify(acc.id, checked)}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Recent captured verification codes */}
          <div style={{ marginTop: 14 }}>
            <Typography.Text strong style={{ fontSize: 13, display: 'block', marginBottom: 8 }}>
              {zh ? '最近捕获的验证码' : 'Recent Verification Codes'}
            </Typography.Text>
            {desktopState.recentCodes.length === 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                {zh ? '暂无最近收到的验证码。' : 'No recent verification codes captured.'}
              </Typography.Text>
            ) : (
              desktopState.recentCodes.map((c) => (
                <div key={`${c.messageId}-${c.code}`} className="desktop-otp-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="desktop-otp-code">{c.code}</div>
                    <Typography.Text
                      type="secondary"
                      ellipsis
                      style={{ fontSize: 12, display: 'block' }}
                    >
                      {c.from} · {c.subject}
                    </Typography.Text>
                  </div>
                  <Button
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={async () => {
                      await desktopApi.copyText(c.code);
                      message.success(zh ? `已复制验证码 ${c.code}` : `Copied ${c.code}`);
                    }}
                  >
                    {zh ? '复制' : 'Copy'}
                  </Button>
                </div>
              ))
            )}
          </div>
        </section>

        {/* 4. Collaboration & Anomaly Events */}
        <section className="desktop-settings-section">
          <Typography.Text strong style={{ fontSize: 15, display: 'block', marginBottom: 8 }}>
            {zh ? '协同与异常事件提醒' : 'Collaboration & System Alerts'}
          </Typography.Text>
          <div className="setting-rows">
            <SettingRow
              title={zh ? 'AI Agent 待审批发信提醒' : 'AI Agent Pending Approval Alerts'}
              desc={
                zh
                  ? 'Agent 提交待审批发信草稿时优先弹窗提醒，点击直达待审批发件箱。'
                  : 'High-priority alert when an agent submits a draft awaiting your approval.'
              }
            >
              <Switch
                checked={n.pendingApproval}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ pendingApproval: v })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '邮件发送失败提醒' : 'Failed Send Alerts'}
              desc={
                zh
                  ? '外发邮件投递失败时即时提醒，点击直达发件箱「发送失败」列表。'
                  : 'Alerts when an outgoing draft fails to send, jumping to Failed Outbox.'
              }
            >
              <Switch
                checked={n.draftFailed}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ draftFailed: v })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '跟进提醒到期未回复' : 'Follow-up Due Alerts'}
              desc={
                zh
                  ? '发出的重要邮件到期尚未收到对方回复时提醒，点击直达「等回复」会话。'
                  : 'Alerts when a follow-up reminder becomes due with no reply yet.'
              }
            >
              <Switch
                checked={n.followupDue}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ followupDue: v })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '邮箱账户连接异常' : 'Mailbox Connection Error Alerts'}
              desc={
                zh
                  ? '当某个邮箱同步或认证报错时通知一次（恢复正常前不重复轰炸），点击直达邮箱账户设置。'
                  : 'Notifies once when a mailbox enters error state until it recovers.'
              }
            >
              <Switch
                checked={n.accountError}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ accountError: v })}
              />
            </SettingRow>
          </div>
        </section>

        {/* 5. Recent Local Desktop Notification History */}
        <section className="desktop-settings-section">
          <div className="desktop-settings-section-title">
            <Flex align="center" gap={8}>
              <BellOutlined style={{ color: 'var(--ant-color-primary)' }} />
              <Typography.Text strong style={{ fontSize: 15 }}>
                {zh ? '本机最近桌面通知记录' : 'Recent Desktop Notifications'}
              </Typography.Text>
              <Tag style={{ marginInlineEnd: 0 }}>
                {desktopState.recentNotifications.length} / 30
              </Tag>
            </Flex>
            <Button
              size="small"
              icon={<ClearOutlined />}
              disabled={desktopState.recentNotifications.length === 0}
              loading={clearingHistory}
              onClick={() => void handleClearRecent()}
            >
              {zh ? '清空记录' : 'Clear'}
            </Button>
          </div>

          {desktopState.recentNotifications.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                zh
                  ? '当前会话暂无桌面通知记录，可点击右上角「发送测试通知」立即体验。'
                  : 'No desktop notifications recorded in this session yet.'
              }
            />
          ) : (
            <div className="desktop-recent-notifs">
              {desktopState.recentNotifications.map((item) => {
                const meta = KIND_META[item.kind] ?? KIND_META.newMail;
                const ts = dayjs(item.receivedAtMs);
                const targetRoute =
                  item.route ||
                  (item.threadId
                    ? `/mail?view=all&thread=${encodeURIComponent(item.threadId)}`
                    : null);
                return (
                  <div key={item.id} className="desktop-recent-notif-row">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Flex align="center" gap={6} wrap="wrap" style={{ marginBottom: 2 }}>
                        <Tag color={meta.color} style={{ marginInlineEnd: 0, fontSize: 11 }}>
                          {zh ? meta.zh : meta.en}
                        </Tag>
                        {item.silenced && (
                          <Tag style={{ marginInlineEnd: 0, fontSize: 11 }}>
                            {zh ? '已静音' : 'Silenced'}
                          </Tag>
                        )}
                        {item.attribution && (
                          <Typography.Text
                            type="secondary"
                            ellipsis
                            style={{ fontSize: 12, maxWidth: 260 }}
                          >
                            {item.attribution}
                          </Typography.Text>
                        )}
                        <Tooltip title={ts.format('YYYY-MM-DD HH:mm:ss')}>
                          <Typography.Text
                            type="secondary"
                            style={{ fontSize: 11.5, marginLeft: 'auto' }}
                          >
                            {ts.format('HH:mm:ss')}
                          </Typography.Text>
                        </Tooltip>
                      </Flex>
                      <Typography.Text strong ellipsis style={{ display: 'block', fontSize: 13 }}>
                        {item.title}
                      </Typography.Text>
                      {item.body && (
                        <Typography.Text
                          type="secondary"
                          ellipsis
                          style={{ display: 'block', fontSize: 12 }}
                        >
                          {item.body.replace(/\n+/g, ' · ')}
                        </Typography.Text>
                      )}
                    </div>
                    <Space size={6} style={{ flex: 'none' }}>
                      {item.otpCode && (
                        <Button
                          size="small"
                          icon={<CopyOutlined />}
                          onClick={async () => {
                            await desktopApi.copyText(item.otpCode!);
                            message.success(
                              zh ? `已复制验证码 ${item.otpCode}` : `Copied ${item.otpCode}`,
                            );
                          }}
                        >
                          {zh ? '复制验证码' : 'Copy OTP'}
                        </Button>
                      )}
                      {targetRoute && (
                        <Button
                          size="small"
                          icon={<EyeOutlined />}
                          onClick={() => navigate(targetRoute)}
                        >
                          {zh ? '查看' : 'View'}
                        </Button>
                      )}
                    </Space>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </SettingsPage>
  );
}
