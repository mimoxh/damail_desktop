import {
  AlertOutlined,
  AuditOutlined,
  BarChartOutlined,
  BellOutlined,
  BgColorsOutlined,
  CloudServerOutlined,
  ContactsOutlined,
  ContainerOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  FileTextOutlined,
  FireOutlined,
  HistoryOutlined,
  HomeOutlined,
  HourglassOutlined,
  InboxOutlined,
  InfoCircleOutlined,
  LogoutOutlined,
  MailFilled,
  MailOutlined,
  MenuOutlined,
  MessageOutlined,
  NotificationOutlined,
  ProfileOutlined,
  ReadOutlined,
  RightOutlined,
  RobotOutlined,
  SafetyOutlined,
  SecurityScanOutlined,
  SendOutlined,
  SettingOutlined,
  StarOutlined,
  TagOutlined,
  TagsOutlined,
  TranslationOutlined,
  UserOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Avatar,
  Badge,
  Button,
  ConfigProvider,
  Drawer,
  Flex,
  Menu,
  Spin,
  Tag,
  Typography,
  theme,
  type MenuProps,
} from 'antd';
import { Suspense, useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { Outlet, useLocation, useNavigate, useSearchParams } from 'react-router';
import { api, type CurrentUser, type Folder } from '@web/api';
import { AccountOrderButton } from '@web/components/AccountOrderButton';
import { AccountSettingsModal } from '@web/components/AccountSettings';
import { Assistant, preloadAssistant } from '@web/components/Assistant';
import { ComposeProvider, preloadCompose, useCompose } from '@web/components/Compose';
import { FolderIcon } from '@web/components/FolderIcon';
import { CATEGORY_META } from '@web/components/Insight';
import { labelHasName, labelName } from '@web/components/Labels';
import { LoadBoundary } from '@web/components/LoadBoundary';
import { useUpdateNotice } from '@web/components/UpdateNotice';
import {
  useAccounts,
  useCategories,
  useDraftList,
  useFolders,
  useLabels,
  useLiveEvents,
  usePendingDrafts,
  useStats,
} from '@web/hooks/data';
import { t, useLocale } from '@web/i18n';
import { defaultSenderId } from '@web/lib/accountOrder';
import { archiveSources, flattenFolderTree, type FolderNode } from '@web/lib/folderTree';
import { colorFor, folderLabel, folderTree } from '@web/lib/format';
import { publishIdentity } from '@web/lib/liveSession';
import { categoryOfQuery, categoryQuery, labelOfQuery, labelQuery } from '@web/lib/search';
import { OPEN_DRAFT_EVENT } from '../hooks/useMobileSync';
import { APP_VERSION } from '../lib/about-mobile';
import { useNewRelease } from '../lib/updates-mobile';
import type { MobileState } from '../types';

const CATEGORY_KEYS = [
  'finance',
  'shipping',
  'verification',
  'work',
  'personal',
  'social',
  'notification',
  'marketing',
];

// Same key and format as the web sidebar: "accountId:folderPath" of every collapsed folder
const COLLAPSED_FOLDERS = 'damail.sider.collapsedFolders';
const collapseKey = (accountId: number, node: FolderNode<Folder>) => `${accountId}:${node.key}`;

function loadCollapsedFolders(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS) ?? '[]');
    return Array.isArray(saved) ? saved.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

interface MobileAppLayoutProps {
  userId: number;
  username: string;
  mobileState: MobileState;
  serverOffline: boolean;
  onSwitchServer: () => void;
}

/**
 * Keep AntD Select virtualization enabled by default (so 2,000+ model lists stay virtualized),
 * disabling it only while the Compose modal is mounted so the sender-alias dropdown scrolls
 * natively inside narrow/soft-keyboard viewports without virtual-list height clamping.
 */
