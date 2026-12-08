import {
  ArrowRightOutlined,
  CheckOutlined,
  CloudServerOutlined,
  DisconnectOutlined,
  DownOutlined,
  ExclamationCircleFilled,
  LockOutlined,
  ReloadOutlined,
  StopOutlined,
  SwapOutlined,
  UserOutlined,
  WarningFilled,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Dropdown, Flex, Form, Input, Segmented, Tag, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api, ApiError } from '@web/api';
import { getLocale, t } from '@web/i18n';
import { LangSwitch, LogoMark } from '@web/pages/auth/AuthForm';
import { fmtLeft, type ErrorKind, type Phase } from '@web/pages/auth/useAuthSubmit';
import '@web/pages/auth/auth.css';
import { validateServerUrlInput } from '../bridge-helpers';
import { clearNonAuthQueries } from '../cache-helpers';
import { desktopApi } from '../desktop-api';
import type { ConnectionMode, DesktopState, ServerProbeResult, ServerProfile } from '../types';

const stagger = (i: number) => ({ '--i': i }) as CSSProperties;
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const LOCK_MS = 10 * 60_000;

function useTypewriter(words: string[]) {
  const [text, setText] = useState(reducedMotion() ? words[0]! : '');
  useEffect(() => {
    if (reducedMotion()) {
      setText(words[0]!);
      return;
    }
    let i = 0;
    let len = 0;
    let deleting = false;
    let timer: ReturnType<typeof setTimeout>;
    const step = () => {
      const word = [...words[i % words.length]!];
      if (!deleting) {
        len++;
        setText(word.slice(0, len).join(''));
        if (len === word.length) {
          deleting = true;
          timer = setTimeout(step, 1600);
          return;
        }
        timer = setTimeout(step, 110);
      } else {
        len--;
        setText(word.slice(0, len).join(''));
        if (len === 0) {
          deleting = false;
          i++;
          timer = setTimeout(step, 300);
          return;
        }
        timer = setTimeout(step, 55);
      }
    };
    timer = setTimeout(step, 500);
    return () => clearTimeout(timer);
  }, [words]);
  return text;
}

function EnvelopeLine({ style }: { style?: CSSProperties }) {
  return (
    <div className="auth-enter" style={style}>
      <svg className="auth-envelope" viewBox="0 0 160 112" aria-hidden="true">
        <rect x="6" y="6" width="148" height="100" rx="12" />
        <path d="M10 14 L80 64 L150 14" />
        <path className="auth-envelope-fold" d="M10 102 L62 52 M150 102 L98 52" />
      </svg>
    </div>
  );
}

const ERROR_ICON: Record<ErrorKind, ReactNode> = {
  wrong: <WarningFilled />,
  locked: <StopOutlined />,
  network: <DisconnectOutlined />,
  other: <ExclamationCircleFilled />,
};

interface AuthErrorState {
  kind: ErrorKind;
  message: string;
  at: number;
}

interface FormValues {
  serverUrl: string;
  username?: string;
  password?: string;
}

interface DesktopAuthPageProps {
  desktopState: DesktopState;
  onRefreshDesktopState: () => Promise<void>;
  onEntered?: () => void;
}

/**
 * Native All-in-One Connection + Login page (100% visually aligned with upstream AuthPage + auth.css).
 * Merges remote server URL + live debounced probe + saved DPAPI session quick-enter + credentials
 * into a single frictionless React screen with zero full-page reload into <AppLayout>.
 */
