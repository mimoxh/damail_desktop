import {
  BugOutlined,
  CheckCircleOutlined,
  CopyOutlined,
  GithubOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Flex,
  Input,
  Segmented,
  Space,
  Switch,
  Tag,
  Typography,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { SettingRow, SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { desktopApi } from '../desktop-api';
import type { CloseBehavior, DesktopState, DesktopUpdateInfo } from '../types';

interface DesktopSettingsPageProps {
  desktopState: DesktopState;
  onRefreshDesktopState: () => Promise<void>;
}

/**
 * Dedicated Settings -> Desktop Settings (`/settings/desktop`) page:
 * - Window & Startup (close behavior, Windows autostart, start minimized to tray)
 * - System Notifications & Productivity (global hotkey with rollback, WinRT alerts, DND, OTP auto-copy & quick-copy list)
 * - Desktop client version, community derivative MIT attribution, update check & issue feedback
 */
export function DesktopSettingsPage({
  desktopState,
  onRefreshDesktopState,
}: DesktopSettingsPageProps) {
  const { message } = App.useApp();
  const [params] = useSearchParams();
  const aboutRef = useRef<HTMLDivElement>(null);
  const zh = useLocale() === 'zh-CN';

  const [shortcutEnabled, setShortcutEnabled] = useState(desktopState.config.shortcuts.enabled);
  const [shortcutKey, setShortcutKey] = useState(desktopState.config.shortcuts.toggleWindow);
  const [savingShortcut, setSavingShortcut] = useState(false);

  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<DesktopUpdateInfo | null>(null);

  useEffect(() => {
    setShortcutEnabled(desktopState.config.shortcuts.enabled);
    setShortcutKey(desktopState.config.shortcuts.toggleWindow);
  }, [desktopState.config.shortcuts.enabled, desktopState.config.shortcuts.toggleWindow]);

  useEffect(() => {
    if (params.get('section') === 'about') {
      aboutRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [params]);

  const handlePatchSettings = async (patch: Parameters<typeof desktopApi.updateSettings>[0]) => {
    try {
      await desktopApi.updateSettings(patch);
      await onRefreshDesktopState();
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleAutostart = async (checked: boolean) => {
    try {
      await desktopApi.setAutostart(checked);
      await onRefreshDesktopState();
      message.success(
        checked
          ? zh
            ? '已开启 Windows 开机自启'
            : 'Windows autostart enabled'
          : zh
            ? '已关闭 Windows 开机自启'
            : 'Windows autostart disabled',
      );
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleApplyShortcut = async () => {
    setSavingShortcut(true);
    try {
      await desktopApi.registerShortcut(shortcutEnabled, shortcutKey);
      await onRefreshDesktopState();
      message.success(
        shortcutEnabled
          ? zh
            ? `全局快捷键已生效：${shortcutKey}`
            : `Shortcut updated: ${shortcutKey}`
          : zh
            ? '已关闭全局快捷键'
            : 'Global shortcut disabled',
      );
    } catch (e) {
      await onRefreshDesktopState();
      message.error(String(e));
    } finally {
      setSavingShortcut(false);
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    try {
      const info = await desktopApi.checkUpdates();
      setUpdateInfo(info);
    } catch (e) {
      message.error(String(e));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const n = desktopState.config.notifications;

  return (
    <SettingsPage
      title={zh ? '桌面设置' : 'Desktop Settings'}
      description={
        zh
          ? '配置 Windows 窗口与开机启动、原生通知与验证码助手、全局快捷键及桌面客户端更新。'
          : 'Configure Windows window & startup behavior, native notifications, OTP helper, global hotkey, and desktop updates.'
      }
    >
      <div className="desktop-settings-wrap">
        {/* 1. Window & Startup */}
        <section className="desktop-settings-section">
          <Typography.Text strong style={{ fontSize: 15, display: 'block', marginBottom: 8 }}>
            {zh ? '窗口与启动' : 'Window & Startup'}
          </Typography.Text>
          <div className="setting-rows">
            <SettingRow
              title={zh ? 'Windows 开机自动启动' : 'Launch at Windows Startup'}
              desc={zh ? '登录 Windows 时自动拉起 DaMail Desktop。' : 'Automatically launch DaMail Desktop at sign-in.'}
            >
              <Switch checked={desktopState.autostartActual} onChange={(c) => void handleAutostart(c)} />
            </SettingRow>

            <SettingRow
              title={zh ? '启动时静默最小化到托盘' : 'Start Minimized to Tray'}
              desc={
                zh
                  ? '随系统自启时不弹出主窗口，直接在后台静默连接并驻留托盘。'
                  : 'Stay hidden in the system tray when started automatically at sign-in.'
              }
            >
              <Switch
                checked={desktopState.config.startMinimized}
                onChange={(c) => void handlePatchSettings({ startMinimized: c })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '关闭主窗口行为' : 'Close Main Window Behavior'}
              desc={
                zh
                  ? '默认最小化到 Windows 系统托盘常驻，持续接收新邮件与待审批提醒。'
                  : 'Keep running in the Windows system tray to receive mail & approval alerts.'
              }
            >
              <Segmented<CloseBehavior>
                value={desktopState.config.closeBehavior}
                onChange={(val) => void handlePatchSettings({ closeBehavior: val })}
                options={[
                  { value: 'minimizeToTray', label: zh ? '最小化到托盘' : 'Minimize to Tray' },
                  { value: 'exit', label: zh ? '直接退出' : 'Exit App' },
                ]}
              />
            </SettingRow>
          </div>
        </section>

        {/* 2. System Notifications & Productivity */}
        <section className="desktop-settings-section">
          <Typography.Text strong style={{ fontSize: 15, display: 'block', marginBottom: 8 }}>
            {zh ? '系统通知与效率' : 'Notifications & Productivity'}
          </Typography.Text>
          <div className="setting-rows">
            <SettingRow
              title={zh ? '启用 Windows 原生通知' : 'Enable Native Notifications'}
              desc={zh ? '首次启动或切换节点仅建立基线游标，绝不批量弹出历史未读。' : 'Seeds baseline on startup or server switch to avoid initial floods.'}
            >
              <Switch
                checked={n.enabled}
                onChange={(v) => void handlePatchSettings({ notifications: { ...n, enabled: v } })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '免打扰模式（DND）' : 'Do Not Disturb'}
              desc={zh ? '暂停桌面弹窗与自动复制剪贴板，同时保持未读角标实时同步。' : 'Pauses toast popups and auto-copy while keeping badge counts updated.'}
            >
              <Switch
                checked={n.doNotDisturb}
                onChange={(v) => void handlePatchSettings({ notifications: { ...n, doNotDisturb: v } })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '新邮件提醒' : 'New Mail Alerts'}
              desc={zh ? '点击系统通知可直接定位到对应邮件会话。' : 'Click a toast notification to jump directly to the thread.'}
            >
              <Switch
                checked={n.newMail}
                onChange={(v) => void handlePatchSettings({ notifications: { ...n, newMail: v } })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? 'AI Agent 待审批发信强提醒' : 'AI Agent Pending Approval Alerts'}
              desc={zh ? '“哒咩”安全门禁触发时优先提醒，点击直达待审批发件箱。' : 'High-priority alert when an agent drafts an email awaiting approval.'}
            >
              <Switch
                checked={n.pendingApproval}
                onChange={(v) => void handlePatchSettings({ notifications: { ...n, pendingApproval: v } })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '验证码醒目提醒' : 'Verification Code (OTP) Alerts'}
              desc={zh ? '优先使用 DaMail AI 抽取字段；危险钓鱼邮件自动跳过提取。' : 'Uses DaMail AI codes first; strictly skips dangerous phishing emails.'}
            >
              <Switch
                checked={n.otpAlert}
                onChange={(v) => void handlePatchSettings({ notifications: { ...n, otpAlert: v } })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '收到验证码自动复制到剪贴板' : 'Auto-copy OTP to Clipboard'}
              desc={zh ? '仅在非免打扰且邮件未被判为危险时生效。' : 'Active only when not in DND and email is not flagged dangerous.'}
            >
              <Switch
                checked={n.autoCopyOtp}
                onChange={(v) => void handlePatchSettings({ notifications: { ...n, autoCopyOtp: v } })}
              />
            </SettingRow>

            <SettingRow
              title={zh ? '全局唤起 / 隐藏快捷键' : 'Global Show/Hide Hotkey'}
              desc={
                zh
                  ? '默认 Alt+Shift+M；若与其他程序冲突会自动保留原快捷键并提示。'
                  : 'Default Alt+Shift+M; rolls back automatically if occupied by another app.'
              }
            >
              <Space>
                <Switch checked={shortcutEnabled} onChange={setShortcutEnabled} />
                <Input
                  value={shortcutKey}
                  onChange={(e) => setShortcutKey(e.target.value)}
                  placeholder="Alt+Shift+M"
                  style={{ width: 150 }}
                />
                <Button type="primary" loading={savingShortcut} onClick={() => void handleApplyShortcut()}>
                  {zh ? '应用' : 'Apply'}
                </Button>
              </Space>
            </SettingRow>
          </div>

          {desktopState.shortcutError && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 12 }}
              title={desktopState.shortcutError}
            />
          )}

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
                    <Typography.Text type="secondary" ellipsis style={{ fontSize: 12, display: 'block' }}>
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

        {/* 3. About DaMail Desktop & Community Derivative Compliance */}
        <section ref={aboutRef} className="desktop-settings-section">
          <Flex align="center" justify="space-between" style={{ marginBottom: 10 }}>
            <div>
              <Typography.Text strong style={{ fontSize: 15 }}>
                DaMail Desktop v{desktopState.desktopVersion}
              </Typography.Text>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
                {zh
                  ? '基于 Tauri v2（Rust + Edge WebView2）构建的社区非官方 Windows 桌面衍生客户端。'
                  : 'Unofficial community Windows desktop derivative built with Tauri v2.'}
              </Typography.Paragraph>
            </div>
            <Tag color="blue">{zh ? '社区衍生版' : 'Community Derivative'}</Tag>
          </Flex>

          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 14 }}
            title={
              zh
                ? `独立衍生与上游致谢（${desktopState.desktopRepo}）`
                : `Community Derivative & Upstream Attribution (${desktopState.desktopRepo})`
            }
            description={
              zh
                ? '本桌面客户端基于上游开源项目 gopkg-dev/damail（MIT License，Copyright (c) 2026 Karen）衍生，仅负责 Windows 桌面封装与原生体验增强。桌面端安装、托盘、通知、快捷键或窗口问题请向 mimoxh/damail_desktop 反馈，切勿提交至上游服务端仓库。'
                : 'Derived from gopkg-dev/damail (MIT License, Copyright (c) 2026 Karen). Please report Windows desktop client issues exclusively to mimoxh/damail_desktop/issues rather than the upstream server repository.'
            }
          />

          <Space wrap>
            <Button
              type="primary"
              icon={<SyncOutlined spin={checkingUpdate} />}
              loading={checkingUpdate}
              onClick={() => void handleCheckUpdates()}
            >
              {zh ? '检查桌面版更新' : 'Check Desktop Updates'}
            </Button>
            <Button
              icon={<BugOutlined />}
              onClick={() => void desktopApi.openExternalUrl(desktopState.desktopIssuesUrl)}
            >
              {zh ? '桌面端问题反馈' : 'Report Desktop Issue'}
            </Button>
            <Button
              icon={<GithubOutlined />}
              onClick={() => void desktopApi.openExternalUrl(desktopState.upstreamRepoUrl)}
            >
              {zh ? '致谢上游 gopkg-dev/damail' : 'Upstream gopkg-dev/damail'}
            </Button>
          </Space>

          {updateInfo && (
            <Alert
              style={{ marginTop: 12 }}
              showIcon
              type={updateInfo.error ? 'info' : 'success'}
              icon={!updateInfo.error ? <CheckCircleOutlined /> : undefined}
              title={
                updateInfo.error
                  ? updateInfo.error
                  : updateInfo.hasUpdate
                    ? zh
                      ? `发现桌面端新版本 ${updateInfo.latestVersion}（当前 v${updateInfo.currentVersion}）`
                      : `New desktop version ${updateInfo.latestVersion} available`
                    : zh
                      ? `当前已是最新桌面版本 v${updateInfo.currentVersion}（${updateInfo.repo}）`
                      : `Up to date: v${updateInfo.currentVersion} (${updateInfo.repo})`
              }
              action={
                updateInfo.hasUpdate && updateInfo.releaseUrl ? (
                  <Button
                    size="small"
                    type="primary"
                    onClick={() => void desktopApi.openExternalUrl(updateInfo.releaseUrl!)}
                  >
                    {zh ? '前往下载' : 'Download'}
                  </Button>
                ) : undefined
              }
            />
          )}
        </section>
      </div>
    </SettingsPage>
  );
}
