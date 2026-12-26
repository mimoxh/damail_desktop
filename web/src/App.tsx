import { publishIdentity } from './lib/liveSession';
import { useQuery } from '@tanstack/react-query';
import { Flex, Spin } from 'antd';
import { lazy, Suspense, useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { api, type CurrentUser } from './api';
import { getLocale, isLocale, setLocale } from './i18n';
import { hideSplash } from './lib/splash';
import { loadMailPage } from './lib/loadMailPage';
import { AppLayout } from './components/AppLayout';
import { LoadBoundary } from './components/LoadBoundary';
import { AuthPage } from './pages/AuthPage';
import { OverviewPage } from './pages/OverviewPage';

// 首页和登录页以外按需加载，首屏只下首页用到的代码
const DashboardPage = lazy(() => import('./pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));
const MailPage = lazy(() => loadMailPage().then((m) => ({ default: m.MailPage })));
const OAuthResultPage = lazy(() => import('./pages/OAuthResultPage').then((m) => ({ default: m.OAuthResultPage })));
const OutboxPage = lazy(() => import('./pages/OutboxPage').then((m) => ({ default: m.OutboxPage })));
const ReportsPage = lazy(() => import('./pages/ReportsPage').then((m) => ({ default: m.ReportsPage })));
const ContactsPage = lazy(() => import('./pages/ContactsPage').then((m) => ({ default: m.ContactsPage })));
const SubscriptionsPage = lazy(() => import('./pages/SubscriptionsPage').then((m) => ({ default: m.SubscriptionsPage })));
const AboutPage = lazy(() => import('./pages/settings/AboutPage').then((m) => ({ default: m.AboutPage })));
const ChangelogPage = lazy(() => import('./pages/settings/ChangelogPage').then((m) => ({ default: m.ChangelogPage })));
const AccountsPage = lazy(() => import('./pages/settings/AccountsPage').then((m) => ({ default: m.AccountsPage })));
const AppearancePage = lazy(() => import('./pages/settings/AppearancePage').then((m) => ({ default: m.AppearancePage })));
const LanguagePage = lazy(() => import('./pages/settings/LanguagePage').then((m) => ({ default: m.LanguagePage })));
const OAuthAppsPage = lazy(() => import('./pages/settings/OAuthAppsPage').then((m) => ({ default: m.OAuthAppsPage })));
const ProxiesPage = lazy(() => import('./pages/settings/ProxiesPage').then((m) => ({ default: m.ProxiesPage })));
const SecurityBrandsPage = lazy(() => import('./pages/ai/security/BrandsPage').then((m) => ({ default: m.SecurityBrandsPage })));
const SecurityModePage = lazy(() => import('./pages/ai/security/ModePage').then((m) => ({ default: m.SecurityModePage })));
const SecurityRulesPage = lazy(() => import('./pages/ai/security/RulesPage').then((m) => ({ default: m.SecurityRulesPage })));
const SecurityTrustedPage = lazy(() => import('./pages/ai/security/TrustedPage').then((m) => ({ default: m.SecurityTrustedPage })));
const ApiKeysPage = lazy(() => import('./pages/settings/ApiKeysPage').then((m) => ({ default: m.ApiKeysPage })));
const McpConnectPage = lazy(() => import('./pages/settings/McpConnectPage').then((m) => ({ default: m.McpConnectPage })));
const loadMcpAuthorizationsPage = () => import('./pages/settings/McpOAuthPages');
const McpAuthorizationsPage = lazy(() => loadMcpAuthorizationsPage().then((m) => ({ default: m.McpAuthorizationsPage })));
const McpOAuthSettingsPage = lazy(() => loadMcpAuthorizationsPage().then((m) => ({ default: m.McpOAuthSettingsPage })));
const AuditLogsPage = lazy(() => import('./pages/settings/AuditLogsPage').then((m) => ({ default: m.AuditLogsPage })));
const AiSettingsPage = lazy(() => import('./pages/ai/AiSettingsPage').then((m) => ({ default: m.AiSettingsPage })));
const loadAiRequestsPage = () => import('./pages/ai/AiUsage');
const AiRequestsPage = lazy(() => loadAiRequestsPage().then((m) => ({ default: m.AiRequestsPage })));
const AiStatsPage = lazy(() => loadAiRequestsPage().then((m) => ({ default: m.AiStatsPage })));
const AnalysisPage = lazy(() => import('./pages/ai/AnalysisPage').then((m) => ({ default: m.AnalysisPage })));
const LabelsPage = lazy(() => import('./pages/ai/LabelsPage').then((m) => ({ default: m.LabelsPage })));
const PromptsPage = lazy(() => import('./pages/ai/PromptsPage').then((m) => ({ default: m.PromptsPage })));
const ChannelsPage = lazy(() => import('./pages/ai/ChannelsPage').then((m) => ({ default: m.ChannelsPage })));
const DeliveriesPage = lazy(() => import('./pages/notify/DeliveriesPage').then((m) => ({ default: m.DeliveriesPage })));
const RulesPage = lazy(() => import('./pages/ai/RulesPage').then((m) => ({ default: m.RulesPage })));

type AuthStatus = { needsSetup: boolean; user: CurrentUser | null };

/** 首次打开时 index.html 已经和脚本并行发出了请求，直接用；之后（或它失败时）照常请求 */
async function fetchAuthStatus() {
  const early = window.__authStatus;
  window.__authStatus = undefined;
  return (early && (await early)) || api<AuthStatus>('/api/auth/status');
}

export function App() {
  const status = useQuery({ queryKey: ['auth'], queryFn: fetchAuthStatus });
  const userId = status.data?.user?.id;
  useEffect(() => {
    if (userId !== undefined) publishIdentity(userId);
  }, [userId]);
  // 登录后以账号保存的语言为准（换了设备或在别处改过）
  const saved = status.data?.user?.locale;
  useEffect(() => {
    if (isLocale(saved) && saved !== getLocale()) setLocale(saved);
  }, [saved]);
  const { pathname } = useLocation();
  const ready = !status.isPending || pathname === '/oauth/result';
  useEffect(() => {
    if (ready) hideSplash();
  }, [ready]);

  // 授权结果页不经过登录，「登录已过期」这类错误也要能看到
  if (pathname === '/oauth/result')
    return (
      <LoadBoundary>
        <Suspense fallback={null}>
          <OAuthResultPage />
        </Suspense>
      </LoadBoundary>
    );

  if (status.isPending) {
    return (
      <Flex align="center" justify="center" style={{ height: '100%' }}>
        <Spin size="large" />
      </Flex>
    );
  }
  if (!status.data?.user) return <AuthPage mode={status.data?.needsSetup ? 'setup' : 'login'} />;

  return (
    <Routes>
      {/* AI 相关页面原来在设置下，旧地址（书签等）跳到新位置；放在布局外，免得侧栏把旧地址记成「设置」上次打开的页面 */}
      <Route path="/settings/ai" element={<Navigate to="/ai/models" replace />} />
      <Route path="/settings/analysis" element={<Navigate to="/ai/analysis" replace />} />
      <Route path="/settings/channels" element={<Navigate to="/notify/channels" replace />} />
      <Route path="/ai/channels" element={<Navigate to="/notify/channels" replace />} />
      <Route path="/settings/rules" element={<Navigate to="/ai/rules" replace />} />
      <Route path="/settings/audit" element={<Navigate to="/audit" replace />} />
      <Route element={<AppLayout userId={status.data.user.id} username={status.data.user.username} />}>
        <Route path="/" element={<OverviewPage username={status.data.user.username} />} />
        <Route path="/mail" element={<MailPage user={status.data.user} />} />
        <Route path="/outbox" element={<OutboxPage />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/subscriptions" element={<SubscriptionsPage />} />
        <Route path="/contacts" element={<ContactsPage />} />
        <Route path="/reports" element={<ReportsPage />} />
        <Route path="/reports/:id" element={<ReportsPage />} />
        <Route path="/settings/appearance" element={<AppearancePage userId={status.data.user.id} />} />
        <Route path="/settings/language" element={<LanguagePage />} />
        <Route path="/settings/accounts" element={<AccountsPage />} />
        <Route path="/settings/oauth" element={<OAuthAppsPage />} />
        <Route path="/settings/proxies" element={<ProxiesPage />} />
        <Route path="/settings/mcp" element={<McpConnectPage />} />
        <Route path="/settings/api" element={<ApiKeysPage />} />
        <Route path="/settings/mcp-oauth" element={<McpOAuthSettingsPage />} />
        <Route path="/settings/mcp-authorizations" element={<McpAuthorizationsPage />} />
        <Route path="/settings/about" element={<AboutPage />} />
        <Route path="/settings/changelog" element={<ChangelogPage />} />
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
  );
}