export function DesktopAuthPage({
  desktopState,
  onRefreshDesktopState,
  onEntered,
}: DesktopAuthPageProps) {
  const qc = useQueryClient();
  const word = useTypewriter(t.auth.typeWords);
  const [form] = Form.useForm<FormValues>();
  const shakeRef = useRef<HTMLDivElement>(null);

  const profiles = desktopState.config.profiles;
  const initialProfile =
    profiles.find((p) => p.id === desktopState.config.activeProfileId) ?? profiles[0] ?? null;

  const [connMode, setConnMode] = useState<ConnectionMode>('remote');
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(initialProfile?.id ?? null);
  const [serverUrl, setServerUrl] = useState<string>(initialProfile?.url ?? '');
  const [probe, setProbe] = useState<ServerProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [forceCredentials, setForceCredentials] = useState(false);

  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<AuthErrorState | null>(null);
  const [lockUntil, setLockUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [caps, setCaps] = useState(false);
  const probeSeq = useRef(0);

  const zh = getLocale() === 'zh-CN';
  const setupMode = Boolean(probe?.ok && probe.needsSetup);
  const hasSavedSession = Boolean(probe?.ok && probe.loggedIn && probe.username && !forceCredentials);

  useEffect(() => {
    form.setFieldValue('serverUrl', serverUrl);
  }, [form, serverUrl]);

  // Shake form on credential error (matching upstream AuthForm.tsx)
  useEffect(() => {
    if (!error || error.kind === 'network') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    shakeRef.current?.animate(
      [
        { transform: 'translateX(0)' },
        { transform: 'translateX(-10px)' },
        { transform: 'translateX(8px)' },
        { transform: 'translateX(-5px)' },
        { transform: 'translateX(3px)' },
        { transform: 'translateX(0)' },
      ],
      { duration: 420, easing: 'ease-out' },
    );
  }, [error]);

  // Lockout countdown timer
  useEffect(() => {
    if (!lockUntil) return;
    const id = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= lockUntil) {
        setLockUntil(0);
        setError((e) => (e?.kind === 'locked' ? null : e));
        setPhase((p) => (p === 'error' ? 'idle' : p));
      }
    }, 1000);
    return () => clearInterval(id);
  }, [lockUntil]);

  const lockLeft = lockUntil ? Math.max(0, lockUntil - now) : 0;

  const runProbe = useCallback(async (raw: string, pid: string | null) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setProbe(null);
      setProbing(false);
      return;
    }
    const checked = validateServerUrlInput(trimmed);
    if (!checked.ok) {
      setProbing(false);
      setProbe({
        ok: false,
        normalizedUrl: trimmed,
        isDamail: false,
        latencyMs: 0,
        needsSetup: null,
        loggedIn: false,
        username: null,
        httpStatus: null,
        error: checked.error,
      });
      return;
    }

    const seq = ++probeSeq.current;
    setProbing(true);
    try {
      const res = await desktopApi.probeServer(checked.url, pid);
      if (seq !== probeSeq.current) return;
      setProbe(res);
    } catch (e) {
      if (seq !== probeSeq.current) return;
      setProbe({
        ok: false,
        normalizedUrl: checked.url,
        isDamail: false,
        latencyMs: 0,
        needsSetup: null,
        loggedIn: false,
        username: null,
        httpStatus: null,
        error: String(e),
      });
    } finally {
      if (seq === probeSeq.current) setProbing(false);
    }
  }, []);

  // Debounced silent connectivity probe whenever serverUrl changes
  useEffect(() => {
    if (connMode !== 'remote') return;
    const trimmed = serverUrl.trim();
    if (!trimmed) {
      setProbe(null);
      setProbing(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void runProbe(trimmed, selectedProfileId);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [connMode, serverUrl, selectedProfileId, runProbe]);

  const selectSavedProfile = (p: ServerProfile) => {
    setSelectedProfileId(p.id);
    setServerUrl(p.url);
    setForceCredentials(false);
    setError(null);
    setPhase('idle');
    form.setFieldValue('serverUrl', p.url);
  };

  const fail = (kind: ErrorKind, message: string) => {
    setError({ kind, message, at: Date.now() });
    setPhase('error');
    if (kind === 'locked') {
      setLockUntil(Date.now() + LOCK_MS);
      setNow(Date.now());
    }
    if (kind === 'wrong') {
      form.setFieldValue('password', '');
      setTimeout(() => form.getFieldInstance('password')?.focus?.(), 0);
    }
  };

  const completeEntry = async (startedAt: number) => {
    await wait(520 - (Date.now() - startedAt));
    setPhase('success');
    await wait(700);
    await clearNonAuthQueries(qc);
    await onRefreshDesktopState();
    await qc.invalidateQueries({ queryKey: ['auth'] });
    onEntered?.();
  };

  const handleQuickEnter = async () => {
    if (phase === 'loading' || phase === 'success') return;
    setPhase('loading');
    setError(null);
    const started = Date.now();
    try {
      const targetUrl = probe?.ok ? probe.normalizedUrl : serverUrl.trim();
      const res = await desktopApi.activateServer({
        profileId: selectedProfileId,
        url: targetUrl,
        clearSession: false,
      });
      if (!res.ok) {
        await wait(450 - (Date.now() - started));
        fail('network', res.error || (zh ? '无法连接到该 DaMail 服务器' : 'Unable to reach DaMail server'));
        return;
      }
      await completeEntry(started);
    } catch (e) {
      await wait(450 - (Date.now() - started));
      fail('network', (e as Error).message || String(e));
    }
  };

  const handleSubmit = async (values: FormValues) => {
    if (phase === 'loading' || phase === 'success' || lockLeft > 0) return;
    const rawUrl = (values.serverUrl || serverUrl).trim();
    const checked = validateServerUrlInput(rawUrl);
    if (!checked.ok) {
      fail('other', checked.error);
      return;
    }

    setPhase('loading');
    setError(null);
    const started = Date.now();

    try {
      const act = await desktopApi.activateServer({
        profileId: selectedProfileId,
        url: checked.url,
        clearSession: forceCredentials,
      });
      if (!act.ok) {
        setProbe(act);
        await wait(450 - (Date.now() - started));
        fail('network', act.error || (zh ? '无法连接到 DaMail 服务器' : 'Cannot reach DaMail server'));
        return;
      }

      const isSetup = Boolean(act.needsSetup);
      await api(isSetup ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST',
        body: isSetup
          ? { username: values.username, password: values.password, locale: getLocale() }
          : { username: values.username, password: values.password },
      });

      await completeEntry(started);
    } catch (e) {
      await wait(450 - (Date.now() - started));
      if (e instanceof ApiError) {
        if (e.status === 401) fail('wrong', e.message);
        else if (e.status === 429) fail('locked', e.message);
        else if (e.status >= 502 && e.status <= 504) fail('network', e.message);
        else fail('other', e.message);
        if (e.status === 409) void runProbe(checked.url, selectedProfileId);
      } else {
        fail('network', (e as Error).message || String(e));
      }
    }
  };

  const wrong = phase === 'error' && error?.kind === 'wrong';
  const busy = phase === 'loading' || phase === 'success';
  const submitLabel =
    phase === 'loading'
      ? setupMode
        ? t.auth.creating
        : t.auth.signingIn
      : phase === 'success'
        ? setupMode
          ? t.auth.created
          : t.auth.signedIn
        : setupMode
          ? t.auth.createAndEnter
          : t.auth.login;

  const profileMenuItems = profiles.map((p) => ({
    key: p.id,
    label: (
      <Flex vertical style={{ minWidth: 200 }}>
        <Typography.Text strong style={{ fontSize: 13 }}>
          {p.name}
        </Typography.Text>
        <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
          {p.url}
        </Typography.Text>
      </Flex>
    ),
    onClick: () => selectSavedProfile(p),
  }));

  return (
    <div className={`auth-page phase-${phase}`}>
      <div className="auth-topline" aria-hidden="true" />
      <section className="auth-side">
        <div className="auth-side-logo auth-enter" style={stagger(0)}>
          <LogoMark />
          DaMail
        </div>
        <EnvelopeLine style={stagger(1)} />
        <h1 className="auth-headline auth-enter" style={stagger(2)}>
          {t.auth.typeLead}{' '}
          <span className="auth-word">
            {word}
            <i className="auth-caret" aria-hidden="true" />
          </span>
          <br />
          {t.auth.typeTail}
        </h1>
        <ol className="auth-features">
          {t.auth.features.map((f, i) => (
            <li key={f.title} className="auth-enter" style={stagger(3 + i)}>
              <span className="auth-num">0{i + 1}</span>
              <span>
                <b>{f.title}</b>
                <span>{f.desc}</span>
              </span>
            </li>
          ))}
        </ol>
      </section>

      <main className="auth-main">
        <div className="desktop-auth-topbar">
          <Segmented<ConnectionMode>
            size="small"
            value={connMode}
            onChange={(val) => {
              setConnMode(val);
              setError(null);
              setPhase('idle');
            }}
            options={[
              { value: 'remote', label: zh ? '远程服务器' : 'Remote Server' },
              { value: 'standalone', label: zh ? '本机服务（Phase 2）' : 'Standalone (Phase 2)' },
            ]}
          />
          <LangSwitch />
        </div>

        {connMode === 'standalone' ? (
          <div className="auth-form auth-enter-form">
            <div className="auth-compact-logo">
              <LogoMark />
              DaMail
            </div>
            <h2 className="auth-title">{zh ? '本机独立运行模式' : 'Standalone Local Engine'}</h2>
            <p className="auth-subtitle">
              {zh
                ? '无需 Docker，在 Windows 本机直接启动内置 DaMail 服务与本地 MCP。'
                : 'Run DaMail locally on Windows with embedded runtime and local MCP without Docker.'}
            </p>
            <div className="desktop-standalone-card">
              <Flex align="center" justify="space-between" style={{ marginBottom: 10 }}>
                <Typography.Text strong>
                  {zh ? '内置 Node + 便携 PostgreSQL 17 Sidecar' : 'Embedded Node + Portable PostgreSQL 17'}
                </Typography.Text>
                <Tag color="gold">{zh ? 'Phase 2 规划中' : 'Phase 2 Planned'}</Tag>
              </Flex>
              <Typography.Paragraph type="secondary" style={{ fontSize: 13, marginBottom: 14 }}>
                {zh
                  ? `本机架构槽位（默认端口 ${desktopState.config.standalone.port}）已预留。当前 Phase 1 版本聚焦连接你已部署在 NAS / Docker / VPS 上的 DaMail 服务端。`
                  : `Local engine slot (default port ${desktopState.config.standalone.port}) is reserved for Phase 2. Switch back to Remote Server to connect your self-hosted DaMail server now.`}
              </Typography.Paragraph>
              <Button type="primary" block onClick={() => setConnMode('remote')}>
                {zh ? '返回连接远程服务器' : 'Back to Remote Server'}
              </Button>
            </div>
          </div>
        ) : (
          <div ref={shakeRef} className="auth-form auth-enter-form" data-phase={phase}>
            <div className="auth-compact-logo">
              <LogoMark />
              DaMail
            </div>
            <h2 className="auth-title">
              {setupMode ? t.auth.setupTitle : t.auth.welcome}
            </h2>
            <p className="auth-subtitle">
              {setupMode
                ? t.auth.setupHint
                : zh
                  ? '输入 DaMail 服务器地址并登录，已存节点自动保持加密会话。'
                  : 'Connect your self-hosted DaMail server with encrypted local session persistence.'}
            </p>

            {error && (
              <div
                key={error.at}
                className={`auth-alert auth-alert-${error.kind}`}
                role="alert"
                aria-live="assertive"
              >
                <span className="auth-alert-icon">{ERROR_ICON[error.kind]}</span>
                <div className="auth-alert-body">
                  <b>
                    {error.kind === 'wrong'
                      ? t.auth.errors.wrongTitle
                      : error.kind === 'locked'
                        ? t.auth.errors.lockedTitle
                        : error.kind === 'network'
                          ? t.auth.errors.networkTitle
                          : setupMode
                            ? t.auth.errors.setupTitle
                            : t.auth.errors.otherTitle}
                  </b>
                  <span>
                    {error.kind === 'wrong'
                      ? t.auth.errors.wrongDesc
                      : error.kind === 'locked'
                        ? t.auth.errors.lockedDesc
                        : error.message}
                  </span>
                </div>
                {error.kind === 'locked' && lockLeft > 0 && (
                  <span className="auth-alert-timer">{fmtLeft(lockLeft)}</span>
                )}
              </div>
            )}

            <Form
              form={form}
              layout="vertical"
              initialValues={{ serverUrl }}
              onFinish={handleSubmit}
              onValuesChange={() => {
                if (phase === 'error' && error?.kind === 'wrong') setPhase('idle');
              }}
              requiredMark={false}
              size="large"
              disabled={busy}
            >
              <Form.Item
                name="serverUrl"
                label={zh ? '服务器地址' : 'Server URL'}
                rules={[{ required: true, message: zh ? '请输入 DaMail 服务器地址' : 'Enter DaMail server URL' }]}
                style={{ marginBottom: 14 }}
              >
                <Input
                  variant="underlined"
                  prefix={<CloudServerOutlined />}
                  placeholder="http://192.168.1.10:8787 / https://mail.example.com"
                  value={serverUrl}
                  onChange={(e) => {
                    const next = e.target.value;
                    setServerUrl(next);
                    const matched = profiles.find((p) => p.url.toLowerCase() === next.trim().toLowerCase());
                    setSelectedProfileId(matched?.id ?? null);
                    setForceCredentials(false);
                  }}
                  suffix={
                    profiles.length > 0 ? (
                      <Dropdown menu={{ items: profileMenuItems }} trigger={['click']} placement="bottomRight">
                        <Button
                          type="text"
                          size="small"
                          style={{ paddingInline: 6, fontSize: 12 }}
                          onClick={(e) => e.preventDefault()}
                        >
                          {zh ? '已存节点' : 'Saved'} <DownOutlined style={{ fontSize: 10 }} />
                        </Button>
                      </Dropdown>
                    ) : undefined
                  }
                />
              </Form.Item>

              {/* Live connectivity probe feedback line */}
              <div className="desktop-probe-line" style={{ marginTop: -8, marginBottom: 14 }}>
                {probing ? (
                  <span className="desktop-probe-status loading">
                    <span className="desktop-probe-dot" />
                    <span>{zh ? '正在探测 DaMail 服务...' : 'Probing DaMail server...'}</span>
                  </span>
                ) : probe?.ok ? (
                  <span className="desktop-probe-status ok">
                    <span className="desktop-probe-dot" />
                    <span>
                      {zh
                        ? `已连通 · ${probe.latencyMs} ms${probe.needsSetup ? ' · 需初始化管理员' : ''}`
                        : `Connected · ${probe.latencyMs} ms${probe.needsSetup ? ' · Setup required' : ''}`}
                    </span>
                  </span>
                ) : probe && !probe.ok ? (
                  <Flex align="center" justify="space-between" gap={8} style={{ width: '100%' }}>
                    <span className="desktop-probe-status err" style={{ flex: 1 }}>
                      <span className="desktop-probe-dot" />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={probe.error ?? ''}>
                        {probe.error}
                      </span>
                    </span>
                    <Button
                      type="link"
                      size="small"
                      icon={<ReloadOutlined />}
                      style={{ padding: 0, height: 'auto', fontSize: 12 }}
                      onClick={() => void runProbe(serverUrl, selectedProfileId)}
                    >
                      {zh ? '重试' : 'Retry'}
                    </Button>
                  </Flex>
                ) : (
                  <span style={{ color: 'var(--ant-color-text-quaternary)' }}>
                    {zh ? '支持局域网 NAS、Docker 或 HTTPS 域名' : 'Supports LAN NAS, Docker, or HTTPS domain'}
                  </span>
                )}
              </div>

              {hasSavedSession && probe?.username ? (
                <div className="desktop-session-card">
                  <Flex align="center" justify="space-between" gap={12} style={{ marginBottom: 12 }}>
                    <div>
                      <Typography.Text strong style={{ display: 'block' }}>
                        {zh ? `已保持登录会话 · ${probe.username}` : `Saved session · ${probe.username}`}
                      </Typography.Text>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {zh ? '通过 Windows DPAPI 本地加密保存，无需重复输入密码' : 'Protected locally via Windows DPAPI'}
                      </Typography.Text>
                    </div>
                    <Tag color="success">{zh ? '已鉴权' : 'Active'}</Tag>
                  </Flex>
                  <Button
                    type="primary"
                    block
                    loading={phase === 'loading'}
                    color={phase === 'success' ? 'green' : 'primary'}
                    variant="solid"
                    icon={phase === 'success' ? <CheckOutlined className="auth-check" /> : undefined}
                    className={`auth-submit ${phase === 'success' ? 'is-success' : ''}`}
                    onClick={() => void handleQuickEnter()}
                  >
                    {phase === 'success'
                      ? t.auth.signedIn
                      : zh
                        ? `直接进入邮箱（${probe.username}）`
                        : `Enter Mailbox (${probe.username})`}
                    {phase !== 'loading' && phase !== 'success' && <ArrowRightOutlined className="auth-arrow" />}
                  </Button>
                  <Flex justify="center" style={{ marginTop: 8 }}>
                    <Button
                      type="link"
                      size="small"
                      icon={<SwapOutlined />}
                      onClick={() => {
                        setForceCredentials(true);
                        setError(null);
                        setPhase('idle');
                      }}
                    >
                      {zh ? '切换其他账号登录' : 'Sign in with another account'}
                    </Button>
                  </Flex>
                </div>
              ) : (
                <>
                  <Form.Item
                    name="username"
                    label={t.auth.username}
                    rules={[{ required: true, message: t.auth.usernameRequired }]}
                    validateStatus={wrong ? 'error' : undefined}
                  >
                    <Input
                      variant="underlined"
                      prefix={<UserOutlined />}
                      placeholder={t.auth.usernamePlaceholder}
                      autoComplete="username"
                    />
                  </Form.Item>
                  <Form.Item
                    name="password"
                    label={t.auth.password}
                    rules={[
                      { required: true, message: t.auth.passwordRequired },
                      ...(setupMode ? [{ min: 8, message: t.auth.passwordMin }] : []),
                    ]}
                    validateStatus={wrong ? 'error' : undefined}
                    extra={
                      caps ? (
                        <span className="auth-caps">
                          <WarningFilled /> {t.auth.capsLock}
                        </span>
                      ) : undefined
                    }
                  >
                    <Input.Password
                      variant="underlined"
                      prefix={<LockOutlined />}
                      placeholder={setupMode ? t.auth.setupPasswordPlaceholder : t.auth.passwordPlaceholder}
                      autoComplete={setupMode ? 'new-password' : 'current-password'}
                      onKeyDown={(e) => setCaps(e.getModifierState('CapsLock'))}
                      onKeyUp={(e) => setCaps(e.getModifierState('CapsLock'))}
                      onBlur={() => setCaps(false)}
                    />
                  </Form.Item>
                  <Button
                    type="primary"
                    htmlType="submit"
                    block
                    disabled={locked(lockLeft)}
                    loading={phase === 'loading'}
                    color={phase === 'success' ? 'green' : 'primary'}
                    variant="solid"
                    icon={phase === 'success' ? <CheckOutlined className="auth-check" /> : undefined}
                    className={`auth-submit ${phase === 'success' ? 'is-success' : ''}`}
                  >
                    {submitLabel}
                    {phase !== 'loading' && phase !== 'success' && <ArrowRightOutlined className="auth-arrow" />}
                  </Button>
                </>
              )}

              <div className={`auth-progress ${phase === 'loading' ? 'on' : ''}`} aria-hidden="true" />
              {phase === 'success' && <p className="auth-entering">{t.auth.entering}</p>}
            </Form>
          </div>
        )}

        <div className="auth-main-foot">
          DaMail Desktop v{desktopState.desktopVersion} · {t.auth.selfHosted}
        </div>
      </main>
    </div>
  );
}

function locked(lockLeft: number): boolean {
  return lockLeft > 0;
}