function MobileComposeVirtualGuard({ children }: { children: ReactNode }) {
  const [composeOpen, setComposeOpen] = useState(false);

  useEffect(() => {
    const check = () => {
      const open = Boolean(document.querySelector('.compose-modal'));
      setComposeOpen((prev) => (prev === open ? prev : open));
    };
    const scheduleCheck = () => {
      check();
      queueMicrotask(check);
    };
    scheduleCheck();
    const portalObservers = new Map<Node, MutationObserver>();
    const syncPortalObservers = () => {
      for (const child of Array.from(document.body.children)) {
        if (child.id === 'root' || portalObservers.has(child)) continue;
        const obs = new MutationObserver(scheduleCheck);
        obs.observe(child, { childList: true });
        portalObservers.set(child, obs);
      }
      for (const [node, obs] of portalObservers) {
        if (!document.body.contains(node)) {
          obs.disconnect();
          portalObservers.delete(node);
        }
      }
    };
    syncPortalObservers();
    const bodyObserver = new MutationObserver(() => {
      syncPortalObservers();
      scheduleCheck();
    });
    bodyObserver.observe(document.body, { childList: true });
    return () => {
      bodyObserver.disconnect();
      for (const obs of portalObservers.values()) obs.disconnect();
      portalObservers.clear();
    };
  }, []);

  return <ConfigProvider virtual={!composeOpen}>{children}</ConfigProvider>;
}

export function MobileAppLayout(props: MobileAppLayoutProps) {
  return (
    <MobileComposeVirtualGuard>
      <ComposeProvider>
        <MobileShell {...props} />
      </ComposeProvider>
    </MobileComposeVirtualGuard>
  );
}

