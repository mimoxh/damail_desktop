import {
  ApiOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DisconnectOutlined,
  EditOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  ImportOutlined,
  KeyOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App,
  Badge,
  Button,
  Card,
  Drawer,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Space,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { SettingRow, SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import {
  isInsecureRemoteHttpUrl,
  SERVER_URL_PLACEHOLDER,
  validateServerUrlInput,
} from '../bridge-helpers';
import { clearNonAuthQueries } from '../cache-helpers';
import { desktopApi } from '../desktop-api';
import { formatProfileLastStatus, localizeDesktopError } from '../lib/desktop-errors';
import {
  formatBytes,
  formatStandaloneStatusLabel,
  isStandaloneBusy,
  validateMasterKeyInput,
  validateStandalonePortInput,
} from '../standalone-helpers';
import type { DesktopState, ServerProbeResult, ServerProfile } from '../types';

interface ServerConnectionPageProps {
  desktopState: DesktopState;
  serverOffline: boolean;
  onRefreshDesktopState: () => Promise<void>;
  onRetrySync: () => Promise<void>;
  onBeforeStandaloneStop?: () => void;
  onStandaloneStopFailed?: () => void;
  onSwitchToAuth: (opts?: { skipAutoStartStandalone?: boolean }) => void;
}

interface ProfileFormValues {
  name: string;
  url: string;
  note?: string;
}

/**
 * Settings -> Server Connection (`/settings/connection`):
 * Aligned 1:1 with upstream SettingsPage / Card / SettingRow layout and button conventions.
 */
export function ServerConnectionPage({
  desktopState,
  serverOffline,
  onRefreshDesktopState,
  onRetrySync,
  onBeforeStandaloneStop,
  onStandaloneStopFailed,
  onSwitchToAuth,
}: ServerConnectionPageProps) {
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const zh = useLocale() === 'zh-CN';

  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<ServerProfile | null>(null);
  const [profileForm] = Form.useForm<ProfileFormValues>();
  const [probingModal, setProbingModal] = useState(false);
  const [modalProbe, setModalProbe] = useState<ServerProbeResult | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  const [testingCurrent, setTestingCurrent] = useState(false);
  const [currentProbe, setCurrentProbe] = useState<ServerProbeResult | null>(null);

  const [portDraft, setPortDraft] = useState<number>(desktopState.config.standalone.port);
  const [standaloneActionBusy, setStandaloneActionBusy] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [engineLogs, setEngineLogs] = useState<string[]>([]);
  const [keyModalOpen, setKeyModalOpen] = useState(false);
  const [exportedKey, setExportedKey] = useState<string | null>(null);
  const [exportingKey, setExportingKey] = useState(false);
  const [importKeyModalOpen, setImportKeyModalOpen] = useState(false);
  const [importKeyInput, setImportKeyInput] = useState('');
  const [importingKey, setImportingKey] = useState(false);

  useEffect(() => {
    setPortDraft(desktopState.config.standalone.port);
  }, [desktopState.config.standalone.port]);

  const standaloneSupported = desktopState.standaloneSupported ?? true;
  const isStandaloneActive = standaloneSupported && desktopState.config.mode === 'standalone';
  const standaloneInfo = desktopState.standalone;
  const standaloneStatus = standaloneInfo.status;
  const standaloneRunning = standaloneSupported && standaloneStatus.state === 'running';
  const standaloneBusy = standaloneSupported && (standaloneActionBusy || isStandaloneBusy(standaloneStatus));

  const profiles = desktopState.config.profiles;
  const activeId = desktopState.config.activeProfileId;
  const activeProfile = !isStandaloneActive ? profiles.find((p) => p.id === activeId) ?? null : null;
  const activeUrl = desktopState.activeServerUrl ?? activeProfile?.url ?? null;
  const activeName = isStandaloneActive
    ? zh
      ? '本机服务'
      : 'Local Service'
    : desktopState.activeProfileName ?? activeProfile?.name ?? activeUrl;

  // Keep online badge synchronized with live offline state and active server switches (m-15)
  useEffect(() => {
    setCurrentProbe(null);
  }, [serverOffline, activeUrl]);

  const refreshEngineLogs = useCallback(async () => {
    try {
      const lines = await desktopApi.standaloneGetLogs();
      setEngineLogs(lines);
    } catch {
      setEngineLogs([]);
    }
  }, []);

  // Auto-refresh logs every 2s while the Logs Drawer is open (m-15)
  useEffect(() => {
    if (!logsOpen) return;
    void refreshEngineLogs();
    const timer = window.setInterval(() => {
      void refreshEngineLogs();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [logsOpen, refreshEngineLogs]);

  const openAddModal = () => {
    setEditingProfile(null);
    setModalProbe(null);
    profileForm.resetFields();
    setProfileModalOpen(true);
  };

  const openEditModal = (p: ServerProfile) => {
    setEditingProfile(p);
    setModalProbe(null);
    profileForm.setFieldsValue({ name: p.name, url: p.url, note: p.note });
    setProfileModalOpen(true);
  };

  const handleTestCurrentServer = async () => {
    if (!activeUrl) return;
    setTestingCurrent(true);
    try {
      const res = isStandaloneActive
        ? await desktopApi.probeStandalone()
        : await desktopApi.probeServer(activeUrl, activeProfile?.id ?? null);
      setCurrentProbe(res);
      if (res.ok) {
        message.success(
          zh ? `连接正常 · 延迟 ${res.latencyMs} ms` : `Connected · ${res.latencyMs} ms`,
        );
        if (serverOffline) {
          void onRetrySync();
        }
      } else {
        message.error(
          res.error
            ? localizeDesktopError(res.error, zh)
            : zh
              ? '无法连接到当前服务'
              : 'Cannot reach active server',
        );
      }
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    } finally {
      setTestingCurrent(false);
    }
  };

  const handleProbeModal = async (overrideUrl?: string) => {
    const raw = overrideUrl ?? String(profileForm.getFieldValue('url') ?? '');
    const checked = validateServerUrlInput(raw, zh);
    if (!checked.ok) {
      message.error(checked.error);
      return;
    }
    setProbingModal(true);
    setModalProbe(null);
    try {
      const res = await desktopApi.probeServer(checked.url, editingProfile?.id ?? null);
      setModalProbe(res);
      if (res.ok) profileForm.setFieldValue('url', res.normalizedUrl);
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    } finally {
      setProbingModal(false);
    }
  };

  const commitSaveProfile = async (values: ProfileFormValues, normalizedUrl: string) => {
    try {
      await desktopApi.saveProfile({
        id: editingProfile?.id ?? null,
        name: values.name.trim(),
        url: normalizedUrl,
        note: values.note?.trim() ?? '',
      });
      await onRefreshDesktopState();
      setProfileModalOpen(false);
      message.success(zh ? '服务器已保存' : 'Server saved');
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleSaveProfile = async (values: ProfileFormValues) => {
    const checked = validateServerUrlInput(values.url, zh);
    if (!checked.ok) {
      message.error(checked.error);
      return;
    }
    if (isInsecureRemoteHttpUrl(checked.url)) {
      const confirmed = await new Promise<boolean>((resolve) => {
        modal.confirm({
          title: zh ? '确认使用未加密连接？' : 'Confirm unencrypted connection?',
          content: zh
            ? '当前地址使用明文 HTTP，登录密码与邮件内容可能在同一网络下被看到。建议优先使用 HTTPS，如仅在可信内网使用可继续保存。'
            : 'This address uses unencrypted HTTP. Your password and mail may be visible on the same network. Use HTTPS when possible, or continue on a trusted network.',
          okText: zh ? '继续保存' : 'Save Anyway',
          cancelText: zh ? '取消' : 'Cancel',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!confirmed) return;
    }
    await commitSaveProfile(values, checked.url);
  };

  const handleSwitchProfile = async (p: ServerProfile) => {
    setSwitchingId(p.id);
    setCurrentProbe(null);
    try {
      const res = await desktopApi.activateServer({
        profileId: p.id,
        name: p.name,
        url: p.url,
        note: p.note,
        stopStandalone: standaloneSupported && isStandaloneActive,
      });
      if (!res.ok) {
        message.error(
          res.error
            ? localizeDesktopError(res.error, zh)
            : zh
              ? '无法连接到该服务器'
              : 'Cannot reach server',
        );
        return;
      }
      await clearNonAuthQueries(qc);
      if (!res.loggedIn) {
        qc.setQueryData(['auth'], { needsSetup: Boolean(res.needsSetup), user: null });
      }
      await onRefreshDesktopState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      message.success(
        zh ? `已切换到 ${p.name}（${res.latencyMs} ms）` : `Switched to ${p.name} (${res.latencyMs} ms)`,
      );
      if (!res.loggedIn) {
        onSwitchToAuth();
      }
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    } finally {
      setSwitchingId(null);
    }
  };

  const handleDeleteProfile = async (id: string) => {
    try {
      const deletingActive = !isStandaloneActive && id === desktopState.config.activeProfileId;
      await desktopApi.deleteProfile(id);
      if (deletingActive) {
        await clearNonAuthQueries(qc);
      }
      await onRefreshDesktopState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      message.success(zh ? '已删除服务器' : 'Server deleted');
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleDisconnect = async (clearSession: boolean) => {
    try {
      await desktopApi.disconnectServer(clearSession);
      await clearNonAuthQueries(qc);
      qc.setQueryData(['auth'], { needsSetup: false, user: null, desktopNoServer: !isStandaloneActive });
      await onRefreshDesktopState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      onSwitchToAuth();
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleActivateStandalone = async () => {
    const checked = validateStandalonePortInput(portDraft, zh);
    if (!checked.ok) {
      message.error(checked.error);
      return;
    }
    setStandaloneActionBusy(true);
    setCurrentProbe(null);
    try {
      const res = await desktopApi.activateStandalone({ port: checked.port, clearSession: false });
      if (!res.ok) {
        message.error(
          res.error
            ? localizeDesktopError(res.error, zh)
            : zh
              ? '无法连接到本机服务'
              : 'Failed to reach local service',
        );
        await onRefreshDesktopState();
        return;
      }
      await clearNonAuthQueries(qc);
      if (!res.loggedIn) {
        qc.setQueryData(['auth'], { needsSetup: Boolean(res.needsSetup), user: null });
      }
      await onRefreshDesktopState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      message.success(
        zh ? `已切换至本机服务（127.0.0.1:${checked.port}）` : `Switched to Local Service (127.0.0.1:${checked.port})`,
      );
      if (!res.loggedIn) {
        onSwitchToAuth();
      }
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
      await onRefreshDesktopState();
    } finally {
      setStandaloneActionBusy(false);
    }
  };

  const handleStandaloneStartOrRestart = async (isRestart: boolean) => {
    const checked = validateStandalonePortInput(portDraft, zh);
    if (!checked.ok) {
      message.error(checked.error);
      return;
    }
    setStandaloneActionBusy(true);
    try {
      if (isRestart) {
        await desktopApi.standaloneRestart(checked.port);
      } else {
        await desktopApi.standaloneStart(checked.port);
      }
      await onRefreshDesktopState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      message.success(
        isRestart
          ? zh
            ? `本机服务已重启（127.0.0.1:${checked.port}）`
            : `Local service restarted on 127.0.0.1:${checked.port}`
          : zh
            ? `本机服务已启动（127.0.0.1:${checked.port}）`
            : `Local service started on 127.0.0.1:${checked.port}`,
      );
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
      await onRefreshDesktopState();
    } finally {
      setStandaloneActionBusy(false);
    }
  };

  const handleStandaloneStop = async () => {
    setStandaloneActionBusy(true);
    if (isStandaloneActive) {
      onBeforeStandaloneStop?.();
    }
    try {
      await desktopApi.standaloneStop();
      if (isStandaloneActive) {
        await clearNonAuthQueries(qc);
        qc.setQueryData(['auth'], { needsSetup: false, user: null, desktopNoServer: true });
      }
      await onRefreshDesktopState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      message.success(zh ? '本机服务已停止' : 'Local service stopped');
      if (isStandaloneActive) {
        onSwitchToAuth({ skipAutoStartStandalone: true });
      }
    } catch (e) {
      if (isStandaloneActive) {
        onStandaloneStopFailed?.();
      }
      message.error(localizeDesktopError(e, zh));
    } finally {
      setStandaloneActionBusy(false);
    }
  };

  const handleSavePort = async () => {
    const checked = validateStandalonePortInput(portDraft, zh);
    if (!checked.ok) {
      message.error(checked.error);
      return;
    }
    try {
      if (standaloneRunning) {
        const confirmed = await new Promise<boolean>((resolve) => {
          modal.confirm({
            title: zh ? '确认更改端口并重启？' : 'Change port and restart?',
            content: zh
              ? `本机服务将重启并切换到端口 ${checked.port}，期间邮箱同步会短暂中断。`
              : `The local service will restart on port ${checked.port}; mailbox sync will pause briefly.`,
            okText: zh ? '保存并重启' : 'Save & Restart',
            cancelText: zh ? '取消' : 'Cancel',
            onOk: () => resolve(true),
            onCancel: () => resolve(false),
          });
        });
        if (!confirmed) return;
        await handleStandaloneStartOrRestart(true);
      } else {
        await desktopApi.standaloneUpdatePort(checked.port);
        await onRefreshDesktopState();
        message.success(zh ? `端口已更新为 ${checked.port}` : `Port saved: ${checked.port}`);
      }
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleOpenLogs = () => {
    setLogsOpen(true);
    void refreshEngineLogs();
  };

  const handleCopyMcpUrl = async () => {
    try {
      await desktopApi.copyText(standaloneInfo.mcpUrl);
      message.success(zh ? `已复制 ${standaloneInfo.mcpUrl}` : `Copied ${standaloneInfo.mcpUrl}`);
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleOpenDataDir = async () => {
    try {
      await desktopApi.standaloneOpenDataDir();
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    }
  };

  const handleRevealMasterKey = async () => {
    setExportingKey(true);
    try {
      const key = await desktopApi.standaloneExportMasterKey();
      setExportedKey(key);
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    } finally {
      setExportingKey(false);
    }
  };

  const openImportKeyModal = () => {
    setImportKeyInput('');
    setImportKeyModalOpen(true);
  };

  const handleImportMasterKey = async () => {
    const checked = validateMasterKeyInput(importKeyInput, zh);
    if (!checked.ok) {
      message.error(checked.error);
      return;
    }
    setImportingKey(true);
    try {
      await desktopApi.standaloneImportMasterKey(checked.key);
      await onRefreshDesktopState();
      setImportKeyModalOpen(false);
      setImportKeyInput('');
      message.success(zh ? '主密钥已导入并保存' : 'Master key imported and saved');
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    } finally {
      setImportingKey(false);
    }
  };

  const liveOnline = !serverOffline && (currentProbe ? currentProbe.ok : true);
  const portDirty = portDraft !== desktopState.config.standalone.port;

  return (
    <SettingsPage
      title={zh ? '服务连接' : 'Server Connection'}
      description={
        standaloneSupported
          ? zh
            ? '连接远程服务器，或直接在本机运行。'
            : 'Connect to a remote server or run locally on this PC.'
          : zh
            ? '管理已保存的远程 DaMail 服务器连接。'
            : 'Manage your saved remote DaMail server connections.'
      }
      extra={
        <Button type="primary" icon={<PlusOutlined />} onClick={openAddModal}>
          {zh ? '添加服务器' : 'Add Server'}
        </Button>
      }
    >
      <Flex vertical gap={16} style={{ maxWidth: 880 }}>
        {standaloneSupported && !standaloneInfo.runtimeAvailable && (
          <Alert
            type="warning"
            showIcon
            title={zh ? '未检测到本机服务组件' : 'Local service runtime missing'}
            description={
              standaloneInfo.runtimeError
                ? localizeDesktopError(standaloneInfo.runtimeError, zh)
                : undefined
            }
          />
        )}

        {standaloneSupported && standaloneStatus.state === 'error' && (
          <Alert
            type="error"
            showIcon
            title={
              standaloneStatus.stage === 'master_key_decrypt_failed'
                ? zh
                  ? '主密钥无法由当前账户解密'
                  : 'Master key cannot be decrypted by this account'
                : zh
                  ? '本机服务异常'
                  : 'Local service error'
            }
            description={localizeDesktopError(standaloneStatus.message, zh)}
            action={
              <Button
                size="small"
                onClick={
                  standaloneStatus.stage === 'master_key_decrypt_failed'
                    ? openImportKeyModal
                    : handleOpenLogs
                }
              >
                {standaloneStatus.stage === 'master_key_decrypt_failed'
                  ? zh
                    ? '导入主密钥'
                    : 'Import Master Key'
                  : zh
                    ? '运行日志'
                    : 'Service Logs'}
              </Button>
            }
          />
        )}

        {/* 1. Current Connection */}
        <Card
          size="small"
          title={zh ? '当前连接' : 'Current Connection'}
          extra={
            activeUrl ? (
              <Tag color={isStandaloneActive ? 'green' : 'blue'} style={{ marginInlineEnd: 0 }}>
                {isStandaloneActive ? (zh ? '本机' : 'Local') : zh ? '远程' : 'Remote'}
              </Tag>
            ) : undefined
          }
          styles={{ body: { paddingBlock: 0 } }}
        >
          {activeUrl ? (
            <div className="desktop-flat-row" style={{ flexWrap: 'wrap' }}>
              <div style={{ minWidth: 220, flex: 1 }}>
                <Flex align="center" gap={8} wrap>
                  <Badge status={liveOnline ? 'success' : 'warning'} />
                  <Typography.Text strong>{activeName}</Typography.Text>
                  <Typography.Text type="secondary" code style={{ fontSize: 12 }}>
                    {activeUrl}
                  </Typography.Text>
                  <Tag color={liveOnline ? 'success' : 'warning'} style={{ marginInlineEnd: 0 }}>
                    {liveOnline ? (zh ? '在线' : 'Online') : zh ? '连接中断' : 'Offline'}
                  </Tag>
                  {currentProbe?.ok ? (
                    <Tag style={{ marginInlineEnd: 0 }}>{`${currentProbe.latencyMs} ms`}</Tag>
                  ) : formatProfileLastStatus(activeProfile?.lastStatus, zh) ? (
                    <Tag style={{ marginInlineEnd: 0 }}>
                      {formatProfileLastStatus(activeProfile?.lastStatus, zh)}
                    </Tag>
                  ) : null}
                </Flex>
                {currentProbe && !currentProbe.ok && currentProbe.error && (
                  <Typography.Text type="danger" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                    {localizeDesktopError(currentProbe.error, zh)}
                  </Typography.Text>
                )}
              </div>

              <Space size={8} wrap>
                <Button
                  icon={<ThunderboltOutlined />}
                  loading={testingCurrent}
                  onClick={() => void handleTestCurrentServer()}
                >
                  {zh ? '测试连接' : 'Test'}
                </Button>
                <Button
                  icon={<DisconnectOutlined />}
                  onClick={() => void handleDisconnect(false)}
                >
                  {zh ? '返回登录页' : 'Back to Login'}
                </Button>
              </Space>
            </div>
          ) : (
            <div className="desktop-empty-row">
              {zh ? '未连接服务' : 'No active connection'}
            </div>
          )}
        </Card>

        {/* 2. Local Service (Windows standalone mode only) */}
        {standaloneSupported && (
          <Card
            size="small"
            title={zh ? '本机服务' : 'Local Service'}
          extra={
            isStandaloneActive ? (
              <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                {zh ? '当前使用' : 'Active'}
              </Tag>
            ) : undefined
          }
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow
              title={
                <Flex align="center" gap={8}>
                  <Badge
                    status={
                      standaloneRunning
                        ? 'success'
                        : standaloneStatus.state === 'error'
                          ? 'error'
                          : standaloneBusy
                            ? 'processing'
                            : 'default'
                    }
                  />
                  <span>{formatStandaloneStatusLabel(standaloneStatus, zh)}</span>
                </Flex>
              }
              desc={
                standaloneRunning
                  ? undefined
                  : zh
                    ? `端口 ${desktopState.config.standalone.port} · 数据 ${formatBytes(standaloneInfo.dataSizeBytes)}`
                    : `Port ${desktopState.config.standalone.port} · Data ${formatBytes(standaloneInfo.dataSizeBytes)}`
              }
            >
              <Space wrap size={8}>
                {!isStandaloneActive && (
                  <Button
                    icon={<DesktopOutlined />}
                    disabled={!standaloneInfo.runtimeAvailable}
                    loading={standaloneBusy}
                    onClick={() => void handleActivateStandalone()}
                  >
                    {zh ? '切换至本机' : 'Use Local'}
                  </Button>
                )}

                {!standaloneRunning ? (
                  <Button
                    icon={<PlayCircleOutlined />}
                    disabled={!standaloneInfo.runtimeAvailable}
                    loading={standaloneBusy}
                    onClick={() => void handleStandaloneStartOrRestart(false)}
                  >
                    {zh ? '启动' : 'Start'}
                  </Button>
                ) : (
                  <>
                    <Button
                      icon={<ReloadOutlined />}
                      loading={standaloneBusy}
                      onClick={() => void handleStandaloneStartOrRestart(true)}
                    >
                      {zh ? '重启' : 'Restart'}
                    </Button>
                    <Popconfirm
                      title={
                        isStandaloneActive
                          ? zh
                            ? '当前正在使用本机服务，停止后将返回登录页。确认停止？'
                            : 'Stop local service and return to sign in?'
                          : zh
                            ? '确认停止本机服务？'
                            : 'Stop local service?'
                      }
                      okText={zh ? '停止' : 'Stop'}
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void handleStandaloneStop()}
                    >
                      <Button danger icon={<PoweroffOutlined />} loading={standaloneBusy}>
                        {zh ? '停止' : 'Stop'}
                      </Button>
                    </Popconfirm>
                  </>
                )}

                <Button icon={<FileTextOutlined />} onClick={() => void handleOpenLogs()}>
                  {zh ? '运行日志' : 'Logs'}
                </Button>
              </Space>
            </SettingRow>

            <SettingRow title={zh ? 'MCP 地址' : 'MCP Endpoint'}>
              <Flex align="center" justify="space-between" gap={12} wrap>
                <Typography.Text code style={{ fontSize: 12, wordBreak: 'break-all' }}>
                  {standaloneInfo.mcpUrl}
                </Typography.Text>
                <Space size={8} wrap>
                  <Button icon={<CopyOutlined />} onClick={() => void handleCopyMcpUrl()}>
                    {zh ? '复制' : 'Copy'}
                  </Button>
                  {isStandaloneActive && (
                    <Link to="/settings/mcp">{zh ? '接入方式' : 'MCP Setup'}</Link>
                  )}
                </Space>
              </Flex>
            </SettingRow>

            <SettingRow
              title={zh ? '本机服务端口' : 'Service Port'}
              desc={zh ? '默认 8787，修改后重启生效。' : 'Default 8787; takes effect after restart.'}
            >
              <Space size={8}>
                <InputNumber
                  min={1024}
                  max={65535}
                  value={portDraft}
                  disabled={standaloneBusy}
                  style={{ width: 110 }}
                  onChange={(val) => {
                    if (typeof val === 'number') setPortDraft(val);
                  }}
                />
                <Button
                  type={portDirty ? 'primary' : 'default'}
                  disabled={!portDirty || standaloneBusy}
                  onClick={() => void handleSavePort()}
                >
                  {standaloneRunning
                    ? zh
                      ? '保存并重启'
                      : 'Save & Restart'
                    : zh
                      ? '保存'
                      : 'Save'}
                </Button>
              </Space>
            </SettingRow>

            <SettingRow title={zh ? '数据与主密钥' : 'Data & Master Key'}>
              <Flex align="center" justify="space-between" gap={12} wrap>
                <Flex align="center" gap={8} style={{ minWidth: 0 }}>
                  <Tag style={{ marginInlineEnd: 0 }}>{formatBytes(standaloneInfo.dataSizeBytes)}</Tag>
                  <Typography.Text
                    type="secondary"
                    ellipsis={{ tooltip: standaloneInfo.dataDir }}
                    style={{ fontSize: 12, maxWidth: 260 }}
                  >
                    {standaloneInfo.dataDir}
                  </Typography.Text>
                </Flex>
                <Space size={8} wrap>
                  <Button icon={<FolderOpenOutlined />} onClick={() => void handleOpenDataDir()}>
                    {zh ? '打开目录' : 'Open Folder'}
                  </Button>
                  <Tooltip
                    title={
                      standaloneRunning
                        ? zh
                          ? '请先停止本机服务后再导入主密钥'
                          : 'Stop the local service before importing a master key'
                        : undefined
                    }
                  >
                    <Button
                      icon={<ImportOutlined />}
                      disabled={standaloneRunning || standaloneBusy}
                      onClick={openImportKeyModal}
                    >
                      {zh ? '导入主密钥' : 'Import Master Key'}
                    </Button>
                  </Tooltip>
                  <Button
                    icon={<KeyOutlined />}
                    onClick={() => {
                      setExportedKey(null);
                      setKeyModalOpen(true);
                    }}
                  >
                    {zh ? '备份主密钥' : 'Backup Master Key'}
                  </Button>
                </Space>
              </Flex>
            </SettingRow>
          </div>
        </Card>
        )}

        {/* 3. Remote Servers */}
        <Card
          size="small"
          title={zh ? '远程服务器' : 'Remote Servers'}
          extra={
            profiles.length > 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {zh ? `共 ${profiles.length} 个` : `${profiles.length}`}
              </Typography.Text>
            ) : undefined
          }
          styles={{ body: { paddingBlock: 0 } }}
        >
          {profiles.length === 0 ? (
            <div className="desktop-empty-row">
              {zh ? '暂无远程服务器' : 'No saved remote servers'}
            </div>
          ) : (
            <div className="desktop-flat-list">
              {profiles.map((p) => {
                const isActive = !isStandaloneActive && p.id === activeId;
                return (
                  <div key={p.id} className="desktop-flat-row" style={{ flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 200, flex: 1 }}>
                      <Flex align="center" gap={8} wrap>
                        <CloudServerOutlined
                          style={{
                            color: isActive
                              ? 'var(--ant-color-primary)'
                              : 'var(--ant-color-text-tertiary)',
                          }}
                        />
                        <Typography.Text strong>{p.name}</Typography.Text>
                        <Typography.Text type="secondary" code style={{ fontSize: 12 }}>
                          {p.url}
                        </Typography.Text>
                        {isActive && (
                          <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                            {zh ? '当前连接' : 'Active'}
                          </Tag>
                        )}
                        {formatProfileLastStatus(p.lastStatus, zh) && (
                          <Tag color="success" style={{ marginInlineEnd: 0 }}>
                            {formatProfileLastStatus(p.lastStatus, zh)}
                          </Tag>
                        )}
                      </Flex>
                      {p.note && (
                        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 2 }}>
                          {p.note}
                        </Typography.Text>
                      )}
                    </div>
                    <Flex align="center" gap={4}>
                      {!isActive && (
                        <Button
                          loading={switchingId === p.id}
                          onClick={() => void handleSwitchProfile(p)}
                        >
                          {zh ? '切换' : 'Switch'}
                        </Button>
                      )}
                      <Tooltip title={zh ? '编辑' : 'Edit'}>
                        <Button
                          type="text"
                          aria-label={zh ? '编辑' : 'Edit'}
                          icon={<EditOutlined />}
                          onClick={() => openEditModal(p)}
                        />
                      </Tooltip>
                      <Popconfirm
                        title={zh ? '确认删除该服务器？' : 'Delete this server?'}
                        okText={zh ? '删除' : 'Delete'}
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void handleDeleteProfile(p.id)}
                      >
                        <Tooltip title={zh ? '删除' : 'Delete'}>
                          <Button
                            type="text"
                            danger
                            aria-label={zh ? '删除' : 'Delete'}
                            icon={<DeleteOutlined />}
                          />
                        </Tooltip>
                      </Popconfirm>
                    </Flex>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      </Flex>

      {/* Add / Edit Remote Server Modal */}
      <Modal
        open={profileModalOpen}
        title={
          editingProfile
            ? zh
              ? '编辑服务器'
              : 'Edit Server'
            : zh
              ? '添加服务器'
              : 'Add Server'
        }
        onCancel={() => setProfileModalOpen(false)}
        destroyOnHidden
        footer={
          <Flex justify="space-between" gap={8}>
            <Button
              key="probe"
              icon={<ApiOutlined />}
              loading={probingModal}
              onClick={() => void handleProbeModal()}
            >
              {zh ? '测试连接' : 'Test Connection'}
            </Button>
            <Flex gap={8}>
              <Button key="cancel" onClick={() => setProfileModalOpen(false)}>
                {zh ? '取消' : 'Cancel'}
              </Button>
              <Button key="save" type="primary" onClick={() => profileForm.submit()}>
                {zh ? '保存' : 'Save'}
              </Button>
            </Flex>
          </Flex>
        }
      >
        <Form form={profileForm} layout="vertical" requiredMark={false} onFinish={(v) => void handleSaveProfile(v)}>
          <Form.Item
            name="name"
            label={zh ? '名称' : 'Name'}
            rules={[{ required: true, message: zh ? '请填写名称' : 'Name required' }]}
          >
            <Input placeholder={zh ? '例如：公司邮箱' : 'e.g. Work Server'} />
          </Form.Item>
          <Form.Item
            name="url"
            label={zh ? '服务器地址' : 'Server URL'}
            rules={[{ required: true, message: zh ? '请填写服务器地址' : 'URL required' }]}
          >
            <Input placeholder={SERVER_URL_PLACEHOLDER} />
          </Form.Item>
          <Form.Item name="note" label={zh ? '备注（可选）' : 'Note (optional)'} style={{ marginBottom: modalProbe ? 16 : 0 }}>
            <Input placeholder={zh ? '选填' : 'Optional'} />
          </Form.Item>
          {modalProbe && (
            <Alert
              type={modalProbe.ok ? 'success' : modalProbe.redirectedUrl ? 'warning' : 'error'}
              showIcon
              title={
                modalProbe.ok
                  ? zh
                    ? `连接正常（${modalProbe.latencyMs} ms）`
                    : `Connected (${modalProbe.latencyMs} ms)`
                  : modalProbe.error
                    ? localizeDesktopError(modalProbe.error, zh)
                    : zh
                      ? '无法连接到服务器'
                      : 'Connection failed'
              }
              description={
                modalProbe.redirectedUrl ? (
                  <Flex align="center" justify="space-between" gap={8} wrap style={{ marginTop: 6 }}>
                    <Typography.Text code style={{ fontSize: 12 }}>
                      {modalProbe.redirectedUrl}
                    </Typography.Text>
                    <Button
                      onClick={() => {
                        const target = modalProbe.redirectedUrl!;
                        profileForm.setFieldValue('url', target);
                        void handleProbeModal(target);
                      }}
                    >
                      {zh ? '改用此地址' : 'Use This URL'}
                    </Button>
                  </Flex>
                ) : undefined
              }
            />
          )}
        </Form>
      </Modal>

      {/* Service Logs Drawer */}
      <Drawer
        open={logsOpen}
        title={zh ? '运行日志' : 'Service Logs'}
        width={680}
        onClose={() => setLogsOpen(false)}
        extra={
          <Space size={8}>
            <Button
              icon={<CopyOutlined />}
              disabled={engineLogs.length === 0}
              onClick={() => {
                void desktopApi
                  .copyText(engineLogs.join('\n'))
                  .then(() => {
                    message.success(zh ? '日志已复制' : 'Logs copied');
                  })
                  .catch((e) => message.error(localizeDesktopError(e, zh)));
              }}
            >
              {zh ? '复制' : 'Copy'}
            </Button>
            <Button icon={<ReloadOutlined />} onClick={() => void refreshEngineLogs()}>
              {zh ? '刷新' : 'Refresh'}
            </Button>
          </Space>
        }
      >
        <pre className="desktop-log-viewer">
          {engineLogs.length > 0 ? engineLogs.join('\n') : zh ? '暂无日志' : 'No logs yet'}
        </pre>
      </Drawer>

      {/* Master Key Backup Confirmation Modal */}
      <Modal
        open={keyModalOpen}
        title={zh ? '备份主密钥' : 'Backup Master Key'}
        onCancel={() => {
          setKeyModalOpen(false);
          setExportedKey(null);
        }}
        footer={
          exportedKey ? (
            <Space size={8}>
              <Button
                key="copy-key"
                type="primary"
                icon={<CopyOutlined />}
                onClick={() => {
                  void desktopApi
                    .copyText(exportedKey, 60)
                    .then(() => {
                      message.success(
                        zh
                          ? '主密钥已复制（60 秒后自动清空剪贴板）'
                          : 'Master key copied (clipboard clears in 60s)',
                      );
                    })
                    .catch((e) => message.error(localizeDesktopError(e, zh)));
                }}
              >
                {zh ? '复制主密钥' : 'Copy Master Key'}
              </Button>
              <Button
                key="close-key"
                onClick={() => {
                  setKeyModalOpen(false);
                  setExportedKey(null);
                }}
              >
                {zh ? '关闭' : 'Close'}
              </Button>
            </Space>
          ) : (
            <Space size={8}>
              <Button key="cancel-reveal" onClick={() => setKeyModalOpen(false)}>
                {zh ? '取消' : 'Cancel'}
              </Button>
              <Button
                key="reveal-key"
                type="primary"
                danger
                loading={exportingKey}
                onClick={() => void handleRevealMasterKey()}
              >
                {zh ? '显示主密钥' : 'Reveal Master Key'}
              </Button>
            </Space>
          )
        }
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 14 }}
          title={
            zh
              ? '主密钥用于解密本机保存的邮箱凭证，请妥善保管，勿泄露给他人。'
              : 'Used to decrypt locally stored mailbox credentials. Keep it safe and never share it.'
          }
        />
        {exportedKey && (
          <Input.TextArea
            readOnly
            autoSize={{ minRows: 2, maxRows: 3 }}
            value={exportedKey}
            style={{ fontFamily: 'var(--ant-font-family-code)', fontSize: 12.5 }}
          />
        )}
      </Modal>

      {/* Master Key Import & Recovery Modal */}
      <Modal
        open={importKeyModalOpen}
        title={zh ? '导入主密钥' : 'Import Master Key'}
        onCancel={() => {
          setImportKeyModalOpen(false);
          setImportKeyInput('');
        }}
        destroyOnHidden
        footer={
          <Space size={8}>
            <Button
              key="cancel-import"
              onClick={() => {
                setImportKeyModalOpen(false);
                setImportKeyInput('');
              }}
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              key="confirm-import"
              type="primary"
              loading={importingKey}
              disabled={!importKeyInput.trim()}
              onClick={() => void handleImportMasterKey()}
            >
              {zh ? '确认导入' : 'Import'}
            </Button>
          </Space>
        }
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 14 }}
          title={
            zh
              ? '导入主密钥将用当前系统账户重新加密保存，用于恢复重装系统或迁移数据目录后的已有邮箱凭证。'
              : 'Importing re-encrypts the master key under your current Windows account to restore migrated mailbox credentials.'
          }
        />
        <Input.TextArea
          value={importKeyInput}
          onChange={(e) => setImportKeyInput(e.target.value)}
          autoSize={{ minRows: 2, maxRows: 3 }}
          placeholder={
            zh ? '粘贴 64 位十六进制主密钥' : 'Paste 64-character hexadecimal master key'
          }
          style={{ fontFamily: 'var(--ant-font-family-code)', fontSize: 12.5 }}
        />
      </Modal>
    </SettingsPage>
  );
}
