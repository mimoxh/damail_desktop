import {
  CheckCircleOutlined,
  DeleteOutlined,
  DisconnectOutlined,
  EditOutlined,
  PlusOutlined,
  SwapOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Card,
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
import { SettingRow, SettingsPage } from '@web/components/SettingsPage';
import { useLocale } from '@web/i18n';
import { mobileApi } from '../mobile-api';
import { localizeMobileError } from '../lib/mobile-errors';
import type { MobileState, ServerProbeResult, ServerProfile } from '../types';

export const SERVER_URL_PLACEHOLDER = 'https://mail.example.com';

interface MobileConnectionPageProps {
  mobileState: MobileState;
  serverOffline: boolean;
  onRefreshState: () => Promise<void>;
  onRetrySync: () => Promise<void>;
  onSwitchToAuth: () => void;
}

export function MobileConnectionPage({
  mobileState,
  serverOffline,
  onRefreshState,
  onRetrySync,
  onSwitchToAuth,
}: MobileConnectionPageProps) {
  const { message } = App.useApp();
  const zh = useLocale() === 'zh-CN';
  const [form] = Form.useForm<{ name: string; url: string; note: string }>();

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ServerProfile | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ServerProbeResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  const activeId = mobileState.config.activeProfileId ?? null;
  const profiles = mobileState.config.profiles;

  const openAdd = () => {
    setEditing(null);
    setProbeResult(null);
    form.resetFields();
    setModalOpen(true);
  };

  const openEdit = (profile: ServerProfile) => {
    setEditing(profile);
    setProbeResult(null);
    form.setFieldsValue({ name: profile.name, url: profile.url, note: profile.note });
    setModalOpen(true);
  };

  const handleTestModalUrl = async () => {
    const rawUrl = String(form.getFieldValue('url') ?? '').trim();
    if (!rawUrl) {
      message.warning(zh ? '请先输入服务器地址' : 'Please enter a server URL first.');
      return;
    }
    setProbing(true);
    setProbeResult(null);
    try {
      // Never pass old profileId when probing a different URL so cookies stay origin-isolated
      const sameUrl =
        editing &&
        editing.url.trim().replace(/\/+$/, '').toLowerCase() ===
          rawUrl.replace(/\/+$/, '').toLowerCase();
      const res = await mobileApi.probeServer(rawUrl, sameUrl ? editing?.id : null);
      setProbeResult(res);
      if (res.ok && res.isDamail) {
        form.setFieldValue('url', res.normalizedUrl);
        message.success(
          zh ? `连接成功（${res.latencyMs} ms）` : `Connected (${res.latencyMs} ms)`,
        );
      } else if (res.error) {
        message.error(localizeMobileError(res.error, zh));
      }
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    } finally {
      setProbing(false);
    }
  };

  const handleSave = async () => {
    const values = await form.validateFields();
    setSaving(true);
    try {
      const saved = await mobileApi.saveProfile({
        id: editing?.id,
        name: values.name?.trim() || '',
        url: values.url.trim(),
        note: values.note?.trim() || '',
      });
      await onRefreshState();
      setModalOpen(false);
      message.success(
        editing
          ? zh
            ? `已更新服务器「${saved.name}」`
            : `Updated server "${saved.name}"`
          : zh
            ? `已添加服务器「${saved.name}」`
            : `Added server "${saved.name}"`,
      );
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    } finally {
      setSaving(false);
    }
  };

  const handleActivate = async (profile: ServerProfile) => {
    setSwitchingId(profile.id);
    try {
      const probe = await mobileApi.probeServer(profile.url, profile.id);
      if (!probe.ok || !probe.isDamail) {
        message.error(
          probe.error
            ? localizeMobileError(probe.error, zh)
            : zh
              ? '无法连接到该服务器'
              : 'Unable to connect to this server.',
        );
        return;
      }
      await mobileApi.activateServer(profile.id);
      await onRefreshState();
      message.success(
        zh ? `已切换到「${profile.name}」` : `Switched to "${profile.name}"`,
      );
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    } finally {
      setSwitchingId(null);
    }
  };

  const handleQuickTest = async (profile: ServerProfile) => {
    setTestingId(profile.id);
    try {
      const probe = await mobileApi.probeServer(profile.url, profile.id);
      if (probe.ok && probe.isDamail) {
        message.success(
          zh
            ? `「${profile.name}」连通正常（${probe.latencyMs} ms）`
            : `"${profile.name}" is reachable (${probe.latencyMs} ms)`,
        );
      } else {
        message.error(localizeMobileError(probe.error, zh));
      }
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = async (profile: ServerProfile) => {
    try {
      await mobileApi.deleteProfile(profile.id);
      await onRefreshState();
      message.success(zh ? `已删除「${profile.name}」` : `Removed "${profile.name}"`);
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    }
  };

  const handleDisconnect = async () => {
    try {
      await mobileApi.disconnectServer();
      await onRefreshState();
      onSwitchToAuth();
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    }
  };

  return (
    <SettingsPage
      title={zh ? '服务连接' : 'Server Connection'}
      description={
        zh
          ? '管理已保存的远程 DaMail 服务器连接。'
          : 'Manage your saved remote DaMail server connections.'
      }
      extra={
        <Button type="primary" icon={<PlusOutlined />} onClick={openAdd}>
          {zh ? '添加服务器' : 'Add Server'}
        </Button>
      }
    >
      <Flex vertical gap={16} style={{ maxWidth: 880 }}>
        {serverOffline && (
          <Alert
            type="warning"
            showIcon
            title={
              zh
                ? '当前与 DaMail 服务器的连接已中断'
                : 'Connection to the active DaMail server is interrupted'
            }
            action={
              <Button size="small" onClick={() => void onRetrySync()}>
                {zh ? '重试' : 'Retry'}
              </Button>
            }
          />
        )}

        <Card
          size="small"
          title={zh ? '当前连接' : 'Active Connection'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          <div className="setting-rows">
            <SettingRow
              title={
                <Flex align="center" gap={8} wrap>
                  <span>
                    {mobileState.activeProfileName ||
                      (zh ? '未连接服务器' : 'Not Connected')}
                  </span>
                  {mobileState.activeServerUrl && (
                    <Tag color={serverOffline ? 'warning' : 'success'} style={{ marginInlineEnd: 0 }}>
                      {serverOffline
                        ? zh
                          ? '连接中断'
                          : 'Offline'
                        : zh
                          ? '已连接'
                          : 'Connected'}
                    </Tag>
                  )}
                </Flex>
              }
              desc={mobileState.activeServerUrl || undefined}
            >
              <Space wrap>
                <Button icon={<SwapOutlined />} onClick={onSwitchToAuth}>
                  {zh ? '切换' : 'Switch'}
                </Button>
                {mobileState.activeServerUrl && (
                  <Popconfirm
                    title={zh ? '确认断开当前服务器连接？' : 'Disconnect from current server?'}
                    onConfirm={() => void handleDisconnect()}
                  >
                    <Button danger icon={<DisconnectOutlined />}>
                      {zh ? '断开' : 'Disconnect'}
                    </Button>
                  </Popconfirm>
                )}
              </Space>
            </SettingRow>
          </div>
        </Card>

        <Card
          size="small"
          title={zh ? '已保存的服务器' : 'Saved Servers'}
          styles={{ body: { paddingBlock: 0 } }}
        >
          {profiles.length === 0 ? (
            <div className="mobile-empty-row">
              {zh ? '暂未保存任何远程服务器' : 'No remote servers saved yet'}
            </div>
          ) : (
            <div className="setting-rows">
              {profiles.map((p) => {
                const isActive = p.id === activeId;
                return (
                  <SettingRow
                    key={p.id}
                    title={
                      <Flex align="center" gap={8} wrap>
                        <span>{p.name}</span>
                        {isActive && (
                          <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                            {zh ? '当前使用' : 'Active'}
                          </Tag>
                        )}
                      </Flex>
                    }
                    desc={p.note ? `${p.url} · ${p.note}` : p.url}
                  >
                    <Flex align="center" gap={4} wrap>
                      {!isActive && (
                        <Button
                          type="primary"
                          loading={switchingId === p.id}
                          onClick={() => void handleActivate(p)}
                        >
                          {zh ? '连接' : 'Connect'}
                        </Button>
                      )}
                      <Button
                        type="text"
                        icon={<SyncOutlined spin={testingId === p.id} />}
                        aria-label={zh ? '测试连接' : 'Test connection'}
                        onClick={() => void handleQuickTest(p)}
                      />
                      <Button
                        type="text"
                        icon={<EditOutlined />}
                        aria-label={zh ? '编辑' : 'Edit'}
                        onClick={() => openEdit(p)}
                      />
                      <Popconfirm
                        title={
                          zh
                            ? `确认删除「${p.name}」并清除其登录状态？`
                            : `Remove "${p.name}" and clear its saved session?`
                        }
                        onConfirm={() => void handleDelete(p)}
                      >
                        <Button
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          aria-label={zh ? '删除' : 'Delete'}
                        />
                      </Popconfirm>
                    </Flex>
                  </SettingRow>
                );
              })}
            </div>
          )}
        </Card>
      </Flex>

      <Modal
        open={modalOpen}
        title={
          editing
            ? zh
              ? '编辑服务器'
              : 'Edit Server'
            : zh
              ? '添加远程服务器'
              : 'Add Remote Server'
        }
        onCancel={() => setModalOpen(false)}
        onOk={() => void handleSave()}
        confirmLoading={saving}
        okText={zh ? '保存' : 'Save'}
        cancelText={zh ? '取消' : 'Cancel'}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" style={{ marginTop: 12 }}>
          <Form.Item
            label={zh ? '服务器地址' : 'Server URL'}
            name="url"
            rules={[
              {
                required: true,
                message: zh ? '请输入 DaMail 服务器地址' : 'Please enter a server URL',
              },
            ]}
          >
            <Input
              placeholder={SERVER_URL_PLACEHOLDER}
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              onChange={() => setProbeResult(null)}
            />
          </Form.Item>

          <Flex justify="space-between" align="center" gap={8} style={{ marginBottom: 14 }}>
            <Button
              icon={<CheckCircleOutlined />}
              loading={probing}
              onClick={() => void handleTestModalUrl()}
            >
              {zh ? '测试连通性' : 'Test Connection'}
            </Button>
            {probeResult?.ok && (
              <Typography.Text type="success" style={{ fontSize: 12.5 }}>
                {zh
                  ? `连通正常 · ${probeResult.latencyMs} ms`
                  : `Reachable · ${probeResult.latencyMs} ms`}
              </Typography.Text>
            )}
          </Flex>

          {probeResult?.redirectedUrl && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 14 }}
              title={
                zh
                  ? `服务器重定向至 ${probeResult.redirectedUrl}`
                  : `Redirected to ${probeResult.redirectedUrl}`
              }
              action={
                <Button
                  size="small"
                  onClick={() => {
                    form.setFieldValue('url', probeResult.redirectedUrl);
                    setProbeResult(null);
                  }}
                >
                  {zh ? '采用新地址' : 'Use URL'}
                </Button>
              }
            />
          )}

          <Form.Item label={zh ? '显示名称（可选）' : 'Display Name (optional)'} name="name">
            <Input placeholder={zh ? '例如：公司邮箱 / 家庭服务器' : 'e.g. Work / Home Server'} />
          </Form.Item>

          <Form.Item label={zh ? '备注（可选）' : 'Note (optional)'} name="note">
            <Input placeholder={zh ? '可选备注信息' : 'Optional note'} />
          </Form.Item>
        </Form>
      </Modal>
    </SettingsPage>
  );
}
