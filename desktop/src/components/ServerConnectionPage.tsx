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
  Drawer,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Space,
  Tag,
  Typography,
} from 'antd';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { validateServerUrlInput } from '../bridge-helpers';
import { clearNonAuthQueries } from '../cache-helpers';
import { desktopApi } from '../desktop-api';
import {
  formatBytes,
  formatStandaloneStatusLabel,
  isStandaloneBusy,
  validateStandalonePortInput,
} from '../standalone-helpers';
import type { DesktopState, ServerProbeResult, ServerProfile } from '../types';

interface ServerConnectionPageProps {
  desktopState: DesktopState;
  serverOffline: boolean;
  onRefreshDesktopState: () => Promise<void>;
  onRetrySync: () => Promise<void>;
  onBeforeStandaloneStop?: () => void;
  onSwitchToAuth: (opts?: { skipAutoStartStandalone?: boolean }) => void;
}

interface ProfileFormValues {
  name: string;
  url: string;
  note?: string;
}

/**
 * Dedicated Settings -> Server Connection (`/settings/connection`) page:
 * - Active connection card (Remote Server vs Standalone Local Engine)
 * - Standalone Local Engine (Mode C · Phase 2) control panel: mode switch, start/restart/stop,
 *   port config, local MCP endpoint copy + `/settings/mcp` shortcut, storage usage, Explorer open,
 *   redacted log viewer drawer, and confirmed MASTER_KEY backup modal
 * - Saved remote multi-server node management (one-click switch, add + probe, edit, delete)
 */
