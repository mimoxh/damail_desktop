import {
  CheckCircleOutlined,
  CloudServerOutlined,
  DeleteOutlined,
  DisconnectOutlined,
  EditOutlined,
  LinkOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App,
  Button,
  Divider,
  Flex,
  Input,
  Popconfirm,
  Tag,
  Typography,
} from 'antd';
import { useEffect, useState } from 'react';
import { useLocale } from '@web/i18n';
import { useMediaQuery } from '@web/hooks/viewport';
import { AuthForm, LangSwitch, LogoMark } from '@web/pages/auth/AuthForm';
import { useAuthSubmit, type AuthMode } from '@web/pages/auth/useAuthSubmit';
import '@web/pages/auth/auth.css';
import { mobileApi } from '../mobile-api';
import { localizeMobileError } from '../lib/mobile-errors';
import type { MobileState, ServerProbeResult, ServerProfile } from '../types';
import { SERVER_URL_PLACEHOLDER } from './MobileConnectionPage';

interface MobileAuthPageProps {
  mobileState: MobileState;
  needsSetup: boolean;
  onRefreshState: () => Promise<void>;
  onEntered: () => void;
}

/**
 * Unified mobile entry page combining Remote Server selection / probing with account login
 * on a single clean card built on upstream DaMail's auth visual language.
 */
