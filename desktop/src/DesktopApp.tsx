import { DisconnectOutlined, WarningOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Flex, Result, Space, Spin, Typography } from 'antd';
import { Component, Fragment, useCallback, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { api, type CurrentUser } from '@web/api';
import { getLocale, isLocale, setLocale } from '@web/i18n';
import { AppLayout } from '@web/components/AppLayout';
import { ContactsPage } from '@web/pages/ContactsPage';
import { DashboardPage } from '@web/pages/DashboardPage';
import { MailPage } from '@web/pages/MailPage';
import { OAuthResultPage } from '@web/pages/OAuthResultPage';
import { OutboxPage } from '@web/pages/OutboxPage';
import { OverviewPage } from '@web/pages/OverviewPage';
import { ReportsPage } from '@web/pages/ReportsPage';
import { SubscriptionsPage } from '@web/pages/SubscriptionsPage';
import { AiSettingsPage } from '@web/pages/ai/AiSettingsPage';
import { AiRequestsPage, AiStatsPage } from '@web/pages/ai/AiUsage';
import { AnalysisPage } from '@web/pages/ai/AnalysisPage';
import { ChannelsPage } from '@web/pages/ai/ChannelsPage';
import { LabelsPage } from '@web/pages/ai/LabelsPage';
import { PromptsPage } from '@web/pages/ai/PromptsPage';
import { RulesPage } from '@web/pages/ai/RulesPage';
import { SecurityBrandsPage } from '@web/pages/ai/security/BrandsPage';
import { SecurityModePage } from '@web/pages/ai/security/ModePage';
import { SecurityRulesPage } from '@web/pages/ai/security/RulesPage';
import { SecurityTrustedPage } from '@web/pages/ai/security/TrustedPage';
import { DeliveriesPage } from '@web/pages/notify/DeliveriesPage';
import { AccountsPage } from '@web/pages/settings/AccountsPage';
import { ApiKeysPage } from '@web/pages/settings/ApiKeysPage';
import { AppearancePage } from '@web/pages/settings/AppearancePage';
import { AuditLogsPage } from '@web/pages/settings/AuditLogsPage';
import { LanguagePage } from '@web/pages/settings/LanguagePage';
import { McpConnectPage } from '@web/pages/settings/McpConnectPage';
import { McpAuthorizationsPage, McpOAuthSettingsPage } from '@web/pages/settings/McpOAuthPages';
import { OAuthAppsPage } from '@web/pages/settings/OAuthAppsPage';
import { ProxiesPage } from '@web/pages/settings/ProxiesPage';
import { clearNonAuthQueries, isUnauthorizedCleanupInProgress, subscribeDesktopUnauthorized } from './cache-helpers';
import { DESKTOP_ROUTES } from './desktop-nav';
import { DesktopAboutPage } from './components/DesktopAboutPage';
import { DesktopAuthPage } from './components/DesktopAuthPage';
import { DesktopChangelogPage } from './components/DesktopChangelogPage';
import { DesktopNotificationsPage } from './components/DesktopNotificationsPage';
import { DesktopSettingsNavPortal } from './components/DesktopSettingsNavPortal';
import { DesktopSettingsPage } from './components/DesktopSettingsPage';
import { DesktopTitleBar } from './components/DesktopTitleBar';
import { ServerConnectionPage } from './components/ServerConnectionPage';
import { desktopApi, hasTauri, listenDesktop } from './desktop-api';
import { useBudgetConfirm } from './hooks/useBudgetConfirm';
import { useDesktopSync } from './hooks/useDesktopSync';
import { localizeDesktopError } from './lib/desktop-errors';
import { formatTitleBarServerLabel } from './standalone-helpers';
import type { DesktopState, StandaloneStatus } from './types';

type AuthStatus = {
  needsSetup: boolean;
  user: CurrentUser | null;
  desktopNoServer?: boolean;
};

interface ErrorBoundaryProps {
  children: ReactNode;
  onReset: () => void;
  onSwitchServer: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

class DesktopErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[DaMail Desktop] Render error:', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const zh = getLocale() === 'zh-CN';
    return (
      <Flex align="center" justify="center" style={{ height: '100%', padding: 24, overflow: 'auto' }}>
        <Result
          icon={<WarningOutlined style={{ color: 'var(--ant-color-warning)' }} />}
          title={zh ? '界面渲染出现异常' : 'Something went wrong'}
          subTitle={this.state.error.message}
          extra={
            <Space>
              <Button
                type="primary"
                onClick={() => {
                  this.setState({ error: null });
                  this.props.onReset();
                }}
              >
                {zh ? '重试' : 'Retry'}
              </Button>
              <Button
                onClick={() => {
                  this.setState({ error: null });
                  this.props.onSwitchServer();
                }}
              >
                {zh ? '切换服务器' : 'Switch Server'}
              </Button>
            </Space>
          }
        />
      </Flex>
    );
  }
}

