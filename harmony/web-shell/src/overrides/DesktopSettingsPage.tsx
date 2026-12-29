/**
 * HarmonyOS override of `desktop/src/components/DesktopSettingsPage.tsx`.
 *
 * The unmodified desktop page exposes Windows/macOS-only controls (launch at startup, start hidden
 * in tray, global shortcut capture). HarmonyOS 2in1 deliberately does not ship tray/autostart/global
 * hotkey support, so this override keeps only the applicable sections: desktop notifications,
 * update check and About (with the same SettingsPage layout and copy).
 */
import { BellOutlined, BugOutlined, CheckCircleOutlined, SyncOutlined } from '@ant-design/icons';
import { App, Button, Card, Flex, Space, Tag, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { SettingRow, SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { desktopApi } from '@desktop/desktop-api';
import { DESKTOP_ROUTES } from '@desktop/desktop-nav';
import { APP_COMMIT } from '@desktop/lib/about-desktop';
import { localizeDesktopError } from '@desktop/lib/desktop-errors';
import type { DesktopState, DesktopUpdateInfo } from '@desktop/types';

interface DesktopSettingsPageProps {
  desktopState: DesktopState;
  onRefreshDesktopState: () => Promise<void>;
}

export function DesktopSettingsPage({ desktopState }: DesktopSettingsPageProps) {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const aboutRef = useRef<HTMLDivElement>(null);
  const zh = useLocale() === 'zh-CN';

  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<DesktopUpdateInfo | null>(null);

  useEffect(() => {
    if (params.get('section') === 'about') {
      aboutRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [params]);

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

  return (
    <SettingsPage
      title={zh ? '桌面设置' : 'Desktop Settings'}
      description={
        zh
          ? '通知、版本更新与关于（鸿蒙 2in1 不提供托盘常驻、开机自启与全局快捷键）。'
          : 'Notifications, updates and about (tray, autostart and global hotkeys are not available on HarmonyOS 2in1).'
      }
    >
      <Flex vertical gap={16} style={{ maxWidth: 880 }}>
        {/* 1. Notifications */}
        <Card
          size="small"
          title={zh ? '快捷与通知' : 'Notifications'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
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
                <Button icon={<BellOutlined />} onClick={() => navigate(DESKTOP_ROUTES.notifications)}>
                  {zh ? '前往设置' : 'Configure'}
                </Button>
              </Flex>
            </SettingRow>
            <SettingRow
              title={zh ? '鸿蒙平台说明' : 'HarmonyOS notes'}
              desc={
                zh
                  ? '当前为鸿蒙客户端：通知在应用前台/进程存活期通过系统通知中心送达；离线 Push 推送与托盘常驻暂未提供。'
                  : 'HarmonyOS client: notifications are delivered while the app is in the foreground or alive in the background; offline Push Kit and tray residency are not provided yet.'
              }
            >
              <Tag style={{ marginInlineEnd: 0 }}>HarmonyOS</Tag>
            </SettingRow>
          </div>
        </Card>

        {/* 2. About */}
        <div ref={aboutRef}>
          <Card size="small" title={zh ? '关于鸿蒙版' : 'About HarmonyOS Edition'}>
            <Flex align="center" justify="space-between" gap={12} wrap>
              <Flex align="center" gap={8} wrap>
                <Typography.Text strong style={{ fontSize: 15 }}>
                  DaMail HarmonyOS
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
            ? '基于 gopkg-dev/damail（MIT）构建的社区鸿蒙客户端，复用 mobile/src 与 desktop/src 界面。'
            : 'Community HarmonyOS client based on gopkg-dev/damail (MIT), reusing the mobile/src and desktop/src UIs.'}
        </p>
      </Flex>
    </SettingsPage>
  );
}
