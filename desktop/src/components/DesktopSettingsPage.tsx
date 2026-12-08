import {
  BugOutlined,
  CheckCircleOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  GithubOutlined,
  PlusOutlined,
  ReloadOutlined,
  SwapOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App,
  Button,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Space,
  Switch,
  Tag,
  Typography,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { SettingRow, SettingsPage } from '@web/components/SettingsPage';
import { getLocale } from '@web/i18n';
import { validateServerUrlInput } from '../bridge-helpers';
import { clearNonAuthQueries } from '../cache-helpers';
import { desktopApi } from '../desktop-api';
import type {
  CloseBehavior,
  DesktopState,
  DesktopUpdateInfo,
  ServerProbeResult,
  ServerProfile,
} from '../types';

interface DesktopSettingsPageProps {
  desktopState: DesktopState;
  onRefreshDesktopState: () => Promise<void>;
  onSwitchToAuth: () => void;
}

interface ProfileFormValues {
  name: string;
  url: string;
  note?: string;
}

export function DesktopSettingsPage({
  desktopState,
  onRefreshDesktopState,
  onSwitchToAuth,
}: DesktopSettingsPageProps) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const aboutRef = useRef<HTMLDivElement>(null);
  const zh = getLocale() === 'zh-CN';

  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<ServerProfile | null>(null);
  const [profileForm] = Form.useForm<ProfileFormValues>();
  const [probingModal, setProbingModal] = useState(false);
  const [modalProbe, setModalProbe] = useState<ServerProbeResult | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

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
  const profiles = desktopState.config.profiles;
  const activeId = desktopState.config.activeProfileId;

  return (
    <SettingsPage
      title={zh ? '桌面与服务连接' : 'Desktop & Server Connection'}
      description={
        zh
          ? '管理自托管 DaMail 服务器节点、Windows 托盘与通知、验证码助手及桌面客户端更新。'
          : 'Manage self-hosted DaMail server nodes, Windows tray & notifications, OTP helper, and desktop updates.'
      }
      extra={
        <Space>
          <Button icon={<SwapOutlined />} onClick={() => void handleDisconnect(false)}>
            {zh ? '切换服务器 / 账号' : 'Switch Server / Account'}
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openAddModal}>
            {zh ? '添加服务器' : 'Add Server'}
          </Button>
        </Space>
      }
    >
      <div className="desktop-settings-wrap">
        {/* 1. Server Profiles & Mode C */}
        <section className="desktop-settings-section">
          <div className="desktop-settings-section-title">
            <div>
              <Typography.Text strong style={{ fontSize: 15 }}>
                {zh ? '服务器节点（模式 C · 远程服务）' : 'Server Nodes (Mode C · Remote)'}
              </Typography.Text>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
                {zh
                  ? '每个节点独立使用 Windows DPAPI 加密保存登录会话，支持多实例无刷新一键切换。'
                  : 'Each server node stores its session separately via Windows DPAPI encryption.'}
              </Typography.Paragraph>
            </div>
            <Tag color="blue">{zh ? '本地安全网关' : 'Loopback Gateway'}</Tag>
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
                    <Button size="small" icon={<EditOutlined />} onClick={() => openEditModal(p)} />
                    <Popconfirm
                      title={zh ? '删除该服务器节点并清除其本地会话？' : 'Delete profile and clear local session?'}
                      onConfirm={() => void handleDeleteProfile(p.id)}
                    >
                      <Button size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  </Space>
                </div>
              );
            })
          )}

          <div
            style={{
              marginTop: 12,
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px dashed var(--ant-color-border)',
              background: 'var(--ant-color-fill-quaternary)',
            }}
          >
            <Flex align="center" justify="space-between" gap={8} wrap>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {zh
                  ? `模式二（本机独立运行 · 内置 Node + 便携 PG17，默认端口 ${desktopState.config.standalone.port}）架构槽位已预留。`
                  : `Mode 2 (Standalone Engine · Embedded Node + Portable PG17, port ${desktopState.config.standalone.port}) is reserved for Phase 2.`}
              </Typography.Text>
              <Tag color="gold">{zh ? 'Phase 2 规划中' : 'Phase 2 Planned'}</Tag>
            </Flex>
          </div>
        </section>

        {/* 2. Windows Integration & Global Hotkey */}
        <section className="desktop-settings-section">
          <Typography.Text strong style={{ fontSize: 15, display: 'block', marginBottom: 8 }}>
            {zh ? '窗口与 Windows 系统集成' : 'Window & Windows Integration'}
          </Typography.Text>
          <div className="setting-rows">
            <SettingRow
              title={zh ? '点击关闭按钮（×）行为' : 'Close Button Behavior'}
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

            <SettingRow
              title={zh ? 'Windows 开机自启动' : 'Launch at Windows Startup'}
              desc={zh ? '登录 Windows 时自动拉起 DaMail Desktop。' : 'Automatically launch DaMail Desktop at sign-in.'}
            >
              <Switch checked={desktopState.autostartActual} onChange={(c) => void handleAutostart(c)} />
            </SettingRow>

            <SettingRow
              title={zh ? '开机自启时静默驻留托盘' : 'Start Minimized on Autostart'}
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
        </section>

        {/* 3. Notifications & OTP Helper */}
        <section className="desktop-settings-section">
          <Typography.Text strong style={{ fontSize: 15, display: 'block', marginBottom: 8 }}>
            {zh ? 'Windows 原生通知与验证码助手' : 'Native Notifications & OTP Helper'}
          </Typography.Text>
          <div className="setting-rows">
            <SettingRow
              title={zh ? '启用桌面通知' : 'Enable Desktop Notifications'}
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
              title={zh ? '收到验证码时自动复制到剪贴板' : 'Auto-copy OTP to Clipboard'}
              desc={zh ? '仅在非免打扰且邮件未被判为危险时生效。' : 'Active only when not in DND and email is not flagged dangerous.'}
            >
              <Switch
                checked={n.autoCopyOtp}
                onChange={(v) => void handlePatchSettings({ notifications: { ...n, autoCopyOtp: v } })}
              />
            </SettingRow>
          </div>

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

        {/* 4. About DaMail Desktop & Community Derivative Compliance */}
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
              type={updateInfo.error ? 'info' : updateInfo.hasUpdate ? 'success' : 'success'}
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