export function DesktopApp() {
  const { pathname, search } = useLocation();
  const startedInOAuthPopup = useRef(pathname === '/oauth/result');

  // If the zero-capability OAuth popup tries to navigate client-side to a main app route
  // (e.g. clicking "Go to Accounts" in OAuthResultPage), perform a full navigation so Rust's
  // `on_navigation` hands the route off to the `main` window and closes the popup cleanly.
  useEffect(() => {
    if (startedInOAuthPopup.current && pathname !== '/oauth/result') {
      window.location.replace(`${pathname}${search}`);
    }
  }, [pathname, search]);

  if (pathname === '/oauth/result') {
    return <OAuthResultPage />;
  }
  if (startedInOAuthPopup.current) {
    return null;
  }
  return <DesktopMainApp />;
}

function DesktopMainApp() {
  useBudgetConfirm();
  const { message, notification } = App.useApp();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [desktopState, setDesktopState] = useState<DesktopState | null>(null);
  const [switchingServer, setSwitchingServer] = useState(false);
  const [skipAutoStartStandalone, setSkipAutoStartStandalone] = useState(false);
  const [restartingStandalone, setRestartingStandalone] = useState(false);
  const shownRecoveryNoticeRef = useRef<string | null>(null);
  const lastObservedServerUrlRef = useRef<string | null | undefined>(undefined);
  const messageRef = useRef(message);
  messageRef.current = message;

  const applyDesktopState = useCallback((next: DesktopState) => {
    setDesktopState((prev) =>
      prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
    );
  }, []);

  const refreshDesktopState = useCallback(async () => {
    if (!hasTauri()) return;
    try {
      const next = await desktopApi.getState();
      applyDesktopState(next);
    } catch {
      // ignore
    }
  }, [applyDesktopState]);

  const handleSwitchServer = useCallback(() => {
    setSwitchingServer(true);
  }, []);

  useEffect(() => {
    void refreshDesktopState();
  }, [refreshDesktopState]);

  // Persist & synchronize UI locale with Rust so tray menu & taskbar descriptions match zh-CN / en immediately
  const uiLocale = getLocale();
  const syncedLocaleRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hasTauri() || !desktopState) return;
    if (desktopState.config.locale === uiLocale) {
      syncedLocaleRef.current = uiLocale;
      return;
    }
    if (syncedLocaleRef.current === uiLocale) return;
    syncedLocaleRef.current = uiLocale;
    void desktopApi
      .updateSettings({ locale: uiLocale })
      .then(() => refreshDesktopState())
      .catch(() => {});
  }, [desktopState, uiLocale, refreshDesktopState]);

  useEffect(() => {
    return subscribeDesktopUnauthorized(() => {
      void refreshDesktopState();
    });
  }, [refreshDesktopState]);

  // One-time lightweight notice when a corrupt config.json was backed up and defaults restored
  useEffect(() => {
    const backupFile = desktopState?.configRecoveryNotice;
    if (!backupFile || shownRecoveryNoticeRef.current === backupFile) return;
    shownRecoveryNoticeRef.current = backupFile;
    const isZh = getLocale() === 'zh-CN';
    notification.warning({
      key: 'desktop-config-recovery',
      duration: 10,
      title: isZh ? '配置文件已恢复默认设置' : 'Configuration restored to defaults',
      description: isZh
        ? `原配置文件读取异常，已自动备份为 ${backupFile}，请重新检查服务连接与偏好设置。`
        : `The previous configuration file could not be read and was backed up as ${backupFile}. Please verify your server settings.`,
    });
    if (hasTauri()) {
      void desktopApi.dismissConfigRecoveryNotice().catch(() => {});
    }
  }, [desktopState?.configRecoveryNotice, notification]);

  useEffect(() => {
    if (!hasTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let unlistenConfigErr: (() => void) | null = null;
    void listenDesktop<StandaloneStatus>('desktop:standalone-status', (nextStatus) => {
      setDesktopState((prev) => {
        if (!prev) return prev;
        const nextMcpUrl =
          nextStatus.state === 'running' ? nextStatus.mcpUrl : prev.standalone.mcpUrl;
        if (
          JSON.stringify(prev.standalone.status) === JSON.stringify(nextStatus) &&
          prev.standalone.mcpUrl === nextMcpUrl
        ) {
          return prev;
        }
        return {
          ...prev,
          standalone: {
            ...prev.standalone,
            status: nextStatus,
            mcpUrl: nextMcpUrl,
          },
        };
      });
      if (nextStatus.state === 'running' || nextStatus.state === 'stopped' || nextStatus.state === 'error') {
        void refreshDesktopState();
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    void listenDesktop<string>('desktop:config-save-error', (errMsg) => {
      if (errMsg) {
        messageRef.current.error(localizeDesktopError(errMsg, getLocale() === 'zh-CN'));
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenConfigErr = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
      unlistenConfigErr?.();
    };
  }, [refreshDesktopState]);

  const activeServerUrl = desktopState?.activeServerUrl ?? null;
  const hasDesktopState = desktopState !== null;

  const status = useQuery({
    queryKey: ['auth'],
    queryFn: () => api<AuthStatus>('/api/auth/status'),
    enabled: !hasTauri() || hasDesktopState,
    retry: 0,
  });

  useEffect(() => {
    if (!hasDesktopState) return;
    if (lastObservedServerUrlRef.current === undefined) {
      lastObservedServerUrlRef.current = activeServerUrl;
      return;
    }
    if (lastObservedServerUrlRef.current !== activeServerUrl) {
      lastObservedServerUrlRef.current = activeServerUrl;
      // Immediately evict non-auth queries when active server changes so zero Server A data can bleed into Server B
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
      void clearNonAuthQueries(qc).then(() => qc.invalidateQueries({ queryKey: ['auth'] }));
    }
  }, [activeServerUrl, hasDesktopState, qc]);

  const savedLocale = status.data?.user?.locale;
  useEffect(() => {
    if (isLocale(savedLocale) && savedLocale !== getLocale()) {
      setLocale(savedLocale);
    }
  }, [savedLocale]);

  const loggedIn = Boolean(
    !switchingServer && !status.data?.desktopNoServer && status.data?.user && desktopState?.activeServerUrl,
  );

  // Immediately clear Rust recent notification records, OTP cache, and taskbar badge on explicit logout
  const prevHasUserRef = useRef(false);
  useEffect(() => {
    const hasUser = Boolean(status.data?.user);
    if (
      prevHasUserRef.current &&
      !hasUser &&
      !switchingServer &&
      !status.isPending &&
      !isUnauthorizedCleanupInProgress() &&
      desktopState?.activeServerUrl &&
      hasTauri()
    ) {
      void desktopApi.clearActiveSession().then(() => refreshDesktopState()).catch(() => {});
    }
    prevHasUserRef.current = hasUser;
  }, [status.data?.user, status.isPending, switchingServer, desktopState?.activeServerUrl, refreshDesktopState]);

  const { serverOffline, retrySync } = useDesktopSync({
    loggedIn,
    serverKey: desktopState?.activeServerUrl ?? null,
    onRefreshDesktopState: refreshDesktopState,
    onSwitchServer: handleSwitchServer,
  });

  const showAuthScreen =
    switchingServer ||
    !desktopState?.activeServerUrl ||
    status.data?.desktopNoServer ||
    (!status.isPending && !status.data?.user);

  const surface: 'auth' | 'shell' = showAuthScreen ? 'auth' : 'shell';
  const zh = getLocale() === 'zh-CN';
  const isMac = desktopState?.platform === 'macos';
  const standaloneSupported = desktopState?.standaloneSupported ?? true;
  const standaloneError =
    standaloneSupported &&
    desktopState?.config.mode === 'standalone' &&
    desktopState.standalone.status.state === 'error'
      ? desktopState.standalone.status
      : null;

  // Native macOS shortcut: Cmd+, opens Desktop Settings without interfering with text editing shortcuts
  useEffect(() => {
    if (!isMac || !loggedIn) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === ',') {
        e.preventDefault();
        navigate(DESKTOP_ROUTES.desktop);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMac, loggedIn, navigate]);
  const standalonePort =
    desktopState?.standalone.status.state === 'running'
      ? desktopState.standalone.status.port
      : desktopState?.config.standalone.port ?? 8787;
  const serverLabel = desktopState
    ? formatTitleBarServerLabel({
        mode: desktopState.config.mode,
        standalonePort,
        activeProfileName: desktopState.activeProfileName,
        activeServerUrl: desktopState.activeServerUrl,
        zh,
      })
    : null;

  const handleBannerRestartStandalone = async () => {
    if (!hasTauri()) return;
    setRestartingStandalone(true);
    try {
      await desktopApi.standaloneRestart();
      await refreshDesktopState();
      await retrySync();
    } catch (e) {
      messageRef.current.error(localizeDesktopError(e, zh));
    } finally {
      setRestartingStandalone(false);
    }
  };

  return (
    <div className={`desktop-root surface-${surface}${isMac ? ' is-macos' : ''}`}>
      <DesktopTitleBar
        surface={surface}
        platform={desktopState?.platform}
        serverLabel={loggedIn ? serverLabel : null}
        serverOffline={serverOffline || Boolean(standaloneError)}
        onClickServerNode={() => navigate(DESKTOP_ROUTES.connection)}
      />

      {loggedIn && (standaloneError || serverOffline) && (
        <div className="desktop-offline-banner" role="status">
          <Space size={8}>
            <DisconnectOutlined style={{ color: 'var(--ant-color-warning)' }} />
            <Typography.Text style={{ fontSize: 12.5 }}>
              {standaloneError
                ? localizeDesktopError(standaloneError.message, zh)
                : zh
                  ? `与 DaMail 服务器（${serverLabel ?? ''}）暂时断开连接`
                  : `Connection lost to DaMail server (${serverLabel ?? ''})`}
            </Typography.Text>
          </Space>
          <Space size={8}>
            {standaloneError ? (
              <Button
                size="small"
                type="primary"
                loading={restartingStandalone}
                onClick={() => void handleBannerRestartStandalone()}
              >
                {zh ? '重启本机服务' : 'Restart Local Service'}
              </Button>
            ) : (
              <Button size="small" onClick={() => void retrySync()}>
                {zh ? '立即重试' : 'Retry'}
              </Button>
            )}
            <Button
              size="small"
              type={standaloneError ? 'default' : 'primary'}
              onClick={() => {
                navigate(DESKTOP_ROUTES.connection);
              }}
            >
              {standaloneError
                ? zh
                  ? '查看详情'
                  : 'Details'
                : zh
                  ? '切换服务器'
                  : 'Switch Server'}
            </Button>
          </Space>
        </div>
      )}

      <div className="desktop-stage">
        <DesktopErrorBoundary
          onReset={() => {
            navigate('/');
            void qc.invalidateQueries();
          }}
          onSwitchServer={() => setSwitchingServer(true)}
        >
        {!desktopState || (status.isPending && !switchingServer && desktopState.activeServerUrl) ? (
          <Flex align="center" justify="center" style={{ height: '100%' }}>
            <Spin size="large" />
          </Flex>
        ) : showAuthScreen ? (
          <DesktopAuthPage
            desktopState={desktopState}
            skipAutoStartStandalone={skipAutoStartStandalone}
            onResetSkipAutoStartStandalone={() => setSkipAutoStartStandalone(false)}
            onRefreshDesktopState={refreshDesktopState}
            onEntered={() => {
              setSkipAutoStartStandalone(false);
              setSwitchingServer(false);
              void qc.invalidateQueries({ queryKey: ['auth'] });
            }}
          />
        ) : (
          <Fragment
            key={`${activeServerUrl ?? 'none'}:${status.data!.user!.id ?? status.data!.user!.username}`}
          >
            <DesktopSettingsNavPortal />
            <Routes>
              <Route path="/settings/ai" element={<Navigate to="/ai/models" replace />} />
              <Route path="/settings/analysis" element={<Navigate to="/ai/analysis" replace />} />
              <Route path="/settings/channels" element={<Navigate to="/notify/channels" replace />} />
              <Route path="/ai/channels" element={<Navigate to="/notify/channels" replace />} />
              <Route path="/settings/rules" element={<Navigate to="/ai/rules" replace />} />
              <Route path="/settings/audit" element={<Navigate to="/audit" replace />} />
              <Route
                element={
                  <AppLayout
                    key={`${activeServerUrl ?? 'none'}:${status.data!.user!.id ?? status.data!.user!.username}`}
                    userId={status.data!.user!.id}
                    username={status.data!.user!.username}
                  />
                }
              >
                <Route path="/" element={<OverviewPage username={status.data!.user!.username} />} />
                <Route path="/mail" element={<MailPage user={status.data!.user!} />} />
                <Route path="/outbox" element={<OutboxPage />} />
                <Route path="/dashboard" element={<DashboardPage />} />
                <Route path="/subscriptions" element={<SubscriptionsPage />} />
                <Route path="/contacts" element={<ContactsPage />} />
                <Route path="/reports" element={<ReportsPage />} />
                <Route path="/reports/:id" element={<ReportsPage />} />
                <Route path="/settings/appearance" element={<AppearancePage userId={status.data!.user!.id} />} />
                <Route path="/settings/language" element={<LanguagePage />} />
                <Route
                  path={DESKTOP_ROUTES.connection}
                  element={
                    <ServerConnectionPage
                      desktopState={desktopState}
                      serverOffline={serverOffline}
                      onRefreshDesktopState={refreshDesktopState}
                      onRetrySync={retrySync}
                      onBeforeStandaloneStop={() => setSkipAutoStartStandalone(true)}
                      onStandaloneStopFailed={() => setSkipAutoStartStandalone(false)}
                      onSwitchToAuth={(opts) => {
                        setSkipAutoStartStandalone(Boolean(opts?.skipAutoStartStandalone));
                        setSwitchingServer(true);
                      }}
                    />
                  }
                />
                <Route
                  path={DESKTOP_ROUTES.desktop}
                  element={
                    <DesktopSettingsPage
                      desktopState={desktopState}
                      onRefreshDesktopState={refreshDesktopState}
                    />
                  }
                />
                <Route path="/settings/accounts" element={<AccountsPage />} />
                <Route path="/settings/oauth" element={<OAuthAppsPage />} />
                <Route path="/settings/proxies" element={<ProxiesPage />} />
                <Route path="/settings/mcp" element={<McpConnectPage />} />
                <Route path="/settings/api" element={<ApiKeysPage />} />
                <Route path="/settings/mcp-oauth" element={<McpOAuthSettingsPage />} />
                <Route path="/settings/mcp-authorizations" element={<McpAuthorizationsPage />} />
                <Route path="/settings/about" element={<DesktopAboutPage desktopState={desktopState} />} />
                <Route path="/settings/changelog" element={<DesktopChangelogPage desktopState={desktopState} />} />
                <Route path="/audit" element={<AuditLogsPage />} />
                <Route path="/ai/models" element={<AiSettingsPage />} />
                <Route path="/ai/analysis" element={<AnalysisPage />} />
                <Route path="/ai/labels" element={<LabelsPage />} />
                <Route path="/ai/prompts" element={<PromptsPage />} />
                <Route path="/ai/rules" element={<RulesPage />} />
                <Route path="/ai/requests" element={<AiRequestsPage />} />
                <Route path="/ai/stats" element={<AiStatsPage />} />
                <Route path="/security" element={<SecurityModePage />} />
                <Route path="/security/rules" element={<SecurityRulesPage />} />
                <Route path="/security/brands" element={<SecurityBrandsPage />} />
                <Route path="/security/trusted" element={<SecurityTrustedPage />} />
                <Route
                  path={DESKTOP_ROUTES.notifications}
                  element={
                    <DesktopNotificationsPage
                      desktopState={desktopState}
                      onRefreshDesktopState={refreshDesktopState}
                    />
                  }
                />
                <Route path="/notify/channels" element={<ChannelsPage />} />
                <Route path="/notify/deliveries" element={<DeliveriesPage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Route>
            </Routes>
          </Fragment>
        )}
        </DesktopErrorBoundary>
      </div>
    </div>
  );
}
