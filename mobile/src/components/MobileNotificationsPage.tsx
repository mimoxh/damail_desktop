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
import { mobileApi } from '../mobile-api';
import { localizeMobileError } from '../lib/mobile-errors';
import type { MailFilterMode, MobileState, NotificationSettings } from '../types';

interface MobileNotificationsPageProps {
  mobileState: MobileState;
  onRefreshState: () => Promise<void>;
}

export function MobileNotificationsPage({
  mobileState,
  onRefreshState,
}: MobileNotificationsPageProps) {
  const { message } = App.useApp();
  const zh = useLocale() === 'zh-CN';
  const accounts = useAccounts();
  const [sendingTest, setSendingTest] = useState(false);

  const n = mobileState.config.notifications;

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
      await mobileApi.updateSettings({ notifications: next });
      await onRefreshState();
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    }
  };

  const handleSendTest = async (kind: 'verification' | 'newMail' | 'pendingApproval') => {
    setSendingTest(true);
    try {
      await mobileApi.sendTestNotification(kind, getLocale());
      await onRefreshState();
      message.success(
        kind === 'verification'
          ? zh
            ? '已发送测试验证码通知'
            : 'Test verification code notification sent'
          : kind === 'pendingApproval'
            ? zh
              ? '已发送测试待审批通知'
              : 'Test pending approval notification sent'
            : zh
              ? '已发送测试新邮件通知'
              : 'Test new mail notification sent',
      );
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    } finally {
      setSendingTest(false);
    }
  };

  const toggleAccountNotify = (accountId: number, notifyEnabled: boolean) => {
    const current = new Set(n.mutedAccountIds);
    if (notifyEnabled) current.delete(accountId);
    else current.add(accountId);
    void patchNotifications({
      mutedAccountIds: Array.from(current).sort((a, b) => a - b),
    });
  };

  const mutedSet = new Set(n.mutedAccountIds);
  const accountList = accounts.data ?? [];

  const testMenu = {
    items: [
      { key: 'verification', label: zh ? '测试验证码通知' : 'Test Verification Code' },
      { key: 'newMail', label: zh ? '测试新邮件通知' : 'Test New Mail' },
      { key: 'pendingApproval', label: zh ? '测试待审批通知' : 'Test Pending Approval' },
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === 'newMail' || key === 'pendingApproval' || key === 'verification') {
        void handleSendTest(key);
      }
    },
  };

  return (
    <SettingsPage
      title={zh ? '通知设置' : 'Notifications'}
      description={
        zh
          ? '本设备的系统通知、免打扰时段与提醒范围。'
          : 'Device notifications, quiet hours, and alert filters.'
      }
      extra={
        <Space.Compact>
          <Button
            type="primary"
            icon={<SendOutlined />}
            loading={sendingTest}
            onClick={() => void handleSendTest('verification')}
          >
            {zh ? '测试通知' : 'Test Alert'}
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
        <Card
          size="small"
          title={zh ? '常规' : 'General'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow title={zh ? '启用系统通知' : 'Enable Notifications'}>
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
          </div>
        </Card>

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
                  ? '暂停弹窗提醒、提示音与自动复制验证码。'
                  : 'Pause alerts, sounds, and auto-copied codes.'
              }
            >
              <Switch
                checked={n.doNotDisturb}
                onChange={(v) => void patchNotifications({ doNotDisturb: v })}
              />
            </SettingRow>

            <SettingRow title={zh ? '定时免打扰' : 'Scheduled Quiet Hours'}>
              <Flex align="center" gap={8} wrap>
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
                  style={{ width: 92 }}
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
                  style={{ width: 92 }}
                  onChange={(val) => {
                    if (val) void patchNotifications({ quietHoursEnd: val.format('HH:mm') });
                  }}
                />
              </Flex>
            </SettingRow>
          </div>
        </Card>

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
                  { value: 'all', label: zh ? '全部新邮件' : 'All Mail' },
                  { value: 'importantOnly', label: zh ? '仅重要邮件' : 'Important' },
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

        <Card
          size="small"
          title={zh ? '邮箱开关' : 'Per-Mailbox Alerts'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          {accountList.length === 0 ? (
            <div className="mobile-empty-row">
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
                          className="mobile-account-dot"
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

        <Card
          size="small"
          title={zh ? '事件提醒' : 'Event Alerts'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow title={zh ? '待审批发信' : 'Pending Approvals'}>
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
