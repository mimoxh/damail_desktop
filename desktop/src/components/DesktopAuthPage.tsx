import {
  ArrowRightOutlined,
  CheckOutlined,
  CloudServerOutlined,
  DesktopOutlined,
  DisconnectOutlined,
  DownOutlined,
  ExclamationCircleFilled,
  FileTextOutlined,
  ImportOutlined,
  LockOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  StopOutlined,
  SwapOutlined,
  UserOutlined,
  WarningFilled,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Drawer, Dropdown, Flex, Form, Input, InputNumber, Modal, Segmented, Space, Tag, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api, ApiError } from '@web/api';
import { getLocale, t } from '@web/i18n';
import { LangSwitch, LogoMark } from '@web/pages/auth/AuthForm';
import { fmtLeft, type ErrorKind, type Phase } from '@web/pages/auth/useAuthSubmit';
import '@web/pages/auth/auth.css';
import {
  isInsecureRemoteHttpUrl,
  SERVER_URL_PLACEHOLDER,
  validateServerUrlInput,
} from '../bridge-helpers';
import { clearNonAuthQueries } from '../cache-helpers';
import { desktopApi } from '../desktop-api';
import { localizeDesktopError } from '../lib/desktop-errors';
import {
  formatStandaloneStatusLabel,
  isStandaloneBusy,
  shouldAutoStartStandalone,
  validateMasterKeyInput,
  validateStandalonePortInput,
} from '../standalone-helpers';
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
  serverUrl?: string;
  username?: string;
  password?: string;
}

interface LoginCredentialsFieldsProps {
  setupMode: boolean;
  wrong: boolean;
  caps: boolean;
  onCapsChange: (caps: boolean) => void;
  lockLeft: number;
  phase: Phase;
  submitLabel: string;
}

/** Shared username / password / submit fields used by both Local Service and Remote Server auth views (m-14). */
function LoginCredentialsFields({
  setupMode,
  wrong,
  caps,
  onCapsChange,
  lockLeft,
  phase,
  submitLabel,
}: LoginCredentialsFieldsProps) {
  return (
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
          onKeyDown={(e) => onCapsChange(e.getModifierState('CapsLock'))}
          onKeyUp={(e) => onCapsChange(e.getModifierState('CapsLock'))}
          onBlur={() => onCapsChange(false)}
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
  );
}

interface DesktopAuthPageProps {
  desktopState: DesktopState;
  skipAutoStartStandalone?: boolean;
  onResetSkipAutoStartStandalone?: () => void;
  onRefreshDesktopState: () => Promise<void>;
  onEntered?: () => void;
}

/**
 * Native All-in-One Connection + Login page (100% visually aligned with upstream AuthPage + auth.css).
 * Supports seamless dual-mode operation:
 * - Remote Server: live debounced probe + multi-server selector + DPAPI saved session quick-enter
 * - Standalone Local Engine: zero-Docker portable PostgreSQL 17 + embedded Node.js 22 with live
 *   stage status, automatic first-run admin setup detection, port conflict recovery, and DPAPI auto-login
 */