export function ServerConnectionPage({
  desktopState,
  serverOffline,
  onRefreshDesktopState,
  onRetrySync,
  onBeforeStandaloneStop,
  onSwitchToAuth,
}: ServerConnectionPageProps) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const zh = useLocale() === 'zh-CN';

  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<ServerProfile | null>(null);
  const [profileForm] = Form.useForm<ProfileFormValues>();
  const [probingModal, setProbingModal] = useState(false);
  const [modalProbe, setModalProbe] = useState<ServerProbeResult | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  const [testingCurrent, setTestingCurrent] = useState(false);
  const [currentProbe, setCurrentProbe] = useState<ServerProbeResult | null>(null);

  // Standalone control panel states
  const [portDraft, setPortDraft] = useState<number>(desktopState.config.standalone.port);
  const [standaloneActionBusy, setStandaloneActionBusy] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [engineLogs, setEngineLogs] = useState<string[]>([]);
  const [keyModalOpen, setKeyModalOpen] = useState(false);
  const [exportedKey, setExportedKey] = useState<string | null>(null);
  const [exportingKey, setExportingKey] = useState(false);

  useEffect(() => {
    setPortDraft(desktopState.config.standalone.port);
  }, [desktopState.config.standalone.port]);

  const isStandaloneActive = desktopState.config.mode === 'standalone';
  const standaloneInfo = desktopState.standalone;
  const standaloneStatus = standaloneInfo.status;
  const standaloneRunning = standaloneStatus.state === 'running';
  const standaloneBusy = standaloneActionBusy || isStandaloneBusy(standaloneStatus);

  const profiles = desktopState.config.profiles;
  const activeId = desktopState.config.activeProfileId;
  const activeProfile = !isStandaloneActive ? profiles.find((p) => p.id === activeId) ?? null : null;
  const activeUrl = desktopState.activeServerUrl ?? activeProfile?.url ?? null;
  const activeName = isStandaloneActive
    ? zh
      ? '本机独立服务（免 Docker 内置引擎）'
      : 'Standalone Local Engine'
    : desktopState.activeProfileName ?? activeProfile?.name ?? activeUrl;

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
        message.error(res.error || (zh ? '无法连接到当前服务' : 'Cannot reach active server'));
      }
    } catch (e) {
      message.error(String(e));
    } finally {
      setTestingCurrent(false);
    }
  };

  const handleProbeModal = async () => {
    const raw = String(profileForm.getFieldValue('url') ?? '');
    const checked = validateServerUrlInput(raw);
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
      message.error(String(e));
    } finally {
      setProbingModal(false);
    }
  };

  const handleSaveProfile = async (values: ProfileFormValues) => {
    const checked = validateServerUrlInput(values.url);
    if (!checked.ok) {
      message.error(checked.error);
      return;
    }
    try {
      await desktopApi.saveProfile({
        id: editingProfile?.id ?? null,
        name: values.name.trim(),
        url: checked.url,
        note: values.note?.trim() ?? '',
      });
      await onRefreshDesktopState();
      setProfileModalOpen(false);
      message.success(zh ? '服务器配置已保存' : 'Server profile saved');
    } catch (e) {
      message.error(String(e));
    }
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
        stopStandalone: isStandaloneActive,
      });
      if (!res.ok) {
        message.error(res.error || (zh ? '无法连接到该服务器' : 'Cannot reach server'));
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
      message.error(String(e));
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
      message.success(zh ? '已删除服务器配置' : 'Profile deleted');
    } catch (e) {
      message.error(String(e));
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
      message.error(String(e));
    }
  };

  // ── Standalone Actions ──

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
        message.error(res.error || (zh ? '无法连接到本机引擎' : 'Failed to reach local engine'));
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
        zh ? `已切换至本机独立服务（127.0.0.1:${checked.port}）` : `Switched to Local Engine (127.0.0.1:${checked.port})`,
      );
      if (!res.loggedIn) {
        onSwitchToAuth();
      }
    } catch (e) {
      message.error((e as Error).message || String(e));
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
            ? `本机引擎已重启（127.0.0.1:${checked.port}）`
            : `Local engine restarted on 127.0.0.1:${checked.port}`
          : zh
            ? `本机引擎已启动（127.0.0.1:${checked.port}）`
            : `Local engine started on 127.0.0.1:${checked.port}`,
      );
    } catch (e) {
      message.error((e as Error).message || String(e));
      await onRefreshDesktopState();
    } finally {
      setStandaloneActionBusy(false);
    }
  };

  const handleStandaloneStop = async () => {
    setStandaloneActionBusy(true);
    // Suppress DesktopAuthPage auto-start BEFORE invoking stop so the status=stopped event
    // cannot trigger an immediate re-mount auto-revival race.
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
      message.success(zh ? '本机引擎已优雅停止' : 'Local engine stopped');
      if (isStandaloneActive) {
        onSwitchToAuth({ skipAutoStartStandalone: true });
      }
    } catch (e) {
      message.error((e as Error).message || String(e));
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
        await handleStandaloneStartOrRestart(true);
      } else {
        await desktopApi.standaloneUpdatePort(checked.port);
        await onRefreshDesktopState();
        message.success(zh ? `本机端口已更新为 ${checked.port}` : `Local port saved: ${checked.port}`);
      }
    } catch (e) {
      message.error((e as Error).message || String(e));
    }
  };

  const handleOpenLogs = async () => {
    setLogsOpen(true);
    try {
      const lines = await desktopApi.standaloneGetLogs();
      setEngineLogs(lines);
    } catch {
      setEngineLogs([]);
    }
  };

  const handleCopyMcpUrl = async () => {
    try {
      await desktopApi.copyText(standaloneInfo.mcpUrl);
      message.success(zh ? `已复制 MCP 地址：${standaloneInfo.mcpUrl}` : `Copied MCP URL: ${standaloneInfo.mcpUrl}`);
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleOpenDataDir = async () => {
    try {
      await desktopApi.standaloneOpenDataDir();
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleRevealMasterKey = async () => {
    setExportingKey(true);
    try {
      const key = await desktopApi.standaloneExportMasterKey();
      setExportedKey(key);
    } catch (e) {
      message.error(String(e));
    } finally {
      setExportingKey(false);
    }
  };

  const liveOnline = currentProbe ? currentProbe.ok : !serverOffline;
  const portDirty = portDraft !== desktopState.config.standalone.port;

  return (
    <SettingsPage
      title={zh ? '服务连接' : 'Server Connection'}
      description={
        zh
          ? '在「本机独立服务（免 Docker）」与「远程自托管服务器」之间无缝切换，并管理本地 MCP 接入与多节点会话。'
          : 'Switch seamlessly between Standalone Local Engine (zero-Docker) and remote self-hosted DaMail servers.'
      }
      extra={
        <Button type="primary" icon={<PlusOutlined />} onClick={openAddModal}>
          {zh ? '添加远程服务器' : 'Add Remote Server'}
        </Button>
      }
    >
      <div className="desktop-settings-wrap">
        {/* 1. Active Connection Card */}
        <section className="desktop-settings-section">
          <div className="desktop-settings-section-title">
            <div>
              <Typography.Text strong style={{ fontSize: 15 }}>
                {zh ? '当前激活连接' : 'Active Connection'}
              </Typography.Text>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
                {zh
                  ? '所有请求经由本地安全回环网关代理，每个节点与本机引擎均独立使用 Windows DPAPI 加密隔离会话。'
                  : 'Routed through the authenticated loopback gateway with isolated Windows DPAPI session storage.'}
              </Typography.Paragraph>
            </div>
            <Tag color={isStandaloneActive ? 'green' : 'blue'}>
              {isStandaloneActive
                ? zh
                  ? '本机独立模式'
                  : 'Standalone Mode'
                : zh
                  ? '远程服务模式'
                  : 'Remote Mode'}
            </Tag>
          </div>

          {activeUrl ? (
            <div className="desktop-profile-row active" style={{ flexWrap: 'wrap' }}>
              <div style={{ minWidth: 220, flex: 1 }}>
                <Flex align="center" gap={8} wrap>
                  {isStandaloneActive ? (
                    <DesktopOutlined style={{ color: 'var(--ant-color-primary)', fontSize: 16 }} />
                  ) : (
                    <CloudServerOutlined style={{ color: 'var(--ant-color-primary)', fontSize: 16 }} />
                  )}
                  <Typography.Text strong style={{ fontSize: 14.5 }}>
                    {activeName}
                  </Typography.Text>
                  <Badge
                    status={liveOnline ? 'success' : 'warning'}
                    text={
                      <Typography.Text style={{ fontSize: 12 }}>
                        {liveOnline ? (zh ? '在线' : 'Online') : zh ? '连接中断' : 'Offline'}
                      </Typography.Text>
                    }
                  />
                  {currentProbe?.ok ? (
                    <Tag color="success">{`${currentProbe.latencyMs} ms`}</Tag>
                  ) : activeProfile?.lastStatus?.startsWith('ok') ? (
                    <Tag color="success">{activeProfile.lastStatus}</Tag>
                  ) : null}
                </Flex>
                <Typography.Text type="secondary" code style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                  {activeUrl}
                </Typography.Text>
                {currentProbe && !currentProbe.ok && currentProbe.error && (
                  <Typography.Text type="danger" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                    {currentProbe.error}
                  </Typography.Text>
                )}
              </div>

              <Space wrap>
                <Button
                  size="small"
                  icon={<ThunderboltOutlined />}
                  loading={testingCurrent}
                  onClick={() => void handleTestCurrentServer()}
                >
                  {zh ? '延迟测速' : 'Test Latency'}
                </Button>
                <Button
                  size="small"
                  icon={<DisconnectOutlined />}
                  onClick={() => void handleDisconnect(false)}
                >
                  {zh ? '返回登录页' : 'Back to Login'}
                </Button>
              </Space>
            </div>
          ) : (
            <Typography.Text type="secondary">
              {zh ? '当前未连接任何 DaMail 服务。' : 'No active DaMail service connected.'}
            </Typography.Text>
          )}
        </section>

        {/* 2. Standalone Local Engine Control Panel (Mode C · Phase 2) */}
        <section className="desktop-settings-section">
          <div className="desktop-settings-section-title">
            <div>
              <Flex align="center" gap={8} wrap>
                <Typography.Text strong style={{ fontSize: 15 }}>
                  {zh ? '本机独立服务（免 Docker 内置引擎）' : 'Standalone Local Engine (Zero-Docker)'}
                </Typography.Text>
                {isStandaloneActive && <Tag color="processing">{zh ? '当前激活' : 'Active'}</Tag>}
              </Flex>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
                {zh
                  ? '内置便携 PostgreSQL 17（含 pg_trgm）与 Node.js 22 服务端，仅监听本机回环 127.0.0.1，支持关闭窗口驻留托盘后台收信。'
                  : 'Embedded portable PostgreSQL 17 (with pg_trgm) + Node.js 22 bound strictly to 127.0.0.1.'}
              </Typography.Paragraph>
            </div>
            <span style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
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
                text={
                  <Typography.Text style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                    {standaloneRunning
                      ? zh
                        ? `运行中 · PID ${standaloneStatus.pid}`
                        : `Running · PID ${standaloneStatus.pid}`
                      : standaloneStatus.state === 'stopped'
                        ? zh
                          ? '已停止'
                          : 'Stopped'
                        : standaloneStatus.state === 'error'
                          ? zh
                            ? '启动异常'
                            : 'Error'
                          : zh
                            ? '处理中...'
                            : 'Busy...'}
                  </Typography.Text>
                }
              />
            </span>
          </div>

          {!standaloneInfo.runtimeAvailable && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              title={zh ? '未检测到内置本机运行时' : 'Embedded runtime not present'}
              description={standaloneInfo.runtimeError}
            />
          )}

          {standaloneStatus.state === 'error' && (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 12 }}
              title={zh ? '本机引擎异常' : 'Local engine error'}
              description={standaloneStatus.message}
              action={
                <Button size="small" onClick={() => void handleOpenLogs()}>
                  {zh ? '查看日志' : 'View Logs'}
                </Button>
              }
            />
          )}

          {/* Status + Engine Lifecycle Controls */}
          <div className="desktop-standalone-card" style={{ marginBottom: 12 }}>
            <Flex align="center" justify="space-between" gap={12} wrap>
              <div style={{ minWidth: 200, flex: 1 }}>
                <Typography.Text strong style={{ fontSize: 13.5, display: 'block' }}>
                  {formatStandaloneStatusLabel(standaloneStatus, zh)}
                </Typography.Text>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {standaloneRunning
                    ? zh
                      ? `PostgreSQL 17 端口 127.0.0.1:${standaloneStatus.pgPort} · HTTP 端口 127.0.0.1:${standaloneStatus.port}`
                      : `PostgreSQL 17 on 127.0.0.1:${standaloneStatus.pgPort} · HTTP on 127.0.0.1:${standaloneStatus.port}`
                    : zh
                      ? `配置端口 127.0.0.1:${desktopState.config.standalone.port} · 数据目录 ${formatBytes(standaloneInfo.dataSizeBytes)}`
                      : `Configured port 127.0.0.1:${desktopState.config.standalone.port} · Storage ${formatBytes(standaloneInfo.dataSizeBytes)}`}
                </Typography.Text>
              </div>

              <Space wrap size={8}>
                {!isStandaloneActive && (
                  <Button
                    type="primary"
                    size="small"
                    icon={<DesktopOutlined />}
                    disabled={!standaloneInfo.runtimeAvailable}
                    loading={standaloneBusy}
                    onClick={() => void handleActivateStandalone()}
                  >
                    {zh ? '一键切换至本机服务' : 'Switch to Local Engine'}
                  </Button>
                )}

                {!standaloneRunning ? (
                  <Button
                    size="small"
                    type={isStandaloneActive ? 'primary' : 'default'}
                    icon={<PlayCircleOutlined />}
                    disabled={!standaloneInfo.runtimeAvailable}
                    loading={standaloneBusy}
                    onClick={() => void handleStandaloneStartOrRestart(false)}
                  >
                    {zh ? '启动引擎' : 'Start'}
                  </Button>
                ) : (
                  <>
                    <Button
                      size="small"
                      icon={<ReloadOutlined />}
                      loading={standaloneBusy}
                      onClick={() => void handleStandaloneStartOrRestart(true)}
                    >
                      {zh ? '重启引擎' : 'Restart'}
                    </Button>
                    <Popconfirm
                      title={
                        isStandaloneActive
                          ? zh
                            ? '当前正使用本机服务，停止后将返回登录页。确认停止？'
                            : 'Local engine is currently active. Stop and return to login?'
                          : zh
                            ? '确认优雅停止本机引擎并释放内存？'
                            : 'Gracefully stop the local engine?'
                      }
                      onConfirm={() => void handleStandaloneStop()}
                    >
                      <Button size="small" danger icon={<PoweroffOutlined />} loading={standaloneBusy}>
                        {zh ? '停止引擎' : 'Stop'}
                      </Button>
                    </Popconfirm>
                  </>
                )}
              </Space>
            </Flex>
          </div>

          {/* Local MCP Endpoint Row */}
          <div className="desktop-profile-row" style={{ flexWrap: 'wrap' }}>
            <div style={{ minWidth: 220, flex: 1 }}>
              <Flex align="center" gap={6}>
                <ApiOutlined style={{ color: 'var(--ant-color-primary)' }} />
                <Typography.Text strong style={{ fontSize: 13 }}>
                  {zh ? '本地 AI Agent MCP 接入地址' : 'Local AI Agent MCP Endpoint'}
                </Typography.Text>
              </Flex>
              <Typography.Text type="secondary" code style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                {standaloneInfo.mcpUrl}
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                {zh
                  ? '供本机 Claude Code / Claude Desktop / Cursor / Orca 直连访问，仅限本机 127.0.0.1。'
                  : 'For local Claude Code, Claude Desktop, Cursor, or Orca over 127.0.0.1.'}
              </Typography.Text>
            </div>
            <Space wrap size={6}>
              <Button size="small" icon={<CopyOutlined />} onClick={() => void handleCopyMcpUrl()}>
                {zh ? '复制 MCP 地址' : 'Copy MCP URL'}
              </Button>
              {isStandaloneActive && (
                <Button size="small" type="link" onClick={() => navigate('/settings/mcp')}>
                  {zh ? '配置 MCP / 创建 API Key' : 'Configure MCP / API Key'}
                </Button>
              )}
            </Space>
          </div>

          {/* Port Config + Storage & Diagnostics */}
          <div className="desktop-profile-row" style={{ flexWrap: 'wrap' }}>
            <div style={{ minWidth: 220, flex: 1 }}>
              <Typography.Text strong style={{ fontSize: 13, display: 'block' }}>
                {zh ? '本机服务端口' : 'Local Engine Port'}
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {zh
                  ? '默认 8787；如遇端口冲突可改为 1024–65535 之间任意空闲端口。'
                  : 'Default 8787; change to any free port between 1024 and 65535 if needed.'}
              </Typography.Text>
            </div>
            <Space size={8}>
              <InputNumber
                size="small"
                min={1024}
                max={65535}
                value={portDraft}
                disabled={standaloneBusy}
                style={{ width: 100 }}
                onChange={(val) => {
                  if (typeof val === 'number') setPortDraft(val);
                }}
              />
              <Button
                size="small"
                type={portDirty ? 'primary' : 'default'}
                disabled={!portDirty || standaloneBusy}
                onClick={() => void handleSavePort()}
              >
                {standaloneRunning
                  ? zh
                    ? '保存并重启'
                    : 'Save & Restart'
                  : zh
                    ? '保存端口'
                    : 'Save Port'}
              </Button>
            </Space>
          </div>

          <div className="desktop-profile-row" style={{ flexWrap: 'wrap' }}>
            <div style={{ minWidth: 220, flex: 1 }}>
              <Flex align="center" gap={8} wrap>
                <Typography.Text strong style={{ fontSize: 13 }}>
                  {zh ? '本地数据与主密钥' : 'Local Storage & Master Key'}
                </Typography.Text>
                <Tag>{formatBytes(standaloneInfo.dataSizeBytes)}</Tag>
              </Flex>
              <Typography.Text
                type="secondary"
                code
                style={{ fontSize: 11.5, display: 'block', marginTop: 4, wordBreak: 'break-all' }}
              >
                {standaloneInfo.dataDir}
              </Typography.Text>
            </div>
            <Space wrap size={6}>
              <Button size="small" icon={<FileTextOutlined />} onClick={() => void handleOpenLogs()}>
                {zh ? '查看引擎日志' : 'Engine Logs'}
              </Button>
              <Button size="small" icon={<FolderOpenOutlined />} onClick={() => void handleOpenDataDir()}>
                {zh ? '打开数据目录' : 'Open Folder'}
              </Button>
              <Button
                size="small"
                icon={<KeyOutlined />}
                onClick={() => {
                  setExportedKey(null);
                  setKeyModalOpen(true);
                }}
              >
                {zh ? '备份主密钥' : 'Backup Master Key'}
              </Button>
            </Space>
          </div>
        </section>

        {/* 3. Saved Remote Server Profiles Management */}
        <section className="desktop-settings-section">
          <div className="desktop-settings-section-title">
            <div>
              <Typography.Text strong style={{ fontSize: 15 }}>
                {zh ? '已保存的远程服务器节点' : 'Saved Remote Server Nodes'}
              </Typography.Text>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
                {zh
                  ? '可随时在远程 NAS / Docker / VPS 节点与本机独立服务之间一键无刷新切换（切回远程时默认优雅停止本机引擎以释放内存）。'
                  : 'Switch instantaneously between remote NAS / Docker nodes and the local engine (stops local engine to free RAM when switching to remote).'}
              </Typography.Paragraph>
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {zh ? `共 ${profiles.length} 个节点` : `${profiles.length} node(s)`}
            </Typography.Text>
          </div>

          {profiles.length === 0 ? (
            <Typography.Text type="secondary">
              {zh ? '暂无已保存的远程服务器节点。' : 'No saved remote server profiles yet.'}
            </Typography.Text>
          ) : (
            profiles.map((p) => {
              const isActive = !isStandaloneActive && p.id === activeId;
              return (
                <div key={p.id} className={`desktop-profile-row${isActive ? ' active' : ''}`}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Flex align="center" gap={8} wrap>
                      <CloudServerOutlined style={{ color: 'var(--ant-color-primary)' }} />
                      <Typography.Text strong>{p.name}</Typography.Text>
                      {isActive && <Tag color="processing">{zh ? '当前连接' : 'Active'}</Tag>}
                      {p.lastStatus?.startsWith('ok') && <Tag color="success">{p.lastStatus}</Tag>}
                    </Flex>
                    <Typography.Text type="secondary" code style={{ fontSize: 12, display: 'block', marginTop: 2 }}>
                      {p.url}
                    </Typography.Text>
                    {p.note && (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {p.note}
                      </Typography.Text>
                    )}
                  </div>
                  <Space size={6}>
                    {!isActive && (
                      <Button
                        size="small"
                        type="primary"
                        loading={switchingId === p.id}
                        onClick={() => void handleSwitchProfile(p)}
                      >
                        {zh ? '切换' : 'Switch'}
                      </Button>
                    )}
                    <Button
                      size="small"
                      aria-label={zh ? '编辑节点' : 'Edit node'}
                      icon={<EditOutlined />}
                      onClick={() => openEditModal(p)}
                    />
                    <Popconfirm
                      title={zh ? '删除该服务器节点并清除其本地会话？' : 'Delete profile and clear local session?'}
                      onConfirm={() => void handleDeleteProfile(p.id)}
                    >
                      <Button
                        size="small"
                        danger
                        aria-label={zh ? '删除节点' : 'Delete node'}
                        icon={<DeleteOutlined />}
                      />
                    </Popconfirm>
                  </Space>
                </div>
              );
            })
          )}
        </section>
      </div>

      {/* Add / Edit Remote Server Profile Modal */}
      <Modal
        open={profileModalOpen}
        title={
          editingProfile
            ? zh
              ? '编辑服务器节点'
              : 'Edit Server Node'
            : zh
              ? '添加 DaMail 服务器节点'
              : 'Add DaMail Server Node'
        }
        onCancel={() => setProfileModalOpen(false)}
        onOk={() => profileForm.submit()}
        okText={zh ? '保存' : 'Save'}
        destroyOnHidden
      >
        <Form form={profileForm} layout="vertical" onFinish={(v) => void handleSaveProfile(v)}>
          <Form.Item
            name="name"
            label={zh ? '节点名称' : 'Profile Name'}
            rules={[{ required: true, message: zh ? '请填写节点名称' : 'Name required' }]}
          >
            <Input placeholder={zh ? '例如：家里 NAS / 公司邮箱' : 'e.g. Home NAS'} />
          </Form.Item>
          <Form.Item
            name="url"
            label={zh ? '服务器地址（http:// 或 https://）' : 'Server URL'}
            rules={[{ required: true, message: zh ? '请填写服务器地址' : 'URL required' }]}
          >
            <Input placeholder="http://192.168.1.10:8787" />
          </Form.Item>
          <Form.Item name="note" label={zh ? '备注（可选）' : 'Note (optional)'}>
            <Input placeholder={zh ? '例如：群晖 Docker · 局域网直连' : 'Optional note'} />
          </Form.Item>
          <Space>
            <Button icon={<ReloadOutlined />} loading={probingModal} onClick={() => void handleProbeModal()}>
              {zh ? '测试连通性' : 'Test Connection'}
            </Button>
          </Space>
          {modalProbe && (
            <Alert
              style={{ marginTop: 12 }}
              type={modalProbe.ok ? 'success' : 'error'}
              showIcon
              title={
                modalProbe.ok
                  ? zh
                    ? `连通正常（${modalProbe.latencyMs} ms · ${modalProbe.normalizedUrl}）`
                    : `Connected (${modalProbe.latencyMs} ms)`
                  : modalProbe.error || (zh ? '无法连接到服务器' : 'Connection failed')
              }
            />
          )}
        </Form>
      </Modal>

      {/* Engine Logs Drawer */}
      <Drawer
        open={logsOpen}
        title={zh ? '本机引擎运行日志（已自动脱敏）' : 'Local Engine Logs (Redacted)'}
        width={680}
        onClose={() => setLogsOpen(false)}
        extra={
          <Space>
            <Button
              size="small"
              icon={<CopyOutlined />}
              disabled={engineLogs.length === 0}
              onClick={() => {
                void desktopApi.copyText(engineLogs.join('\n')).then(() => {
                  message.success(zh ? '日志已复制' : 'Logs copied');
                });
              }}
            >
              {zh ? '复制' : 'Copy'}
            </Button>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void handleOpenLogs()}>
              {zh ? '刷新' : 'Refresh'}
            </Button>
          </Space>
        }
      >
        <pre className="desktop-log-viewer">
          {engineLogs.length > 0
            ? engineLogs.join('\n')
            : zh
              ? '暂无日志输出。启动本机引擎后将在此实时显示 PostgreSQL 17 与 DaMail 服务日志。'
              : 'No log entries yet.'}
        </pre>
      </Drawer>

      {/* Master Key Backup Confirmation Modal */}
      <Modal
        open={keyModalOpen}
        title={zh ? '备份本机主密钥（MASTER_KEY）' : 'Backup Local Master Key (MASTER_KEY)'}
        onCancel={() => {
          setKeyModalOpen(false);
          setExportedKey(null);
        }}
        footer={
          exportedKey ? (
            <Space>
              <Button
                type="primary"
                icon={<CopyOutlined />}
                onClick={() => {
                  void desktopApi.copyText(exportedKey).then(() => {
                    message.success(zh ? '主密钥已复制到剪贴板，请妥善离线保存' : 'Master key copied');
                  });
                }}
              >
                {zh ? '复制主密钥' : 'Copy Master Key'}
              </Button>
              <Button
                onClick={() => {
                  setKeyModalOpen(false);
                  setExportedKey(null);
                }}
              >
                {zh ? '关闭' : 'Close'}
              </Button>
            </Space>
          ) : (
            <Space>
              <Button onClick={() => setKeyModalOpen(false)}>{zh ? '取消' : 'Cancel'}</Button>
              <Button type="primary" danger loading={exportingKey} onClick={() => void handleRevealMasterKey()}>
                {zh ? '确认显示主密钥' : 'Confirm & Reveal'}
              </Button>
            </Space>
          )
        }
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 14 }}
          title={zh ? '高敏感凭据提示' : 'Sensitive Credential Warning'}
          description={
            zh
              ? '主密钥用于加密本机数据库中的邮箱密码与 OAuth 令牌，平时由 Windows DPAPI 加密保护（磁盘无明文）。仅在重装系统或迁移电脑前备份，切勿分享给他人。'
              : 'MASTER_KEY encrypts mailbox credentials and OAuth tokens in your local database. It is stored encrypted via Windows DPAPI; back it up privately before reinstalling Windows.'
          }
        />
        {exportedKey && (
          <Input.TextArea
            readOnly
            autoSize={{ minRows: 2, maxRows: 3 }}
            value={exportedKey}
            style={{ fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 12.5 }}
          />
        )}
      </Modal>
    </SettingsPage>
  );
}
