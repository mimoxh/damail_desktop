import { DownOutlined, SendOutlined } from '@ant-design/icons';
import {
  App,
  Button,
  Card,
  Dropdown,
  Flex,
  Segmented,
  Space,
  Switch,
  Tag,
  TimePicker,
  Typography,
} from 'antd';
import dayjs from 'dayjs';
import { useState } from 'react';
import { SettingRow, SettingsPage } from '@web/components/SettingsPage';
import { useAccounts } from '@web/hooks/data';
import { getLocale, useLocale } from '@web/i18n';
import { colorFor } from '@web/lib/format';
import { desktopApi } from '../desktop-api';
import { localizeDesktopError } from '../lib/desktop-errors';
import type { DesktopState, MailFilterMode, NotificationSettings } from '../types';

interface DesktopNotificationsPageProps {
  desktopState: DesktopState;
  onRefreshDesktopState: () => Promise<void>;
}

/**
 * Notifications -> Desktop Notifications (`/notify/desktop`):
 * Aligned 1:1 with upstream SettingsPage / Card / SettingRow layout.
 */
export function DesktopNotificationsPage({
  desktopState,
  onRefreshDesktopState,
}: DesktopNotificationsPageProps) {
  const { message } = App.useApp();
  const zh = useLocale() === 'zh-CN';
  const isMac = desktopState.platform === 'macos';
  const accounts = useAccounts();

  const [sendingTest, setSendingTest] = useState(false);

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
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleSendTest = async (kind: 'verification' | 'newMail') => {
    setSendingTest(true);
    try {
      await desktopApi.sendTestNotification(kind, getLocale());
      await onRefreshDesktopState();
      message.success(
        kind === 'verification'
          ? zh
            ? '已发送测试验证码通知'
            : 'Test verification code notification sent'
          : zh
            ? '已发送测试新邮件通知'
            : 'Test new mail notification sent',
      );
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    } finally {
      setSendingTest(false);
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
        label: zh ? '测试验证码通知' : 'Test Verification Code',
      },
      {
        key: 'newMail',
        label: zh ? '测试新邮件通知' : 'Test New Mail',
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
          ? '当前设备的系统通知、免打扰与提醒范围。'
          : isMac
            ? 'System notifications, quiet hours, and alert filters for this Mac.'
            : 'System notifications, quiet hours, and alert filters for this PC.'
      }
      extra={
        <Space.Compact>
          <Button
            type="primary"
            icon={<SendOutlined />}
            loading={sendingTest}
            onClick={() => void handleSendTest('verification')}
          >
            {zh ? '发送测试通知' : 'Send Test Notification'}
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
      <Flex vertical gap={16} style={{ maxWidth: 880 }}>
        {/* 1. General */}
        <Card
          size="small"
          title={zh ? '常规' : 'General'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow title={zh ? '启用桌面通知' : 'Enable Desktop Notifications'}>
              <Switch
                checked={n.enabled}
                onChange={(v) => void patchNotifications({ enabled: v })}
              />
            </SettingRow>

            <SettingRow title={zh ? '通知提示音' : 'Notification Sound'}>
              <Switch
                checked={n.soundEnabled}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ soundEnabled: v })}
              />
            </SettingRow>

            <SettingRow
              title={
                isMac
                  ? zh
                    ? '程序坞未读角标'
                    : 'Dock Unread Badge'
                  : zh
                    ? '任务栏未读角标'
                    : 'Taskbar Unread Badge'
              }
            >
              <Switch
                checked={n.taskbarBadge}
                onChange={(v) => void patchNotifications({ taskbarBadge: v })}
              />
            </SettingRow>
          </div>
        </Card>

        {/* 2. Do Not Disturb */}
        <Card
          size="small"
          title={zh ? '免打扰' : 'Do Not Disturb'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow
              title={zh ? '免打扰' : 'Do Not Disturb'}
              desc={
                zh
                  ? '暂停弹窗、提示音与自动复制验证码。'
                  : 'Pause popups, sounds, and auto-copied codes.'
              }
            >
              <Switch
                checked={n.doNotDisturb}
                onChange={(v) => void patchNotifications({ doNotDisturb: v })}
              />
            </SettingRow>

            <SettingRow title={zh ? '定时免打扰' : 'Scheduled Quiet Hours'}>
              <Flex align="center" gap={10} wrap>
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
        </Card>

        {/* 3. Mail & Verification Codes */}
        <Card
          size="small"
          title={zh ? '邮件与验证码' : 'Mail & Verification Codes'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow
              title={zh ? '新邮件提醒范围' : 'New Mail Alerts'}
              desc={
                zh
                  ? '选「仅重要邮件」时，验证码仍会正常提醒。'
                  : 'Verification codes still notify when set to Important Only.'
              }
            >
              <Segmented<MailFilterMode>
                value={n.mailFilterMode === 'importantOnly' ? 'importantOnly' : 'all'}
                disabled={!n.enabled}
                onChange={(val) => void patchNotifications({ mailFilterMode: val })}
                options={[
                  { value: 'all', label: zh ? '全部新邮件' : 'All New Mail' },
                  { value: 'importantOnly', label: zh ? '仅重要邮件' : 'Important Only' },
                ]}
              />
            </SettingRow>

            <SettingRow title={zh ? '验证码提醒' : 'Verification Code Alerts'}>
              <Switch
                checked={n.otpAlert}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ otpAlert: v })}
              />
            </SettingRow>

            <SettingRow title={zh ? '自动复制验证码' : 'Auto-copy Verification Codes'}>
              <Switch
                checked={n.autoCopyOtp}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ autoCopyOtp: v })}
              />
            </SettingRow>
          </div>
        </Card>

        {/* 4. Per-Mailbox Alerts */}
        <Card
          size="small"
          title={zh ? '邮箱开关' : 'Per-Mailbox Alerts'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          {accountList.length === 0 ? (
            <div className="desktop-empty-row">
              {zh ? '暂未添加邮箱账户' : 'No mailboxes added yet'}
            </div>
          ) : (
            <div className="setting-rows">
              {accountList.map((acc) => {
                const notifyOn = !mutedSet.has(acc.id);
                return (
                  <SettingRow
                    key={acc.id}
                    title={
                      <Flex align="center" gap={8} wrap>
                        <span
                          className="desktop-account-dot"
                          style={{ background: acc.color ?? colorFor(acc.id) }}
                        />
                        <span>{acc.name}</span>
                        {acc.status === 'error' && (
                          <Tag color="error" style={{ marginInlineEnd: 0 }}>
                            {zh ? '连接异常' : 'Error'}
                          </Tag>
                        )}
                        {!acc.enabled && (
                          <Tag style={{ marginInlineEnd: 0 }}>
                            {zh ? '已停用' : 'Disabled'}
                          </Tag>
                        )}
                      </Flex>
                    }
                    desc={acc.email}
                  >
                    <Switch
                      checked={notifyOn}
                      disabled={!n.enabled}
                      onChange={(checked) => toggleAccountNotify(acc.id, checked)}
                    />
                  </SettingRow>
                );
              })}
            </div>
          )}
        </Card>

        {/* 5. Event Alerts */}
        <Card
          size="small"
          title={zh ? '事件提醒' : 'Event Alerts'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow title={zh ? '待审批发信' : 'Pending Agent Drafts'}>
              <Switch
                checked={n.pendingApproval}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ pendingApproval: v })}
              />
            </SettingRow>

            <SettingRow title={zh ? '邮件发送失败' : 'Failed Outgoing Mail'}>
              <Switch
                checked={n.draftFailed}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ draftFailed: v })}
              />
            </SettingRow>

            <SettingRow title={zh ? '跟进提醒到期' : 'Follow-up Reminders Due'}>
              <Switch
                checked={n.followupDue}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ followupDue: v })}
              />
            </SettingRow>

            <SettingRow title={zh ? '邮箱连接异常' : 'Mailbox Connection Errors'}>
              <Switch
                checked={n.accountError}
                disabled={!n.enabled}
                onChange={(v) => void patchNotifications({ accountError: v })}
              />
            </SettingRow>
          </div>
        </Card>
      </Flex>
    </SettingsPage>
  );
}
