import {
  CloudServerOutlined,
  DeleteOutlined,
  DisconnectOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App,
  Badge,
  Button,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Space,
  Tag,
  Typography,
} from 'antd';
import { useState } from 'react';
import { SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { validateServerUrlInput } from '../bridge-helpers';
import { clearNonAuthQueries } from '../cache-helpers';
import { desktopApi } from '../desktop-api';
import type { DesktopState, ServerProbeResult, ServerProfile } from '../types';

interface ServerConnectionPageProps {
  desktopState: DesktopState;
  serverOffline: boolean;
  onRefreshDesktopState: () => Promise<void>;
  onRetrySync: () => Promise<void>;
  onSwitchToAuth: () => void;
}

interface ProfileFormValues {
  name: string;
  url: string;
  note?: string;
}

/**
 * Dedicated Settings -> Server Connection (`/settings/connection`) page:
 * - Current connected DaMail server status card (live online status, latency test, disconnect to login)
 * - Saved multi-server node management (one-click switch, add + probe, edit, delete)
 * - Mode C runtime architecture & Phase 2 Standalone reservation card
 */
export function ServerConnectionPage({
  desktopState,
  serverOffline,
  onRefreshDesktopState,
  onRetrySync,
  onSwitchToAuth,
}: ServerConnectionPageProps) {
  const { message } = App.useApp();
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

  const profiles = desktopState.config.profiles;
  const activeId = desktopState.config.activeProfileId;
  const activeProfile = profiles.find((p) => p.id === activeId) ?? null;
  const activeUrl = desktopState.activeServerUrl ?? activeProfile?.url ?? null;
  const activeName = desktopState.activeProfileName ?? activeProfile?.name ?? activeUrl;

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
      const res = await desktopApi.probeServer(activeUrl, activeProfile?.id ?? null);
      setCurrentProbe(res);
      if (res.ok) {
        message.success(
          zh ? `连接正常 · 延迟 ${res.latencyMs} ms` : `Connected · ${res.latencyMs} ms`,
        );
        if (serverOffline) {
          void onRetrySync();
        }
      } else {
        message.error(res.error || (zh ? '无法连接到当前服务器' : 'Cannot reach active server'));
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
      const deletingActive = id === desktopState.config.activeProfileId;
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
      qc.setQueryData(['auth'], { needsSetup: false, user: null, desktopNoServer: true });
      await onRefreshDesktopState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      onSwitchToAuth();
    } catch (e) {
      message.error(String(e));
    }
  };

  const liveOnline = currentProbe ? currentProbe.ok : !serverOffline;

  return (
    <SettingsPage
      title={zh ? '服务连接' : 'Server Connection'}
      description={
        zh
          ? '管理当前连接的 DaMail 服务器状态、多服务器节点切换与本地运行模式。'
          : 'Manage active DaMail server status, multi-server profiles, and connection mode.'
      }
      extra={
        <Button type="primary" icon={<PlusOutlined />} onClick={openAddModal}>
          {zh ? '添加服务器' : 'Add Server'}
        </Button>
      }
    >
      <div className="desktop-settings-wrap">
        {/* 1. Active DaMail Server Status Card */}
        <section className="desktop-settings-section">
          <div className="desktop-settings-section-title">
            <div>
              <Typography.Text strong style={{ fontSize: 15 }}>
                {zh ? '当前连接的服务器' : 'Active Server'}
              </Typography.Text>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
                {zh
                  ? '通过本地安全回环网关代理请求，并使用 Windows DPAPI 加密隔离当前节点会话。'
                  : 'Proxied via the authenticated loopback gateway with Windows DPAPI session isolation.'}
              </Typography.Paragraph>
            </div>
            <Tag color="blue">{zh ? '本地安全网关' : 'Loopback Gateway'}</Tag>
          </div>

          {activeUrl ? (
            <div className="desktop-profile-row active" style={{ flexWrap: 'wrap' }}>
              <div style={{ minWidth: 220, flex: 1 }}>
                <Flex align="center" gap={8} wrap>
                  <CloudServerOutlined style={{ color: 'var(--ant-color-primary)', fontSize: 16 }} />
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
                  {zh ? '断开并返回登录页' : 'Disconnect to Login'}
                </Button>
              </Space>
            </div>
          ) : (
            <Typography.Text type="secondary">
              {zh ? '当前未连接任何 DaMail 服务器。' : 'No active DaMail server connected.'}
            </Typography.Text>
          )}
        </section>

        {/* 2. Saved Server Profiles Management */}
        <section className="desktop-settings-section">
          <div className="desktop-settings-section-title">
            <div>
              <Typography.Text strong style={{ fontSize: 15 }}>
                {zh ? '已保存的服务器节点' : 'Saved Server Nodes'}
              </Typography.Text>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
                {zh
                  ? '每个节点独立使用 Windows DPAPI 加密保存登录会话，支持多实例无刷新一键切换。'
                  : 'Each server node stores its session separately via Windows DPAPI encryption for instant switching.'}
              </Typography.Paragraph>
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {zh ? `共 ${profiles.length} 个节点` : `${profiles.length} node(s)`}
            </Typography.Text>
          </div>

          {profiles.length === 0 ? (
            <Typography.Text type="secondary">
              {zh ? '暂无已保存的服务器节点。' : 'No saved server profiles yet.'}
            </Typography.Text>
          ) : (
            profiles.map((p) => {
              const isActive = p.id === activeId;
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

        {/* 3. Runtime Mode & Phase 2 Standalone Reservation */}
        <section className="desktop-settings-section">
          <div className="desktop-settings-section-title" style={{ marginBottom: 8 }}>
            <Typography.Text strong style={{ fontSize: 15 }}>
              {zh ? '运行模式与架构预留' : 'Connection Mode & Roadmap'}
            </Typography.Text>
            <Tag color="gold">{zh ? 'Phase 2 规划中' : 'Phase 2 Planned'}</Tag>
          </div>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12.5, marginBottom: 10 }}>
            {zh
              ? '当前运行于模式 C（远程服务）：桌面端直接连接你部署在 NAS、Docker 或云服务器上的自托管 DaMail 服务端，邮件数据始终留在你的服务器。'
              : 'Currently running in Mode C (Remote Server): connects to your self-hosted DaMail server on NAS, Docker, or VPS while keeping mail data on your own host.'}
          </Typography.Paragraph>
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px dashed var(--ant-color-border)',
              background: 'var(--ant-color-fill-quaternary)',
            }}
          >
            <Flex align="center" justify="space-between" gap={8} wrap>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {zh
                  ? `本机独立服务（Phase 2 · 免 Docker 内置 Node + 便携 PostgreSQL 17，默认端口 ${desktopState.config.standalone.port}）架构槽位已预留。`
                  : `Standalone Local Engine (Phase 2 · Embedded Node + Portable PG17, default port ${desktopState.config.standalone.port}) slot is reserved.`}
              </Typography.Text>
              <Tag color="default">{zh ? `预留端口 ${desktopState.config.standalone.port}` : `Port ${desktopState.config.standalone.port}`}</Tag>
            </Flex>
          </div>
        </section>
      </div>

      {/* Add / Edit Server Profile Modal */}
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
    </SettingsPage>
  );
}