export function DesktopAuthPage({
  desktopState,
  skipAutoStartStandalone = false,
  onResetSkipAutoStartStandalone,
  onRefreshDesktopState,
  onEntered,
}: DesktopAuthPageProps) {
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const word = useTypewriter(t.auth.typeWords);
  const [form] = Form.useForm<FormValues>();
  const shakeRef = useRef<HTMLDivElement>(null);
  const confirmedHttpUrlsRef = useRef<Set<string>>(new Set());

  const standaloneSupported = desktopState.standaloneSupported ?? true;
  const profiles = desktopState.config.profiles;
  const initialProfile =
    profiles.find((p) => p.id === desktopState.config.activeProfileId) ?? profiles[0] ?? null;

  const [connMode, setConnMode] = useState<ConnectionMode>(
    standaloneSupported ? desktopState.config.mode : 'remote',
  );
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(initialProfile?.id ?? null);
  const [serverUrl, setServerUrl] = useState<string>(initialProfile?.url ?? '');
  const [remoteProbe, setRemoteProbe] = useState<ServerProbeResult | null>(null);
  const [probingRemote, setProbingRemote] = useState(false);

  const [standaloneProbe, setStandaloneProbe] = useState<ServerProbeResult | null>(null);
  const [probingStandalone, setProbingStandalone] = useState(false);
  const [standalonePortInput, setStandalonePortInput] = useState<number>(
    desktopState.config.standalone.port,
  );
  const [showPortEdit, setShowPortEdit] = useState(false);
  const [startingStandalone, setStartingStandalone] = useState(false);
  const [logsDrawerOpen, setLogsDrawerOpen] = useState(false);
  const [engineLogs, setEngineLogs] = useState<string[]>([]);
  const [importKeyModalOpen, setImportKeyModalOpen] = useState(false);
  const [importKeyInput, setImportKeyInput] = useState('');
  const [importingKey, setImportingKey] = useState(false);

  const [forceCredentials, setForceCredentials] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<AuthErrorState | null>(null);
  const [lockUntil, setLockUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [caps, setCaps] = useState(false);
  const probeSeq = useRef(0);
  const autoStartAttemptedRef = useRef(false);

  const zh = getLocale() === 'zh-CN';
  const standaloneInfo = desktopState.standalone;
  const standaloneStatus = standaloneInfo.status;
  const standaloneRunning = standaloneSupported && standaloneStatus.state === 'running';
  const standaloneBusy = standaloneSupported && (startingStandalone || isStandaloneBusy(standaloneStatus));
  const effectiveConnMode: ConnectionMode = standaloneSupported ? connMode : 'remote';

  useEffect(() => {
    if (!standaloneSupported && connMode !== 'remote') {
      setConnMode('remote');
    }
  }, [standaloneSupported, connMode]);

  const activeProbe = effectiveConnMode === 'standalone' ? standaloneProbe : remoteProbe;
  const setupMode = Boolean(activeProbe?.ok && activeProbe.needsSetup);
  const hasSavedSession = Boolean(
    activeProbe?.ok && activeProbe.loggedIn && activeProbe.username && !forceCredentials,
  );

  useEffect(() => {
    setStandalonePortInput(desktopState.config.standalone.port);
  }, [desktopState.config.standalone.port]);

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

  const runRemoteProbe = useCallback(
    async (raw: string, pid: string | null) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        setRemoteProbe(null);
        setProbingRemote(false);
        return;
      }
      const checked = validateServerUrlInput(trimmed, zh);
      if (!checked.ok) {
        setProbingRemote(false);
        setRemoteProbe({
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
      setProbingRemote(true);
      try {
        const res = await desktopApi.probeServer(checked.url, pid);
        if (seq !== probeSeq.current) return;
        setRemoteProbe(res);
      } catch (e) {
        if (seq !== probeSeq.current) return;
        setRemoteProbe({
          ok: false,
          normalizedUrl: checked.url,
          isDamail: false,
          latencyMs: 0,
          needsSetup: null,
          loggedIn: false,
          username: null,
          httpStatus: null,
          error: localizeDesktopError(e, zh),
        });
      } finally {
        if (seq === probeSeq.current) setProbingRemote(false);
      }
    },
    [zh],
  );

  const runStandaloneProbe = useCallback(async () => {
    setProbingStandalone(true);
    try {
      const res = await desktopApi.probeStandalone();
      setStandaloneProbe(res);
    } catch (e) {
      setStandaloneProbe({
        ok: false,
        normalizedUrl: `http://127.0.0.1:${desktopState.config.standalone.port}`,
        isDamail: false,
        latencyMs: 0,
        needsSetup: null,
        loggedIn: false,
        username: null,
        httpStatus: null,
        error: localizeDesktopError(e, zh),
      });
    } finally {
      setProbingStandalone(false);
    }
  }, [desktopState.config.standalone.port, zh]);

  const handleStartStandalone = useCallback(
    async (overridePort?: number) => {
      const targetPort = overridePort ?? standalonePortInput;
      const checked = validateStandalonePortInput(targetPort, zh);
      if (!checked.ok) {
        setError({ kind: 'other', message: checked.error, at: Date.now() });
        setPhase('error');
        return;
      }
      onResetSkipAutoStartStandalone?.();
      setStartingStandalone(true);
      setError(null);
      setPhase('idle');
      try {
        await desktopApi.standaloneStart(checked.port);
        await onRefreshDesktopState();
        await runStandaloneProbe();
        setShowPortEdit(false);
      } catch (e) {
        const msg = localizeDesktopError(e, zh);
        setError({ kind: 'network', message: msg, at: Date.now() });
        setPhase('error');
        await onRefreshDesktopState();
      } finally {
        setStartingStandalone(false);
      }
    },
    [onRefreshDesktopState, onResetSkipAutoStartStandalone, runStandaloneProbe, standalonePortInput, zh],
  );

  // Debounced silent connectivity probe whenever remote serverUrl changes
  useEffect(() => {
    if (effectiveConnMode !== 'remote') return;
    const trimmed = serverUrl.trim();
    if (!trimmed) {
      setRemoteProbe(null);
      setProbingRemote(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void runRemoteProbe(trimmed, selectedProfileId);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [effectiveConnMode, serverUrl, selectedProfileId, runRemoteProbe]);

  // When Standalone tab is active: auto-start if stopped (unless user explicitly stopped the engine),
  // or probe immediately when running
  useEffect(() => {
    if (!standaloneSupported || effectiveConnMode !== 'standalone') {
      autoStartAttemptedRef.current = false;
      return;
    }
    if (standaloneStatus.state === 'running') {
      void runStandaloneProbe();
      return;
    }
    if (
      shouldAutoStartStandalone({
        connMode: effectiveConnMode,
        statusState: standaloneStatus.state,
        runtimeAvailable: standaloneInfo.runtimeAvailable,
        starting: startingStandalone,
        attempted: autoStartAttemptedRef.current,
        skipAutoStart: skipAutoStartStandalone,
      })
    ) {
      autoStartAttemptedRef.current = true;
      void handleStartStandalone(desktopState.config.standalone.port);
    }
  }, [
    standaloneSupported,
    effectiveConnMode,
    standaloneStatus.state,
    standaloneInfo.runtimeAvailable,
    startingStandalone,
    skipAutoStartStandalone,
    desktopState.config.standalone.port,
    handleStartStandalone,
    runStandaloneProbe,
  ]);

  const refreshEngineLogs = useCallback(async () => {
    try {
      const lines = await desktopApi.standaloneGetLogs();
      setEngineLogs(lines);
    } catch {
      setEngineLogs([]);
    }
  }, []);

  const openLogsDrawer = () => {
    setLogsDrawerOpen(true);
    void refreshEngineLogs();
  };

  // Auto-refresh service logs every 2s while drawer is open (m-15)
  useEffect(() => {
    if (!logsDrawerOpen) return;
    void refreshEngineLogs();
    const timer = window.setInterval(() => {
      void refreshEngineLogs();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [logsDrawerOpen, refreshEngineLogs]);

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

  const confirmInsecureHttpIfNeeded = useCallback(
    async (targetUrl: string): Promise<boolean> => {
      if (!isInsecureRemoteHttpUrl(targetUrl)) return true;
      const key = targetUrl.toLowerCase();
      if (confirmedHttpUrlsRef.current.has(key)) return true;
      const confirmed = await new Promise<boolean>((resolve) => {
        modal.confirm({
          title: zh ? '确认使用未加密连接？' : 'Confirm unencrypted connection?',
          content: zh
            ? '当前地址使用明文 HTTP，登录密码与邮件内容可能在同一网络下被看到。建议优先使用 HTTPS，如仅在可信内网使用可继续连接。'
            : 'This server uses unencrypted HTTP. Your password and mail may be visible on the same network. Continue only on a trusted network.',
          okText: zh ? '继续连接' : 'Connect Anyway',
          cancelText: zh ? '取消' : 'Cancel',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (confirmed) {
        confirmedHttpUrlsRef.current.add(key);
      }
      return confirmed;
    },
    [modal, zh],
  );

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
      setError(null);
      setPhase('idle');
      message.success(zh ? '主密钥已导入，正在重新启动本机服务' : 'Master key imported; starting local service');
      await handleStartStandalone(standalonePortInput);
    } catch (e) {
      message.error(localizeDesktopError(e, zh));
    } finally {
      setImportingKey(false);
    }
  };

  const handleQuickEnter = async () => {
    if (phase === 'loading' || phase === 'success') return;
    if (effectiveConnMode === 'remote') {
      const targetUrl = remoteProbe?.ok ? remoteProbe.normalizedUrl : serverUrl.trim();
      const checked = validateServerUrlInput(targetUrl, zh);
      if (checked.ok && !(await confirmInsecureHttpIfNeeded(checked.url))) {
        return;
      }
    }
    setPhase('loading');
    setError(null);
    const started = Date.now();
    try {
      if (effectiveConnMode === 'standalone') {
        const res = await desktopApi.activateStandalone({
          port: standalonePortInput,
          clearSession: false,
        });
        if (!res.ok) {
          await wait(450 - (Date.now() - started));
          fail(
            'network',
            res.error
              ? localizeDesktopError(res.error, zh)
              : zh
                ? '无法连接到本机服务'
                : 'Unable to reach local service',
          );
          return;
        }
        await completeEntry(started);
        return;
      }

      const targetUrl = remoteProbe?.ok ? remoteProbe.normalizedUrl : serverUrl.trim();
      const res = await desktopApi.activateServer({
        profileId: selectedProfileId,
        url: targetUrl,
        clearSession: false,
      });
      if (!res.ok) {
        await wait(450 - (Date.now() - started));
        fail(
          'network',
          res.error
            ? localizeDesktopError(res.error, zh)
            : zh
              ? '无法连接到该 DaMail 服务器'
              : 'Unable to reach DaMail server',
        );
        return;
      }
      await completeEntry(started);
    } catch (e) {
      await wait(450 - (Date.now() - started));
      fail('network', localizeDesktopError(e, zh));
    }
  };

  const handleSubmit = async (values: FormValues) => {
    if (phase === 'loading' || phase === 'success' || lockLeft > 0) return;

    if (effectiveConnMode === 'standalone') {
      const checkedPort = validateStandalonePortInput(standalonePortInput, zh);
      if (!checkedPort.ok) {
        fail('other', checkedPort.error);
        return;
      }
      setPhase('loading');
      setError(null);
      const started = Date.now();
      try {
        const act = await desktopApi.activateStandalone({
          port: checkedPort.port,
          clearSession: forceCredentials,
        });
        if (!act.ok) {
          setStandaloneProbe(act);
          await wait(450 - (Date.now() - started));
          fail(
            'network',
            act.error
              ? localizeDesktopError(act.error, zh)
              : zh
                ? '无法连接到本机服务'
                : 'Cannot reach local service',
          );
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
          else if (e.status >= 502 && e.status <= 504) fail('network', localizeDesktopError(e.message, zh));
          else fail('other', localizeDesktopError(e.message, zh));
          if (e.status === 409) void runStandaloneProbe();
        } else {
          fail('network', localizeDesktopError(e, zh));
        }
      }
      return;
    }

    const rawUrl = (values.serverUrl || serverUrl).trim();
    const checked = validateServerUrlInput(rawUrl, zh);
    if (!checked.ok) {
      fail('other', checked.error);
      return;
    }
    if (!(await confirmInsecureHttpIfNeeded(checked.url))) {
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
        setRemoteProbe(act);
        await wait(450 - (Date.now() - started));
        fail(
          'network',
          act.error
            ? localizeDesktopError(act.error, zh)
            : zh
              ? '无法连接到 DaMail 服务器'
              : 'Cannot reach DaMail server',
        );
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
        else if (e.status >= 502 && e.status <= 504) fail('network', localizeDesktopError(e.message, zh));
        else fail('other', localizeDesktopError(e.message, zh));
        if (e.status === 409) void runRemoteProbe(checked.url, selectedProfileId);
      } else {
        fail('network', localizeDesktopError(e, zh));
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

  const standaloneErrorStage = standaloneStatus.state === 'error' ? standaloneStatus.stage : null;
  const showStandaloneCredentials =
    effectiveConnMode === 'standalone' && standaloneRunning && !probingStandalone && !hasSavedSession;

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
          {standaloneSupported ? (
            <Segmented<ConnectionMode>
              size="small"
              value={effectiveConnMode}
              onChange={(val) => {
                onResetSkipAutoStartStandalone?.();
                setConnMode(val);
                setForceCredentials(false);
                setError(null);
                setPhase('idle');
              }}
              options={[
                {
                  value: 'remote',
                  icon: <CloudServerOutlined />,
                  label: zh ? '远程服务器' : 'Remote Server',
                },
                {
                  value: 'standalone',
                  icon: <DesktopOutlined />,
                  label: zh ? '本机服务' : 'Local Service',
                },
              ]}
            />
          ) : (
            <span />
          )}
          <LangSwitch />
        </div>

        <div ref={shakeRef} className="auth-form auth-enter-form" data-phase={phase}>
          <div className="auth-compact-logo">
            <LogoMark />
            DaMail
          </div>
          <h2 className="auth-title">
            {setupMode
              ? t.auth.setupTitle
              : effectiveConnMode === 'standalone'
                ? zh
                  ? '本机服务'
                  : 'Local Service'
                : t.auth.welcome}
          </h2>
          <p className="auth-subtitle">
            {setupMode
              ? t.auth.setupHint
              : effectiveConnMode === 'standalone'
                ? zh
                  ? '所有邮件与数据均保存在当前电脑。'
                  : 'All mail and data stay on this computer.'
                : zh
                  ? '连接到你的 DaMail 服务器。'
                  : 'Connect to your DaMail server.'}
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

          {effectiveConnMode === 'standalone' ? (
            <>
              {/* Live standalone engine status bar */}
              <div className="desktop-standalone-card" style={{ marginBottom: 16 }}>
                <Flex align="center" justify="space-between" gap={8} wrap>
                  <span
                    className={`desktop-probe-status ${
                      standaloneRunning
                        ? 'ok'
                        : standaloneStatus.state === 'error' || !standaloneInfo.runtimeAvailable
                          ? 'err'
                          : standaloneBusy
                            ? 'loading'
                            : ''
                    }`}
                    style={{ fontSize: 13, fontWeight: 500, flex: 1 }}
                  >
                    <span className="desktop-probe-dot" />
                    <span>
                      {!standaloneInfo.runtimeAvailable
                        ? standaloneInfo.runtimeError
                          ? localizeDesktopError(standaloneInfo.runtimeError, zh)
                          : zh
                            ? '本机服务组件缺失'
                            : 'Local service runtime missing'
                        : formatStandaloneStatusLabel(standaloneStatus, zh)}
                      {standaloneRunning && standaloneProbe?.ok && standaloneProbe.needsSetup
                        ? zh
                          ? ' · 首次初始化'
                          : ' · First-run setup'
                        : ''}
                    </span>
                  </span>

                  <Space size={4}>
                    {standaloneRunning && (
                      <Tag color="success" style={{ marginInlineEnd: 0 }}>
                        MCP
                      </Tag>
                    )}
                    <Button
                      type="text"
                      size="small"
                      icon={<FileTextOutlined />}
                      onClick={() => void openLogsDrawer()}
                    >
                      {zh ? '日志' : 'Logs'}
                    </Button>
                  </Space>
                </Flex>

                {(standaloneStatus.state === 'error' ||
                  standaloneStatus.state === 'stopped' ||
                  showPortEdit) &&
                  standaloneInfo.runtimeAvailable && (
                    <Flex
                      align="center"
                      justify="space-between"
                      gap={8}
                      wrap
                      style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--ant-color-border-secondary)' }}
                    >
                      <Space size={6}>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {zh ? '本地端口' : 'Port'}
                        </Typography.Text>
                        <InputNumber
                          size="small"
                          min={1024}
                          max={65535}
                          value={standalonePortInput}
                          disabled={standaloneBusy}
                          style={{ width: 92 }}
                          onChange={(v) => {
                            if (typeof v === 'number') setStandalonePortInput(v);
                          }}
                        />
                      </Space>
                      <Space size={6}>
                        {standaloneErrorStage === 'master_key_decrypt_failed' && (
                          <Button
                            size="small"
                            icon={<ImportOutlined />}
                            onClick={() => {
                              setImportKeyInput('');
                              setImportKeyModalOpen(true);
                            }}
                          >
                            {zh ? '导入主密钥' : 'Import Key'}
                          </Button>
                        )}
                        <Button
                          type="primary"
                          size="small"
                          icon={standaloneStatus.state === 'error' ? <ReloadOutlined /> : <PlayCircleOutlined />}
                          loading={standaloneBusy}
                          onClick={() => void handleStartStandalone(standalonePortInput)}
                        >
                          {standaloneErrorStage === 'port_conflict'
                            ? zh
                              ? '使用新端口启动'
                              : 'Start on New Port'
                            : standaloneStatus.state === 'error'
                              ? zh
                                ? '重试启动'
                                : 'Retry Start'
                              : zh
                                ? '启动本机服务'
                                : 'Start Local Service'}
                        </Button>
                      </Space>
                    </Flex>
                  )}

                {standaloneRunning && !showPortEdit && (
                  <Flex align="center" justify="space-between" style={{ marginTop: 6 }}>
                    <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                      {zh
                        ? `本地 MCP：${standaloneInfo.mcpUrl}`
                        : `Local MCP: ${standaloneInfo.mcpUrl}`}
                    </Typography.Text>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
                      onClick={() => setShowPortEdit(true)}
                    >
                      {zh ? '改端口' : 'Port'}
                    </Button>
                  </Flex>
                )}
              </div>

              {standaloneRunning && hasSavedSession && standaloneProbe?.username ? (
                <div className="desktop-session-card">
                  <Flex align="center" justify="space-between" gap={12} style={{ marginBottom: 12 }}>
                    <Typography.Text strong>
                      {zh
                        ? `本机已保持登录 · ${standaloneProbe.username}`
                        : `Saved local session · ${standaloneProbe.username}`}
                    </Typography.Text>
                    <Tag color="success">{zh ? '已就绪' : 'Ready'}</Tag>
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
                        ? `一键进入本机邮箱（${standaloneProbe.username}）`
                        : `Enter Local Mailbox (${standaloneProbe.username})`}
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
              ) : showStandaloneCredentials ? (
                <Form
                  form={form}
                  layout="vertical"
                  onFinish={handleSubmit}
                  onValuesChange={() => {
                    if (phase === 'error' && error?.kind === 'wrong') setPhase('idle');
                  }}
                  requiredMark={false}
                  size="large"
                  disabled={busy}
                >
                  <LoginCredentialsFields
                    setupMode={setupMode}
                    wrong={wrong}
                    caps={caps}
                    onCapsChange={setCaps}
                    lockLeft={lockLeft}
                    phase={phase}
                    submitLabel={submitLabel}
                  />
                  <div className={`auth-progress ${phase === 'loading' ? 'on' : ''}`} aria-hidden="true" />
                  {phase === 'success' && <p className="auth-entering">{t.auth.entering}</p>}
                </Form>
              ) : (
                <div className={`auth-progress ${standaloneBusy || probingStandalone ? 'on' : ''}`} aria-hidden="true" />
              )}
            </>
          ) : (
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
                  placeholder={SERVER_URL_PLACEHOLDER}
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
                          {zh ? '已存服务器' : 'Saved'} <DownOutlined style={{ fontSize: 10 }} />
                        </Button>
                      </Dropdown>
                    ) : undefined
                  }
                />
              </Form.Item>

              {/* Live connectivity probe feedback line */}
              {(probingRemote || remoteProbe) && (
                <div className="desktop-probe-line" style={{ marginTop: -8, marginBottom: 14 }}>
                  {probingRemote ? (
                    <span className="desktop-probe-status loading">
                      <span className="desktop-probe-dot" />
                      <span>{zh ? '正在连接服务器...' : 'Connecting to server...'}</span>
                    </span>
                  ) : remoteProbe?.ok ? (
                    <span className="desktop-probe-status ok">
                      <span className="desktop-probe-dot" />
                      <span>
                        {zh
                          ? `已连通 · ${remoteProbe.latencyMs} ms${remoteProbe.needsSetup ? ' · 需初始化管理员' : ''}`
                          : `Connected · ${remoteProbe.latencyMs} ms${remoteProbe.needsSetup ? ' · Setup required' : ''}`}
                      </span>
                    </span>
                  ) : remoteProbe ? (
                    <Flex align="center" justify="space-between" gap={8} style={{ width: '100%' }}>
                      <span className="desktop-probe-status err" style={{ flex: 1 }}>
                        <span className="desktop-probe-dot" />
                        <span
                          style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          title={remoteProbe.error ? localizeDesktopError(remoteProbe.error, zh) : ''}
                        >
                          {remoteProbe.error ? localizeDesktopError(remoteProbe.error, zh) : ''}
                        </span>
                      </span>
                      <Space size={6}>
                        {remoteProbe.redirectedUrl && (
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0, height: 'auto', fontSize: 12 }}
                            onClick={() => {
                              const nextUrl = remoteProbe.redirectedUrl!;
                              setServerUrl(nextUrl);
                              form.setFieldValue('serverUrl', nextUrl);
                              const matched = profiles.find(
                                (p) => p.url.toLowerCase() === nextUrl.toLowerCase(),
                              );
                              setSelectedProfileId(matched?.id ?? null);
                              setForceCredentials(false);
                            }}
                          >
                            {zh ? '改用新地址' : 'Use Redirected'}
                          </Button>
                        )}
                        <Button
                          type="link"
                          size="small"
                          icon={<ReloadOutlined />}
                          style={{ padding: 0, height: 'auto', fontSize: 12 }}
                          onClick={() => void runRemoteProbe(serverUrl, selectedProfileId)}
                        >
                          {zh ? '重试' : 'Retry'}
                        </Button>
                      </Space>
                    </Flex>
                  ) : null}
                </div>
              )}

              {hasSavedSession && remoteProbe?.username ? (
                <div className="desktop-session-card">
                  <Flex align="center" justify="space-between" gap={12} style={{ marginBottom: 12 }}>
                    <Typography.Text strong>
                      {zh ? `已保持登录 · ${remoteProbe.username}` : `Saved session · ${remoteProbe.username}`}
                    </Typography.Text>
                    <Tag color="success">{zh ? '已就绪' : 'Ready'}</Tag>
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
                        ? `直接进入邮箱（${remoteProbe.username}）`
                        : `Enter Mailbox (${remoteProbe.username})`}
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
                <LoginCredentialsFields
                  setupMode={setupMode}
                  wrong={wrong}
                  caps={caps}
                  onCapsChange={setCaps}
                  lockLeft={lockLeft}
                  phase={phase}
                  submitLabel={submitLabel}
                />
              )}

              <div className={`auth-progress ${phase === 'loading' ? 'on' : ''}`} aria-hidden="true" />
              {phase === 'success' && <p className="auth-entering">{t.auth.entering}</p>}
            </Form>
          )}
        </div>

        <div className="auth-main-foot">
          DaMail Desktop v{desktopState.desktopVersion} · {t.auth.selfHosted}
        </div>
      </main>

      <Drawer
        open={logsDrawerOpen}
        title={zh ? '运行日志' : 'Service Logs'}
        width={680}
        onClose={() => setLogsDrawerOpen(false)}
        extra={
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => void refreshEngineLogs()}
          >
            {zh ? '刷新' : 'Refresh'}
          </Button>
        }
      >
        <pre className="desktop-log-viewer">
          {engineLogs.length > 0 ? engineLogs.join('\n') : zh ? '暂无日志' : 'No logs yet'}
        </pre>
      </Drawer>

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
              key="cancel"
              onClick={() => {
                setImportKeyModalOpen(false);
                setImportKeyInput('');
              }}
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              key="import"
              type="primary"
              loading={importingKey}
              disabled={!importKeyInput.trim()}
              onClick={() => void handleImportMasterKey()}
            >
              {zh ? '确认导入并启动' : 'Import & Start'}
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
              ? '导入备份主密钥后将使用当前系统账户重新加密保存，用于恢复迁移后的本地邮箱凭证。'
              : 'Importing re-encrypts your backup master key under this Windows account to restore migrated mailbox credentials.'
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
    </div>
  );
}

function locked(lockLeft: number): boolean {
  return lockLeft > 0;
}