export function MobileAuthPage({
  mobileState,
  needsSetup,
  onRefreshState,
  onEntered,
}: MobileAuthPageProps) {
  const zh = useLocale() === 'zh-CN';
  const { message } = App.useApp();
  const qc = useQueryClient();

  const profiles = mobileState.config.profiles;
  const activeId = mobileState.config.activeProfileId ?? null;
  const activeProfile = profiles.find((p) => p.id === activeId) ?? null;

  const [showAddForm, setShowAddForm] = useState(profiles.length === 0 || !activeProfile);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState(activeProfile?.url ?? '');
  const [nameInput, setNameInput] = useState(activeProfile?.name ?? '');
  const [probing, setProbing] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [probeResult, setProbeResult] = useState<ServerProbeResult | null>(null);

  const authMode: AuthMode = (probeResult?.needsSetup ?? needsSetup) ? 'setup' : 'login';
  const auth = useAuthSubmit(authMode);

  // When auth succeeds, notify parent shell immediately
  useEffect(() => {
    if (auth.phase === 'success') {
      const id = window.setTimeout(() => onEntered(), 920);
      return () => window.clearTimeout(id);
    }
  }, [auth.phase, onEntered]);

  const handleProbe = async (rawUrl?: string) => {
    const candidate = (rawUrl ?? urlInput).trim();
    if (!candidate) {
      message.warning(zh ? '请输入 DaMail 服务器地址' : 'Please enter a DaMail server URL.');
      return null;
    }
    setProbing(true);
    setProbeResult(null);
    try {
      // Only attach existing profile cookie if probing the exact unchanged URL of that profile
      const matched = editingId ? profiles.find((p) => p.id === editingId) : null;
      const sameUrl =
        matched &&
        matched.url.trim().replace(/\/+$/, '').toLowerCase() ===
          candidate.replace(/\/+$/, '').toLowerCase();
      const res = await mobileApi.probeServer(candidate, sameUrl ? matched?.id : null);
      setProbeResult(res);
      if (res.ok && res.isDamail) {
        setUrlInput(res.normalizedUrl);
        message.success(
          zh ? `已检测到 DaMail 服务（${res.latencyMs} ms）` : `DaMail detected (${res.latencyMs} ms)`,
        );
      } else if (res.error) {
        message.error(localizeMobileError(res.error, zh));
      }
      return res;
    } catch (e) {
      message.error(localizeMobileError(e, zh));
      return null;
    } finally {
      setProbing(false);
    }
  };

  const handleConnectInputServer = async () => {
    setConnecting(true);
    try {
      let res = probeResult;
      if (!res || !res.ok || !res.isDamail || res.normalizedUrl !== urlInput.trim().replace(/\/+$/, '')) {
        res = await handleProbe(urlInput);
      }
      if (!res || !res.ok || !res.isDamail) return;

      const saved = await mobileApi.saveProfile({
        id: editingId ?? undefined,
        name: nameInput.trim(),
        url: res.normalizedUrl,
      });
      await mobileApi.activateServer(saved.id);
      await onRefreshState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      setEditingId(null);
      setShowAddForm(false);

      if (res.loggedIn) {
        onEntered();
      }
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    } finally {
      setConnecting(false);
    }
  };

  const handleSelectSavedProfile = async (profile: ServerProfile) => {
    setConnecting(true);
    setProbeResult(null);
    try {
      const res = await mobileApi.probeServer(profile.url, profile.id);
      setProbeResult(res);
      if (!res.ok || !res.isDamail) {
        message.error(
          res.error
            ? localizeMobileError(res.error, zh)
            : zh
              ? '无法连接到该服务器'
              : 'Unable to reach this server.',
        );
        return;
      }
      await mobileApi.activateServer(profile.id);
      await onRefreshState();
      await qc.invalidateQueries({ queryKey: ['auth'] });
      setShowAddForm(false);
      if (res.loggedIn) {
        onEntered();
      }
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    } finally {
      setConnecting(false);
    }
  };

  const handleDeleteProfile = async (profile: ServerProfile) => {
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
      setProbeResult(null);
      setShowAddForm(true);
    } catch (e) {
      message.error(localizeMobileError(e, zh));
    }
  };

  const connectedReady = Boolean(activeProfile && !showAddForm);
  // Same single-column breakpoint as auth.css
  const compact = useMediaQuery('(max-width: 900px)');

  return (
    <div className={`auth-page mobile-auth-page phase-${auth.phase}`}>
      <div className="auth-topline" aria-hidden="true" />
      <main className="auth-main mobile-auth-main">
        <div className="mobile-auth-topbar">
          {connectedReady && compact ? (
            <span />
          ) : (
            <div className="auth-compact-logo">
              <LogoMark />
              <span>DaMail</span>
            </div>
          )}
          <LangSwitch />
        </div>

        <div className="mobile-auth-container">
          {/* Active server summary bar when connected */}
          {connectedReady && activeProfile && (
            <div className="mobile-active-server-card">
              <Flex align="center" justify="space-between" gap={8}>
                <Flex align="center" gap={8} style={{ minWidth: 0, flex: 1 }}>
                  <CloudServerOutlined style={{ color: 'var(--ant-color-primary)', fontSize: 16, flex: 'none' }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Typography.Text strong ellipsis style={{ display: 'block', fontSize: 13.5 }}>
                      {activeProfile.name}
                    </Typography.Text>
                    <Typography.Text type="secondary" ellipsis style={{ display: 'block', fontSize: 12 }}>
                      {activeProfile.url}
                    </Typography.Text>
                  </div>
                </Flex>
                <Flex gap={4} style={{ flex: 'none' }}>
                  <Button
                    size="small"
                    onClick={() => {
                      setEditingId(null);
                      setUrlInput('');
                      setNameInput('');
                      setProbeResult(null);
                      setShowAddForm(true);
                    }}
                  >
                    {zh ? '切换服务器' : 'Switch'}
                  </Button>
                  <Button
                    size="small"
                    type="text"
                    icon={<DisconnectOutlined />}
                    aria-label={zh ? '断开连接' : 'Disconnect'}
                    onClick={() => void handleDisconnect()}
                  />
                </Flex>
              </Flex>
            </div>
          )}

          {/* Server connection selector / input panel */}
          {!connectedReady && (
            <div className="mobile-server-panel">
              <h2 className="auth-title" style={{ marginBottom: 4 }}>
                {zh ? '连接 DaMail 服务器' : 'Connect to DaMail'}
              </h2>
              <p className="auth-subtitle" style={{ marginBottom: 16 }}>
                {zh ? '连接到你的 DaMail 服务器。' : 'Connect to your DaMail server.'}
              </p>

              {profiles.length > 0 && (
                <div className="mobile-saved-servers">
                  <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
                    {zh ? '已保存的服务器' : 'Saved Servers'}
                  </Typography.Text>
                  <Flex vertical gap={8}>
                    {profiles.map((p) => {
                      const isCurrent = p.id === activeId;
                      return (
                        <div key={p.id} className={`mobile-server-item${isCurrent ? ' is-active' : ''}`}>
                          <button
                            type="button"
                            className="mobile-server-item-main"
                            disabled={connecting}
                            onClick={() => void handleSelectSavedProfile(p)}
                          >
                            <Flex align="center" gap={6}>
                              <Typography.Text strong ellipsis>
                                {p.name}
                              </Typography.Text>
                              {isCurrent && (
                                <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                                  {zh ? '当前' : 'Active'}
                                </Tag>
                              )}
                            </Flex>
                            <Typography.Text type="secondary" ellipsis style={{ fontSize: 12 }}>
                              {p.url}
                            </Typography.Text>
                          </button>
                          <Flex gap={2} style={{ flex: 'none' }}>
                            <Button
                              type="text"
                              icon={<EditOutlined />}
                              aria-label={zh ? '编辑' : 'Edit'}
                              onClick={() => {
                                setEditingId(p.id);
                                setUrlInput(p.url);
                                setNameInput(p.name);
                                setProbeResult(null);
                              }}
                            />
                            <Popconfirm
                              title={zh ? `确认删除「${p.name}」？` : `Delete "${p.name}"?`}
                              onConfirm={() => void handleDeleteProfile(p)}
                            >
                              <Button
                                type="text"
                                danger
                                icon={<DeleteOutlined />}
                                aria-label={zh ? '删除' : 'Delete'}
                              />
                            </Popconfirm>
                          </Flex>
                        </div>
                      );
                    })}
                  </Flex>
                  <Divider style={{ margin: '14px 0' }} plain>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {editingId
                        ? zh
                          ? '编辑服务器'
                          : 'Edit Server'
                        : zh
                          ? '或添加新服务器'
                          : 'Or connect a new server'}
                    </Typography.Text>
                  </Divider>
                </div>
              )}

              <Flex vertical gap={10}>
                <div>
                  <Typography.Text style={{ fontSize: 13, display: 'block', marginBottom: 4 }}>
                    {zh ? '服务器地址' : 'Server URL'}
                  </Typography.Text>
                  <Input
                    size="large"
                    prefix={<LinkOutlined />}
                    placeholder={SERVER_URL_PLACEHOLDER}
                    value={urlInput}
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    onChange={(e) => {
                      setUrlInput(e.target.value);
                      setProbeResult(null);
                    }}
                    onPressEnter={() => void handleConnectInputServer()}
                  />
                </div>

                <div>
                  <Typography.Text style={{ fontSize: 13, display: 'block', marginBottom: 4 }}>
                    {zh ? '显示名称（可选）' : 'Display Name (optional)'}
                  </Typography.Text>
                  <Input
                    size="large"
                    placeholder={zh ? '例如：家庭邮箱 / 公司邮箱' : 'e.g. Home / Work'}
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    onPressEnter={() => void handleConnectInputServer()}
                  />
                </div>

                {probeResult?.redirectedUrl && (
                  <Alert
                    type="warning"
                    showIcon
                    title={
                      zh
                        ? `服务器重定向至 ${probeResult.redirectedUrl}`
                        : `Server redirected to ${probeResult.redirectedUrl}`
                    }
                    action={
                      <Button
                        size="small"
                        onClick={() => {
                          const target = probeResult.redirectedUrl!;
                          setUrlInput(target);
                          setProbeResult(null);
                          void handleProbe(target);
                        }}
                      >
                        {zh ? '采用并重试' : 'Adopt'}
                      </Button>
                    }
                  />
                )}

                {probeResult && !probeResult.ok && !probeResult.redirectedUrl && probeResult.error && (
                  <Alert
                    type="error"
                    showIcon
                    title={localizeMobileError(probeResult.error, zh)}
                  />
                )}

                {probeResult?.ok && (
                  <Alert
                    type="success"
                    showIcon
                    icon={<CheckCircleOutlined />}
                    title={
                      zh
                        ? `服务连通正常（${probeResult.latencyMs} ms）`
                        : `Server reachable (${probeResult.latencyMs} ms)`
                    }
                  />
                )}

                <Flex gap={8} style={{ marginTop: 4 }}>
                  <Button
                    size="large"
                    icon={<ReloadOutlined />}
                    loading={probing}
                    onClick={() => void handleProbe()}
                  >
                    {zh ? '测通' : 'Test'}
                  </Button>
                  <Button
                    type="primary"
                    size="large"
                    block
                    icon={editingId ? <CheckCircleOutlined /> : <PlusOutlined />}
                    loading={connecting}
                    onClick={() => void handleConnectInputServer()}
                  >
                    {editingId
                      ? zh
                        ? '保存并连接'
                        : 'Save & Connect'
                      : zh
                        ? '连接并登录'
                        : 'Connect & Sign In'}
                  </Button>
                </Flex>

                {activeProfile && (
                  <Button type="text" block onClick={() => setShowAddForm(false)}>
                    {zh ? '返回当前服务器登录' : 'Back to current server login'}
                  </Button>
                )}
              </Flex>
            </div>
          )}

          {/* Account sign-in / setup form rendered seamlessly on the same page once connected */}
          {connectedReady && <AuthForm auth={auth} mode={authMode} compact={compact} />}
        </div>

        <div className="auth-main-foot" style={{ marginTop: 18 }}>
          {zh
            ? '社区客户端 · 登录会话仅保存在你的设备本地'
            : 'Community client · Sessions stay encrypted on your device'}
        </div>
      </main>
    </div>
  );
}
