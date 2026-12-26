import { DisconnectOutlined, WarningOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Flex, Result, Space, Spin, Typography } from 'antd';
import { Component, Fragment, useCallback, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { api, type CurrentUser } from '@web/api';
import { getLocale, isLocale, setLocale } from '@web/i18n';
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
import {
  clearNonAuthQueries,
  isUnauthorizedCleanupInProgress,
  subscribeMobileUnauthorized,
} from './cache-helpers';
import { MobileAboutPage } from './components/MobileAboutPage';
import { MobileAppLayout } from './components/MobileAppLayout';
import { MobileAuthPage } from './components/MobileAuthPage';
import { MobileChangelogPage } from './components/MobileChangelogPage';
import { MobileConnectionPage } from './components/MobileConnectionPage';
import { MobileNotificationsPage } from './components/MobileNotificationsPage';
import { useBudgetConfirm } from './hooks/useBudgetConfirm';
import { useMobileLinks } from './hooks/useMobileLinks';
import { useMobileSync } from './hooks/useMobileSync';
import { useVisualViewport } from './hooks/useVisualViewport';
import { hasNativeRuntime, mobileApi } from './mobile-api';
import type { MobileState } from './types';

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

class MobileErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[DaMail Mobile] Render error:', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const zh = getLocale() === 'zh-CN';
    return (
      <Flex align="center" justify="center" style={{ height: '100%', padding: 20, overflow: 'auto' }}>
        <Result
          icon={<WarningOutlined style={{ color: 'var(--ant-color-warning)' }} />}
          title={zh ? '界面渲染出现异常' : 'Something went wrong'}
          subTitle={this.state.error.message}
          extra={
            <Space wrap>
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

export function MobileApp() {
  useVisualViewport();
  useMobileLinks();

  const { pathname } = useLocation();
  if (pathname === '/oauth/result') {
    return <OAuthResultPage />;
  }
  return <MobileMainApp />;
}

function MobileMainApp() {
  useBudgetConfirm();
  const { notification } = App.useApp();
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [mobileState, setMobileState] = useState<MobileState | null>(null);
  const [switchingServer, setSwitchingServer] = useState(false);
  const shownRecoveryRef = useRef<string | null>(null);
  const lastObservedServerRef = useRef<string | null | undefined>(undefined);

  const applyMobileState = useCallback((next: MobileState) => {
    setMobileState((prev) =>
      prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
    );
  }, []);

  const refreshState = useCallback(async () => {
    try {
      const next = await mobileApi.getState();
      applyMobileState(next);
    } catch {
      // ignore
    }
  }, [applyMobileState]);

  const handleSwitchServer = useCallback(() => {
    setSwitchingServer(true);
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const uiLocale = getLocale();
  const syncedLocaleRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hasNativeRuntime() || !mobileState) return;
    if (mobileState.config.locale === uiLocale) {
      syncedLocaleRef.current = uiLocale;
      return;
    }
    if (syncedLocaleRef.current === uiLocale) return;
    syncedLocaleRef.current = uiLocale;
    void mobileApi
      .updateSettings({ locale: uiLocale })
      .then(() => refreshState())
      .catch(() => {});
  }, [mobileState, uiLocale, refreshState]);

  useEffect(() => {
    return subscribeMobileUnauthorized(() => {
      void refreshState();
    });
  }, [refreshState]);

  useEffect(() => {
    const backup = mobileState?.configRecoveryNotice;
    if (!backup || shownRecoveryRef.current === backup) return;
    shownRecoveryRef.current = backup;
    const zh = getLocale() === 'zh-CN';
    notification.warning({
      key: 'mobile-config-recovery',
      duration: 8,
      title: zh ? '配置文件已恢复默认设置' : 'Configuration restored to defaults',
      description: zh
        ? `原配置文件读取异常，已自动备份为 ${backup}，请重新检查服务连接设置。`
        : `The previous configuration could not be read and was backed up as ${backup}. Please check your server settings.`,
    });
    if (hasNativeRuntime()) {
      void mobileApi.dismissConfigRecoveryNotice().catch(() => {});
    }
  }, [mobileState?.configRecoveryNotice, notification]);

  const activeServerUrl = mobileState?.activeServerUrl ?? null;
  const hasState = mobileState !== null;

  const status = useQuery({
    queryKey: ['auth'],
    queryFn: () => api<AuthStatus>('/api/auth/status'),
    enabled: hasState,
    retry: 0,
  });

  useEffect(() => {
    if (!hasState) return;
    if (lastObservedServerRef.current === undefined) {
      lastObservedServerRef.current = activeServerUrl;
      return;
    }
    if (lastObservedServerRef.current !== activeServerUrl) {
      lastObservedServerRef.current = activeServerUrl;
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
      void clearNonAuthQueries(qc).then(() => qc.invalidateQueries({ queryKey: ['auth'] }));
    }
  }, [activeServerUrl, hasState, qc]);

  const savedLocale = status.data?.user?.locale;
  useEffect(() => {
    if (isLocale(savedLocale) && savedLocale !== getLocale()) {
      setLocale(savedLocale);
    }
  }, [savedLocale]);

  const loggedIn = Boolean(
    !switchingServer &&
      !status.data?.desktopNoServer &&
      status.data?.user &&
      mobileState?.activeServerUrl,
  );

  const prevHasUserRef = useRef(false);
  useEffect(() => {
    const hasUser = Boolean(status.data?.user);
    if (
      prevHasUserRef.current &&
      !hasUser &&
      !switchingServer &&
      !status.isPending &&
      !isUnauthorizedCleanupInProgress() &&
      mobileState?.activeServerUrl &&
      hasNativeRuntime()
    ) {
      void mobileApi
        .clearActiveSession()
        .then(() => refreshState())
        .catch(() => {});
    }
    prevHasUserRef.current = hasUser;
  }, [
    status.data?.user,
    status.isPending,
    switchingServer,
    mobileState?.activeServerUrl,
    refreshState,
  ]);

  const { serverOffline, retrySync } = useMobileSync({
    loggedIn,
    serverKey: mobileState?.activeServerUrl ?? null,
    onRefreshState: refreshState,
    onSwitchServer: handleSwitchServer,
  });

  const showAuthScreen =
    switchingServer ||
    !mobileState?.activeServerUrl ||
    status.data?.desktopNoServer ||
    (!status.isPending && !status.data?.user);

  const zh = getLocale() === 'zh-CN';

  return (
    <div className="mobile-root">
      {loggedIn && serverOffline && (
        <div className="mobile-offline-banner" role="status">
          <Flex align="center" gap={6} style={{ minWidth: 0, flex: 1 }}>
            <DisconnectOutlined style={{ color: 'var(--ant-color-warning)', flex: 'none' }} />
            <Typography.Text ellipsis style={{ fontSize: 12 }}>
              {zh ? '与服务器连接暂时中断' : 'Connection to server lost'}
            </Typography.Text>
          </Flex>
          <Flex gap={6} style={{ flex: 'none' }}>
            <Button size="small" onClick={() => void retrySync()}>
              {zh ? '重试' : 'Retry'}
            </Button>
            <Button
              size="small"
              type="primary"
              onClick={() => navigate('/settings/connection')}
            >
              {zh ? '切换' : 'Switch'}
            </Button>
          </Flex>
        </div>
      )}

      <div className="mobile-stage">
        <MobileErrorBoundary
          onReset={() => {
            navigate('/');
            void qc.invalidateQueries();
          }}
          onSwitchServer={() => setSwitchingServer(true)}
        >
          {!mobileState || (status.isPending && !switchingServer && mobileState.activeServerUrl) ? (
            <Flex align="center" justify="center" style={{ height: '100%' }}>
              <Spin size="large" />
            </Flex>
          ) : showAuthScreen ? (
            <MobileAuthPage
              mobileState={mobileState}
              needsSetup={Boolean(status.data?.needsSetup)}
              onRefreshState={refreshState}
              onEntered={() => {
                setSwitchingServer(false);
                void qc.invalidateQueries({ queryKey: ['auth'] });
              }}
            />
          ) : (
            <Fragment
              key={`${activeServerUrl ?? 'none'}:${status.data!.user!.id ?? status.data!.user!.username}`}
            >
              <Routes>
                <Route path="/settings/ai" element={<Navigate to="/ai/models" replace />} />
                <Route path="/settings/analysis" element={<Navigate to="/ai/analysis" replace />} />
                <Route path="/settings/channels" element={<Navigate to="/notify/channels" replace />} />
                <Route path="/ai/channels" element={<Navigate to="/notify/channels" replace />} />
                <Route path="/settings/rules" element={<Navigate to="/ai/rules" replace />} />
                <Route path="/settings/audit" element={<Navigate to="/audit" replace />} />
                <Route path="/settings" element={<Navigate to="/settings/connection" replace />} />
                <Route
                  element={
                    <MobileAppLayout
                      key={`${activeServerUrl ?? 'none'}:${status.data!.user!.id ?? status.data!.user!.username}`}
                      userId={status.data!.user!.id}
                      username={status.data!.user!.username}
                      mobileState={mobileState}
                      serverOffline={serverOffline}
                      onSwitchServer={() => setSwitchingServer(true)}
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
                  <Route
                    path="/settings/connection"
                    element={
                      <MobileConnectionPage
                        mobileState={mobileState}
                        serverOffline={serverOffline}
                        onRefreshState={refreshState}
                        onRetrySync={retrySync}
                        onSwitchToAuth={() => setSwitchingServer(true)}
                      />
                    }
                  />
                  <Route
                    path="/notify/mobile"
                    element={
                      <MobileNotificationsPage
                        mobileState={mobileState}
                        onRefreshState={refreshState}
                      />
                    }
                  />
                  <Route path="/settings/appearance" element={<AppearancePage userId={status.data!.user!.id} />} />
                  <Route path="/settings/language" element={<LanguagePage />} />
                  <Route path="/settings/accounts" element={<AccountsPage />} />
                  <Route path="/settings/oauth" element={<OAuthAppsPage />} />
                  <Route path="/settings/proxies" element={<ProxiesPage />} />
                  <Route path="/settings/mcp" element={<McpConnectPage />} />
                  <Route path="/settings/api" element={<ApiKeysPage />} />
                  <Route path="/settings/mcp-oauth" element={<McpOAuthSettingsPage />} />
                  <Route path="/settings/mcp-authorizations" element={<McpAuthorizationsPage />} />
                  <Route path="/settings/about" element={<MobileAboutPage mobileState={mobileState} />} />
                  <Route
                    path="/settings/changelog"
                    element={<MobileChangelogPage mobileState={mobileState} />}
                  />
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
                  <Route path="/notify/channels" element={<ChannelsPage />} />
                  <Route path="/notify/deliveries" element={<DeliveriesPage />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Route>
              </Routes>
            </Fragment>
          )}
        </MobileErrorBoundary>
      </div>
    </div>
  );
}
