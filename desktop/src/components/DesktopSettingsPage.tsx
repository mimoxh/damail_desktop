import {
  BellOutlined,
  BugOutlined,
  CheckCircleOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Card,
  Flex,
  Input,
  Segmented,
  Space,
  Switch,
  Tag,
  Typography,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { SettingRow, SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { desktopApi } from '../desktop-api';
import { DESKTOP_ROUTES } from '../desktop-nav';
import { APP_COMMIT } from '../lib/about-desktop';
import { localizeDesktopError } from '../lib/desktop-errors';
import type { CloseBehavior, DesktopState, DesktopUpdateInfo } from '../types';

const DEFAULT_SHORTCUT = 'Alt+Shift+M';
const DEFAULT_MAC_SHORTCUT = 'CommandOrControl+Shift+M';

interface DesktopSettingsPageProps {
  desktopState: DesktopState;
  onRefreshDesktopState: () => Promise<void>;
}

/**
 * Settings -> Desktop Settings (`/settings/desktop`):
 * Aligned 1:1 with upstream SettingsPage / Card / SettingRow / AboutPage layout.
 */
export function DesktopSettingsPage({
  desktopState,
  onRefreshDesktopState,
}: DesktopSettingsPageProps) {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const aboutRef = useRef<HTMLDivElement>(null);
  const zh = useLocale() === 'zh-CN';
  const isMac = desktopState.platform === 'macos';
  const defaultShortcut = isMac ? DEFAULT_MAC_SHORTCUT : DEFAULT_SHORTCUT;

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
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleAutostart = async (checked: boolean) => {
    try {
      await desktopApi.setAutostart(checked);
      await onRefreshDesktopState();
      message.success(
        checked
          ? zh
            ? '已开启开机自动启动'
            : 'Launch at startup enabled'
          : zh
            ? '已关闭开机自动启动'
            : 'Launch at startup disabled',
      );
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleApplyShortcut = async (nextEnabled = shortcutEnabled, nextKey = shortcutKey) => {
    setSavingShortcut(true);
    try {
      await desktopApi.registerShortcut(nextEnabled, nextKey);
      await onRefreshDesktopState();
      message.success(
        nextEnabled
          ? zh
            ? `快捷键已生效：${nextKey}`
            : `Shortcut updated: ${nextKey}`
          : zh
            ? '已关闭全局快捷键'
            : 'Global shortcut disabled',
      );
    } catch (e) {
      await onRefreshDesktopState();
      message.error(localizeDesktopError(e, zh));
    } finally {
      setSavingShortcut(false);
    }
  };

  const handleResetShortcut = async () => {
    setShortcutKey(defaultShortcut);
    await handleApplyShortcut(shortcutEnabled, defaultShortcut);
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    try {
      const info = await desktopApi.checkUpdates();
      setUpdateInfo(info);
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const n = desktopState.config.notifications;
  const shortcutDirty =
    shortcutEnabled !== desktopState.config.shortcuts.enabled ||
    shortcutKey !== desktopState.config.shortcuts.toggleWindow;

  return (
    <SettingsPage
      title={zh ? '桌面设置' : 'Desktop Settings'}
      description={
        zh
          ? '开机启动、窗口行为、快捷键与版本更新。'
          : 'Startup, window behavior, shortcut, and updates.'
      }
    >
      <Flex vertical gap={16} style={{ maxWidth: 880 }}>
        {/* 1. Window & Startup */}
        <Card
          size="small"
          title={zh ? '窗口与启动' : 'Window & Startup'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow title={zh ? '开机自动启动' : 'Launch at Startup'}>
              <Switch checked={desktopState.autostartActual} onChange={(c) => void handleAutostart(c)} />
            </SettingRow>

            <SettingRow
              title={
                isMac
                  ? zh
                    ? '开机启动时隐藏到菜单栏'
                    : 'Start Hidden in Menu Bar'
                  : zh
                    ? '开机启动时隐藏到托盘'
                    : 'Start Hidden in Tray'
              }
            >
              <Switch
                checked={desktopState.config.startMinimized}
                onChange={(c) => void handlePatchSettings({ startMinimized: c })}
              />
            </SettingRow>

            <SettingRow title={zh ? '关闭主窗口时' : 'When Closing Window'}>
              <Segmented<CloseBehavior>
                value={desktopState.config.closeBehavior}
                onChange={(val) => void handlePatchSettings({ closeBehavior: val })}
                options={[
                  {
                    value: 'minimizeToTray',
                    label: isMac
                      ? zh
                        ? '隐藏到菜单栏'
                        : 'Hide to Menu Bar'
                      : zh
                        ? '最小化到托盘'
                        : 'Minimize to Tray',
                  },
                  { value: 'exit', label: zh ? '直接退出' : 'Quit' },
                ]}
              />
            </SettingRow>
          </div>
        </Card>

        {/* 2. Shortcuts & Notifications */}
        <Card
          size="small"
          title={zh ? '快捷与通知' : 'Shortcuts & Notifications'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow
              title={zh ? '全局快捷键' : 'Global Shortcut'}
              desc={
                zh
                  ? '在任意窗口快速呼出或隐藏 DaMail。'
                  : 'Show or hide DaMail from anywhere.'
              }
            >
              <Flex vertical gap={8} align="flex-start">
                <Space wrap>
                  <Switch checked={shortcutEnabled} onChange={setShortcutEnabled} />
                  <Input
                    value={shortcutKey}
                    onChange={(e) => setShortcutKey(e.target.value)}
                    placeholder={isMac ? '⌘+Shift+M (CommandOrControl+Shift+M)' : defaultShortcut}
                    style={{ width: isMac ? 210 : 150 }}
                  />
                  <Button
                    type={shortcutDirty ? 'primary' : 'default'}
                    disabled={savingShortcut || (!shortcutDirty && !desktopState.shortcutError)}
                    loading={savingShortcut}
                    onClick={() => void handleApplyShortcut()}
                  >
                    {zh ? '应用' : 'Apply'}
                  </Button>
                  <Button
                    disabled={savingShortcut || shortcutKey === defaultShortcut}
                    onClick={() => void handleResetShortcut()}
                  >
                    {zh ? '恢复默认' : 'Reset'}
                  </Button>
                </Space>
                {desktopState.shortcutError && (
                  <Alert
                    type="warning"
                    showIcon
                    title={localizeDesktopError(desktopState.shortcutError, zh)}
                  />
                )}
              </Flex>
            </SettingRow>

            <SettingRow title={zh ? '桌面通知' : 'Desktop Notifications'}>
              <Flex align="center" justify="space-between" gap={12} wrap>
                <Flex align="center" gap={6} wrap>
                  {!n.enabled ? (
                    <Tag style={{ marginInlineEnd: 0 }}>{zh ? '已关闭' : 'Off'}</Tag>
                  ) : n.doNotDisturb ? (
                    <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                      {zh ? '免打扰中' : 'Do Not Disturb'}
                    </Tag>
                  ) : (
                    <Tag color="success" style={{ marginInlineEnd: 0 }}>
                      {zh ? '已开启' : 'Enabled'}
                    </Tag>
                  )}
                  {n.enabled && n.quietHoursEnabled && (
                    <Tag style={{ marginInlineEnd: 0 }}>
                      {`${n.quietHoursStart}–${n.quietHoursEnd}`}
                    </Tag>
                  )}
                </Flex>
                <Button
                  icon={<BellOutlined />}
                  onClick={() => navigate(DESKTOP_ROUTES.notifications)}
                >
                  {zh ? '前往设置' : 'Configure'}
                </Button>
              </Flex>
            </SettingRow>
          </div>
        </Card>

        {/* 3. About Desktop */}
        <div ref={aboutRef}>
          <Card size="small" title={zh ? '关于桌面版' : 'About Desktop'}>
            <Flex align="center" justify="space-between" gap={12} wrap>
              <Flex align="center" gap={8} wrap>
                <Typography.Text strong style={{ fontSize: 15 }}>
                  DaMail Desktop
                </Typography.Text>
                <Tag style={{ marginInlineEnd: 0 }}>v{desktopState.desktopVersion}</Tag>
                {APP_COMMIT && <Tag style={{ marginInlineEnd: 0 }}>{APP_COMMIT}</Tag>}
              </Flex>
              <Space wrap>
                <Button
                  icon={<SyncOutlined spin={checkingUpdate} />}
                  loading={checkingUpdate}
                  onClick={() => void handleCheckUpdates()}
                >
                  {zh ? '检查更新' : 'Check for Updates'}
                </Button>
                <Button
                  icon={<BugOutlined />}
                  onClick={() => void desktopApi.openExternalUrl(desktopState.desktopIssuesUrl)}
                >
                  {zh ? '问题反馈' : 'Feedback'}
                </Button>
              </Space>
            </Flex>

            {updateInfo && (
              <Flex align="center" justify="space-between" gap={12} wrap className="pref-hint">
                <Flex align="center" gap={8}>
                  {!updateInfo.error && (
                    <CheckCircleOutlined style={{ color: 'var(--ant-color-success)' }} />
                  )}
                  <span>
                    {updateInfo.error
                      ? localizeDesktopError(updateInfo.error, zh)
                      : updateInfo.hasUpdate
                        ? zh
                          ? `发现新版本 ${updateInfo.latestVersion}（当前 v${updateInfo.currentVersion}）`
                          : `New version ${updateInfo.latestVersion} available`
                        : zh
                          ? `当前已是最新版本 v${updateInfo.currentVersion}`
                          : `Up to date: v${updateInfo.currentVersion}`}
                  </span>
                </Flex>
                {updateInfo.hasUpdate && updateInfo.releaseUrl && (
                  <Button
                    type="primary"
                    onClick={() => void desktopApi.openExternalUrl(updateInfo.releaseUrl!)}
                  >
                    {zh ? '前往下载' : 'Download'}
                  </Button>
                )}
              </Flex>
            )}
          </Card>
        </div>

        <p className="about-foot" style={{ marginTop: 0 }}>
          {zh
            ? '基于 gopkg-dev/damail（MIT）构建的社区桌面版，桌面端问题请反馈至 mimoxh/damail_desktop。'
            : 'Community desktop edition based on gopkg-dev/damail (MIT). Report desktop issues to mimoxh/damail_desktop.'}
        </p>
      </Flex>
    </SettingsPage>
  );
}