function MobileShell({
  userId,
  username,
  mobileState,
  serverOffline,
  onSwitchServer,
}: MobileAppLayoutProps) {
  useLiveEvents(userId);
  useCategories();
  useUpdateNotice();

  const zh = useLocale() === 'zh-CN';
  const { token } = theme.useToken();
  const { message, modal } = AntApp.useApp();
  const compose = useCompose();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const qc = useQueryClient();

  const accounts = useAccounts();
  const folders = useFolders();
  const stats = useStats();
  const labels = useLabels();
  const pending = usePendingDrafts();
  const newRelease = useNewRelease();

  const failedCount = useDraftList('failed').data?.length ?? 0;
  const pendingCount = pending.data?.length ?? 0;
  const st = stats.data;
  const totalUnread = st?.inboxUnreadTotal ?? 0;

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [collapsedFolders, setCollapsedFolders] = useState(loadCollapsedFolders);

  // Load the editor while the app is in the foreground so opening it later never waits for the local gateway
  useEffect(() => {
    const timer = window.setTimeout(preloadCompose, 2000);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    const onOpenDraft = (e: Event) => compose({ draftId: (e as CustomEvent<number>).detail });
    window.addEventListener(OPEN_DRAFT_EVENT, onOpenDraft);
    return () => window.removeEventListener(OPEN_DRAFT_EVENT, onOpenDraft);
  }, [compose]);

  const toggleFolder = useCallback((key: string) => {
    setCollapsedFolders((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try {
        localStorage.setItem(COLLAPSED_FOLDERS, JSON.stringify(next));
      } catch {
        // Only the remembered state is lost
      }
      return next;
    });
  }, []);

  const pathname = location.pathname;
  const inThreadDetail = pathname === '/mail' && Boolean(params.get('thread'));

  const activeTab = useMemo(() => {
    if (assistantOpen) return 'assistant';
    if (pathname === '/') return 'home';
    if (pathname.startsWith('/mail')) return 'mail';
    if (pathname.startsWith('/outbox')) return 'outbox';
    if (
      pathname.startsWith('/settings') ||
      pathname.startsWith('/notify') ||
      pathname.startsWith('/ai') ||
      pathname.startsWith('/security') ||
      pathname.startsWith('/audit')
    ) {
      return 'settings';
    }
    return 'home';
  }, [assistantOpen, pathname]);

  const pageTitle = useMemo(() => {
    if (pathname === '/') return t.layout.sections.home;
    if (pathname === '/outbox') return t.layout.sections.drafts;
    if (pathname === '/subscriptions') return t.layout.sections.subscriptions;
    if (pathname === '/contacts') return t.layout.sections.contacts;
    if (pathname.startsWith('/reports')) return t.layout.sections.reports;
    if (pathname === '/dashboard') return t.layout.sections.stats;
    if (pathname === '/audit') return t.layout.sections.audit;
    if (pathname === '/settings/connection') return zh ? '服务连接' : 'Connection';
    if (pathname === '/notify/mobile') return zh ? '通知设置' : 'Notifications';
    if (pathname === '/settings/about') return t.layout.settings.about;
    if (pathname === '/settings/changelog') return t.layout.settings.changelog;
    if (pathname === '/settings/appearance') return t.layout.settings.appearance;
    if (pathname === '/settings/language') return t.layout.settings.language;
    if (pathname === '/settings/accounts') return t.layout.settings.accounts;
    if (pathname.startsWith('/settings')) return t.layout.sections.settings;
    if (pathname.startsWith('/notify')) return t.layout.sections.notify;
    if (pathname.startsWith('/ai')) return t.layout.sections.ai;
    if (pathname.startsWith('/security')) return t.layout.sections.security;
    if (pathname === '/mail') {
      const view = params.get('view') ?? 'inbox';
      const accId = params.get('account');
      const folderId = params.get('folder');
      const q = params.get('q') ?? '';
      if (folderId) {
        const f = folders.data?.find((x) => String(x.id) === folderId);
        if (f) return folderLabel(f);
      }
      if (accId) {
        const a = accounts.data?.find((x) => String(x.id) === accId);
        if (a) return a.name;
      }
      const cat = categoryOfQuery(q);
      if (cat) return CATEGORY_META[cat]?.label ?? cat;
      const lbl = labelOfQuery(q);
      if (lbl) {
        const found = labels.data?.find((l) => labelHasName(l, lbl));
        return found ? labelName(found) : lbl;
      }
      return t.mail.views[view] ?? t.layout.sections.mail;
    }
    return 'DaMail';
  }, [pathname, params, folders.data, accounts.data, labels.data, zh]);

  const startCompose = () => {
    setAssistantOpen(false);
    compose({
      mode: 'new',
      accountId: Number(params.get('account')) || defaultSenderId(accounts.data),
    });
  };

  const logout = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
      publishIdentity(null);
    } catch (e) {
      message.error((e as Error).message);
      return;
    }
    setDrawerOpen(false);
    qc.setQueryData<{ needsSetup: boolean; user: CurrentUser | null }>(['auth'], {
      needsSetup: false,
      user: null,
    });
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
  };

  // Horizontal quick sub-navigation pills for Settings / Notify / AI / Security
  const subNavItems = useMemo(() => {
    if (pathname.startsWith('/settings') || pathname.startsWith('/notify')) {
      return [
        { path: '/settings/connection', label: zh ? '服务连接' : 'Server' },
        { path: '/notify/mobile', label: zh ? '通知' : 'Alerts' },
        { path: '/notify/channels', label: t.layout.notify.channels },
        { path: '/notify/deliveries', label: t.layout.notify.deliveries },
        { path: '/settings/accounts', label: t.layout.settings.accounts },
        { path: '/settings/appearance', label: t.layout.settings.appearance },
        { path: '/settings/language', label: t.layout.settings.language },
        { path: '/settings/about', label: t.layout.settings.about },
        { path: '/settings/changelog', label: t.layout.settings.changelog },
      ];
    }
    if (pathname.startsWith('/ai')) {
      return [
        { path: '/ai/models', label: t.layout.ai.models },
        { path: '/ai/analysis', label: t.layout.ai.mailAnalysis },
        { path: '/ai/labels', label: t.layout.ai.labels },
        { path: '/ai/rules', label: t.layout.ai.rules },
        { path: '/ai/prompts', label: t.layout.ai.prompts },
        { path: '/ai/requests', label: t.layout.ai.requests },
        { path: '/ai/stats', label: t.layout.ai.stats },
      ];
    }
    if (pathname.startsWith('/security')) {
      return [
        { path: '/security', label: t.layout.security.mode },
        { path: '/security/rules', label: t.layout.security.rules },
        { path: '/security/brands', label: t.layout.security.brands },
        { path: '/security/trusted', label: t.layout.security.trusted },
      ];
    }
    return null;
  }, [pathname, zh]);

  const folderRows = useMemo(
    () =>
      new Map(
        (accounts.data ?? []).map((a) => {
          const own = (folders.data ?? []).filter((f) => f.accountId === a.id);
          const rows = flattenFolderTree(
            folderTree(own),
            (f) => f.syncEnabled,
            (node) => collapsedFolders.includes(collapseKey(a.id, node)),
          );
          return [a.id, rows] as const;
        }),
      ),
    [accounts.data, folders.data, collapsedFolders],
  );
  const hasArchive = archiveSources(accounts.data ?? [], folders.data ?? []).length > 0;

  const drawerMenuItems: MenuProps['items'] = useMemo(() => {
    const countBadge = (n: number) =>
      n > 0 ? <span className="mobile-nav-count">{n > 99 ? '99+' : n}</span> : null;

    const row = (label: string, n?: number) => (
      <Flex justify="space-between" align="center" gap={8}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
        {n !== undefined && countBadge(n)}
      </Flex>
    );

    const pinnedLabels = (labels.data ?? []).filter((l) => l.pinned);

    const accountChildren = (accounts.data ?? []).map((acc) => {
      const rows = folderRows.get(acc.id) ?? [];
      if (!rows.length) {
        return {
          key: `/mail?account=${acc.id}`,
          icon: (
            <span
              className="mobile-account-dot"
              style={{ background: acc.color ?? colorFor(acc.id) }}
            />
          ),
          label: acc.name,
        };
      }
      return {
        key: `acc-group:${acc.id}`,
        icon: (
          <span
            className="mobile-account-dot"
            style={{ background: acc.color ?? colorFor(acc.id) }}
          />
        ),
        label: acc.name,
        children: [
          {
            key: `/mail?account=${acc.id}`,
            icon: <MailOutlined />,
            label: zh ? '该邮箱全部邮件' : 'All in account',
          },
          ...rows.map(({ node, depth, expandable, hidden }) => {
            const { folder } = node;
            const unread = [folder?.syncEnabled ? folder : null, ...hidden].reduce((n, f) => n + (f?.unreadCount ?? 0), 0);
            const toggleKey = collapseKey(acc.id, node);
            return {
              // Not synced: offer to turn it on. Not selectable on the server: only groups its subfolders
              key: !folder
                ? `folder-parent:${toggleKey}`
                : folder.syncEnabled
                  ? `/mail?folder=${folder.id}`
                  : `folder-off:${folder.id}`,
              className: folder && !folder.syncEnabled ? 'mobile-folder-off' : undefined,
              icon: (
                <span className="anticon" style={{ marginInlineStart: Math.min(depth, 4) * 12 }}>
                  <FolderIcon folder={folder} />
                </span>
              ),
              label: (
                <Flex justify="space-between" align="center" gap={8}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.name}</span>
                  <Flex align="center" gap={4} style={{ flex: 'none' }}>
                    {countBadge(unread)}
                    {expandable && (
                      <button
                        type="button"
                        className="mobile-folder-toggle"
                        aria-expanded={!hidden.length}
                        aria-label={
                          hidden.length ? t.layout.mail.expandFolder(node.name) : t.layout.mail.collapseFolder(node.name)
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleFolder(toggleKey);
                        }}
                      >
                        <RightOutlined rotate={hidden.length ? 0 : 90} />
                      </button>
                    )}
                  </Flex>
                </Flex>
              ),
            };
          }),
        ],
      };
    });

    return [
      {
        type: 'group',
        label: t.layout.sections.mail,
        children: [
          { key: '/mail', icon: <InboxOutlined />, label: row(t.layout.mail.inbox, totalUnread) },
          {
            key: '/mail?view=important',
            icon: <FireOutlined />,
            label: row(t.layout.mail.important, st?.importantUnread ?? 0),
          },
          {
            key: '/mail?view=waiting',
            icon: <HourglassOutlined />,
            label: row(t.layout.mail.waiting, st?.followUpsDue ?? 0),
          },
          {
            key: '/mail?view=unread',
            icon: <ReadOutlined />,
            label: row(t.layout.mail.unread, st?.unreadTotal ?? 0),
          },
          { key: '/mail?view=starred', icon: <StarOutlined />, label: t.layout.mail.starred },
          { key: '/mail?view=sent', icon: <SendOutlined />, label: t.layout.mail.sent },
          ...(hasArchive
            ? [{ key: '/mail?view=archive', icon: <ContainerOutlined />, label: t.layout.mail.archive }]
            : []),
          { key: '/mail?view=all', icon: <MailOutlined />, label: t.layout.mail.all },
          {
            key: '/mail?view=risky',
            icon: <AlertOutlined />,
            label: row(t.layout.mail.risky, st?.riskyUnread ?? 0),
          },
          { key: '/mail?view=junk', icon: <WarningOutlined />, label: t.layout.mail.junk },
          {
            key: 'cats',
            icon: <TagsOutlined />,
            label: t.layout.mail.categories,
            children: CATEGORY_KEYS.map((c) => ({
              key: `/mail?view=all&q=${encodeURIComponent(categoryQuery(c))}`,
              label: row(CATEGORY_META[c]?.label ?? c, st?.categories?.[c]?.unread ?? 0),
            })),
          },
          ...(pinnedLabels.length > 0
            ? [
                {
                  key: 'lbls',
                  icon: <TagOutlined />,
                  label: t.layout.mail.labels,
                  children: pinnedLabels.map((l) => ({
                    key: `/mail?view=all&q=${encodeURIComponent(labelQuery(labelName(l)))}`,
                    icon: (
                      <span
                        className="nav-label-dot"
                        style={
                          {
                            '--dot':
                              (token as unknown as Record<string, string>)[l.color] ??
                              token.colorPrimary,
                          } as CSSProperties
                        }
                      />
                    ),
                    label: labelName(l),
                  })),
                },
              ]
            : []),
        ],
      },
      ...(accountChildren.length > 0
        ? [
            {
              type: 'group' as const,
              label: (
                <Flex justify="space-between" align="center">
                  {t.layout.mail.accounts}
                  <AccountOrderButton accounts={accounts.data ?? []} compact />
                </Flex>
              ),
              children: accountChildren,
            },
          ]
        : []),
      {
        type: 'group',
        label: zh ? '发件与协同' : 'Workspace',
        children: [
          {
            key: '/outbox?tab=pending',
            icon: <AuditOutlined />,
            label: row(t.outbox.tabs.pending, pendingCount),
          },
          {
            key: '/outbox?tab=failed',
            icon: <ExclamationCircleOutlined />,
            label: row(t.outbox.tabs.failed, failedCount),
          },
          { key: '/subscriptions', icon: <NotificationOutlined />, label: t.layout.sections.subscriptions },
          { key: '/contacts', icon: <ContactsOutlined />, label: t.layout.sections.contacts },
          { key: '/reports', icon: <ProfileOutlined />, label: t.layout.sections.reports },
          { key: '/dashboard', icon: <BarChartOutlined />, label: t.layout.sections.stats },
          { key: '/ai/models', icon: <RobotOutlined />, label: t.layout.sections.ai },
          { key: '/security', icon: <SafetyOutlined />, label: t.layout.sections.security },
          { key: '/audit', icon: <SecurityScanOutlined />, label: t.layout.sections.audit },
        ],
      },
      {
        type: 'group',
        label: t.layout.sections.settings,
        children: [
          { key: '/settings/connection', icon: <CloudServerOutlined />, label: zh ? '服务连接' : 'Server Connection' },
          { key: '/notify/mobile', icon: <BellOutlined />, label: zh ? '通知设置' : 'Notifications' },
          { key: '/settings/accounts', icon: <MailOutlined />, label: t.layout.settings.accounts },
          { key: '/settings/appearance', icon: <BgColorsOutlined />, label: t.layout.settings.appearance },
          { key: '/settings/language', icon: <TranslationOutlined />, label: t.layout.settings.language },
          { key: '/settings/about', icon: <InfoCircleOutlined />, label: t.layout.settings.about },
          { key: '/settings/changelog', icon: <HistoryOutlined />, label: t.layout.settings.changelog },
        ],
      },
    ];
  }, [
    accounts.data,
    folderRows,
    hasArchive,
    toggleFolder,
    labels.data,
    st,
    totalUnread,
    pendingCount,
    failedCount,
    token,
    zh,
  ]);

  const offerFolderSync = (id: string) => {
    const f = folders.data?.find((x) => String(x.id) === id);
    if (!f) return;
    modal.confirm({
      title: t.layout.mail.folderOffTitle(folderLabel(f)),
      content: t.layout.mail.folderOffDesc,
      okText: t.layout.mail.folderOffEnable,
      onOk: async () => {
        try {
          await api(`/api/admin/folders/${f.id}`, { method: 'PATCH', body: { syncEnabled: true } });
          await qc.invalidateQueries({ queryKey: ['folders'] });
          handleNav(`/mail?folder=${f.id}`);
        } catch (e) {
          message.error((e as Error).message);
        }
      },
    });
  };

  const handleNav = (dest: string) => {
    setAssistantOpen(false);
    setDrawerOpen(false);
    navigate(dest);
  };

  return (
    <div className={`mobile-shell${inThreadDetail ? ' is-reading-thread' : ''}`}>
      {/* Safe-area top bar (hidden cleanly when reading a thread so ThreadView's back bar leads) */}
      {!inThreadDetail && (
        <header className="mobile-app-topbar">
          <button
            type="button"
            className="mobile-icon-btn"
            aria-label={zh ? '打开导航菜单' : 'Open menu'}
            onClick={() => setDrawerOpen(true)}
          >
            <MenuOutlined />
          </button>

          <div className="mobile-app-title-wrap">
            <span className="mobile-app-title">{pageTitle}</span>
            {mobileState.activeProfileName && (
              <button
                type="button"
                className={`mobile-server-chip${serverOffline ? ' is-offline' : ''}`}
                onClick={() => handleNav('/settings/connection')}
              >
                <span className="mobile-server-dot" />
                <span className="mobile-server-chip-text">{mobileState.activeProfileName}</span>
              </button>
            )}
          </div>

          <button
            type="button"
            className="mobile-icon-btn mobile-compose-btn"
            aria-label={t.layout.compose}
            disabled={!accounts.data?.length}
            onClick={startCompose}
          >
            <EditOutlined />
          </button>
        </header>
      )}

      {/* Horizontal quick pill bar on Settings / AI / Security pages */}
      {subNavItems && !assistantOpen && (
        <nav className="mobile-subnav" aria-label={zh ? '子栏目导航' : 'Section navigation'}>
          {subNavItems.map((item) => {
            const active = pathname === item.path;
            return (
              <button
                key={item.path}
                type="button"
                className={`mobile-subnav-pill${active ? ' active' : ''}`}
                onClick={() => handleNav(item.path)}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      )}

      {/* Main page content canvas */}
      <main
        className="mobile-canvas"
        style={{ display: assistantOpen ? 'none' : undefined }}
      >
        <div className="mobile-page-inner">
          <LoadBoundary>
            <Suspense fallback={<Spin size="large" style={{ display: 'block', margin: '30vh auto 0' }} />}>
              <Outlet />
            </Suspense>
          </LoadBoundary>
        </div>
      </main>

      {/* Upstream AI Assistant rendered cleanly in full mobile canvas */}
      <Assistant
        open={assistantOpen}
        expanded={true}
        username={username}
        onClose={() => setAssistantOpen(false)}
        onExpand={() => {}}
      />

      {/* Bottom 5-Tab navigation bar (>= 44px touch targets + safe-area-inset-bottom) */}
      <nav className="mobile-tabbar" aria-label={t.layout.mainNav}>
        <button
          type="button"
          className={`mobile-tab${activeTab === 'home' ? ' active' : ''}`}
          aria-current={activeTab === 'home' ? 'page' : undefined}
          onClick={() => handleNav('/')}
        >
          <span className="mobile-tab-icon">
            <HomeOutlined />
          </span>
          <span className="mobile-tab-label">{t.layout.sections.home}</span>
        </button>

        <button
          type="button"
          className={`mobile-tab${activeTab === 'mail' ? ' active' : ''}`}
          aria-current={activeTab === 'mail' ? 'page' : undefined}
          onClick={() => handleNav('/mail')}
        >
          <Badge count={totalUnread} size="small" overflowCount={99} offset={[4, -2]}>
            <span className="mobile-tab-icon">
              <InboxOutlined />
            </span>
          </Badge>
          <span className="mobile-tab-label">{t.layout.sections.mail}</span>
        </button>

        <button
          type="button"
          className={`mobile-tab${activeTab === 'outbox' ? ' active' : ''}`}
          aria-current={activeTab === 'outbox' ? 'page' : undefined}
          onClick={() => handleNav('/outbox')}
        >
          <Badge
            count={pendingCount}
            color={pendingCount ? token.colorWarning : undefined}
            size="small"
            offset={[4, -2]}
          >
            <span className="mobile-tab-icon">
              <FileTextOutlined />
            </span>
          </Badge>
          <span className="mobile-tab-label">{t.layout.sections.drafts}</span>
        </button>

        <button
          type="button"
          className={`mobile-tab${activeTab === 'assistant' ? ' active' : ''}`}
          aria-pressed={assistantOpen}
          onPointerEnter={preloadAssistant}
          onClick={() => setAssistantOpen((prev) => !prev)}
        >
          <span className="mobile-tab-icon">
            <MessageOutlined />
          </span>
          <span className="mobile-tab-label">{t.layout.railShort.assistant ?? t.layout.assistant}</span>
        </button>

        <button
          type="button"
          className={`mobile-tab${activeTab === 'settings' ? ' active' : ''}`}
          aria-current={activeTab === 'settings' ? 'page' : undefined}
          onClick={() => handleNav('/settings/connection')}
        >
          <Badge dot={Boolean(newRelease)} offset={[2, 0]}>
            <span className="mobile-tab-icon">
              <SettingOutlined />
            </span>
          </Badge>
          <span className="mobile-tab-label">{t.layout.sections.settings}</span>
        </button>
      </nav>

      {/* Left slide-out navigation Drawer */}
      <Drawer
        placement="left"
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        size="default"
        styles={{
          wrapper: { width: 'min(84vw, 340px)' },
          body: { padding: 0, display: 'flex', flexDirection: 'column' },
          header: { display: 'none' },
        }}
      >
        <div className="mobile-drawer-header">
          <Flex align="center" gap={10} style={{ minWidth: 0 }}>
            <span className="app-logo" style={{ width: 32, height: 32, fontSize: 16 }}>
              <MailFilled />
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <Flex align="center" gap={6}>
                <Typography.Text strong ellipsis>
                  DaMail
                </Typography.Text>
                <Tag style={{ marginInlineEnd: 0, fontSize: 11 }}>{APP_VERSION}</Tag>
              </Flex>
              <Typography.Text type="secondary" ellipsis style={{ display: 'block', fontSize: 12 }}>
                {mobileState.activeProfileName || mobileState.activeServerUrl || username}
              </Typography.Text>
            </div>
          </Flex>

          <Flex gap={8} style={{ marginTop: 12 }}>
            <Button
              type="primary"
              block
              icon={<EditOutlined />}
              disabled={!accounts.data?.length}
              onClick={() => {
                setDrawerOpen(false);
                startCompose();
              }}
            >
              {t.layout.compose}
            </Button>
            <Button
              icon={<CloudServerOutlined />}
              onClick={() => {
                setDrawerOpen(false);
                onSwitchServer();
              }}
            >
              {zh ? '切服' : 'Server'}
            </Button>
          </Flex>
        </div>

        <div className="mobile-drawer-scroll">
          <Menu
            mode="inline"
            selectedKeys={[`${pathname}${location.search}`]}
            items={drawerMenuItems}
            style={{ borderInlineEnd: 0, background: 'transparent' }}
            onClick={({ key }) => {
              if (key.startsWith('/')) handleNav(key);
              else if (key.startsWith('folder-parent:')) toggleFolder(key.slice('folder-parent:'.length));
              else if (key.startsWith('folder-off:')) offerFolderSync(key.slice('folder-off:'.length));
            }}
          />
        </div>

        <div className="mobile-drawer-footer">
          <Flex align="center" justify="space-between" gap={8}>
            <button
              type="button"
              className="mobile-drawer-user"
              onClick={() => {
                setDrawerOpen(false);
                setSettingsOpen(true);
              }}
            >
              <Avatar size={28} style={{ background: colorFor(username), flex: 'none' }}>
                {username.slice(0, 1).toUpperCase()}
              </Avatar>
              <span className="mobile-drawer-username">{username}</span>
              <UserOutlined style={{ fontSize: 12, opacity: 0.6 }} />
            </button>
            <Button
              type="text"
              danger
              icon={<LogoutOutlined />}
              onClick={() => void logout()}
            >
              {t.layout.logout}
            </Button>
          </Flex>
        </div>
      </Drawer>

      <AccountSettingsModal
        open={settingsOpen}
        username={username}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
