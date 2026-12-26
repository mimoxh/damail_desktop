import { publishIdentity } from '../lib/liveSession';
import {
  AlertOutlined,
  ApiOutlined,
  BarChartOutlined,
  NotificationOutlined,
  BellOutlined,
  ContactsOutlined,
  ContainerOutlined,
  ControlOutlined,
  GlobalOutlined,
  WarningOutlined,
  FireOutlined,
  HourglassOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SafetyOutlined,
  SecurityScanOutlined,
  SlidersOutlined,
  ThunderboltOutlined,
  TrademarkOutlined,
  EditOutlined,
  FileSearchOutlined,
  CodeOutlined,
  FileTextOutlined,
  ProfileOutlined,
  HomeOutlined,
  InboxOutlined,
  LogoutOutlined,
  BgColorsOutlined,
  MailFilled,
  MailOutlined,
  ReadOutlined,
  SendOutlined,
  SettingOutlined,
  StarOutlined,
  UserOutlined,
  MenuFoldOutlined,
  MenuOutlined,
  MessageOutlined,
  MenuUnfoldOutlined,
  CloseOutlined,
  UnorderedListOutlined,
  AccountBookOutlined,
  CarOutlined,
  KeyOutlined,
  SolutionOutlined,
  TeamOutlined,
  TagsOutlined,
  TagOutlined,
  AuditOutlined,
  ClockCircleOutlined,
  TranslationOutlined,
  ExclamationCircleOutlined,
  LineChartOutlined,
  InfoCircleOutlined,
  HistoryOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Avatar, Badge, Button, ConfigProvider, Drawer, Dropdown, Flex, Layout, Menu, Spin, theme, type MenuProps } from 'antd';
import { Fragment, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Link, Outlet, useLocation, useNavigate, useSearchParams } from 'react-router';
import { api, type AccountSummary, type CurrentUser, type Folder } from '../api';
import { t } from '../i18n';
import { useAccounts, useCategories, useDraftList, useFolders, useLabels, useLiveEvents, usePendingDrafts, useStats } from '../hooks/data';
import { useNewRelease } from '../hooks/updates';
import { useViewport } from '../hooks/viewport';
import { DRAFT_TABS, defaultDraftTab } from '../lib/drafts';
import { accountIconDomain, colorFor, folderLabel, folderTree } from '../lib/format';
import { archiveSources, flattenFolderTree, type FolderNode, type FolderTreeRow } from '../lib/folderTree';
import { defaultSenderId } from '../lib/accountOrder';
import { categoryOfQuery, categoryQuery, labelOfQuery, labelQuery } from '../lib/search';
import { CATEGORY_META } from './Insight';
import { labelHasName, labelName } from './Labels';
import { AccountSettingsModal } from './AccountSettings';
import { AccountOrderButton } from './AccountOrderButton';
import { ASSISTANT_EXPANDED_KEY, Assistant, preloadAssistant, readAssistantPref, writeAssistantPref } from './Assistant';
import { ComposeProvider, preloadCompose, useCompose } from './Compose';
import { LoadBoundary } from './LoadBoundary';
import { preloadMailPage } from '../lib/loadMailPage';
import { FolderIcon } from './FolderIcon';
import { NavContextMenu, type NavMenuTarget } from './NavContextMenu';
import { SenderAvatar } from './SenderAvatar';
import { CHANGELOG_PATH, useUpdateNotice } from './UpdateNotice';
import { APP_VERSION } from '../lib/about';
import { RADIUS, useComponentSize, useRadius, type SizeKey } from '../lib/theme';
import { Tooltip } from './Tooltip';

const OPEN_KEYS = 'damail.sider.open';
// 侧栏里收起的文件夹，存「邮箱 ID:文件夹路径」
const COLLAPSED_FOLDERS = 'damail.sider.collapsedFolders';
const WIDTH_KEY = 'damail.sider.width';
const COLLAPSED_KEY = 'damail.sider.collapsed';
const RAIL_WIDTH = 68;

// 菜单面板的配色交给 styles.css 里的 --mh-* 变量（浅色 / 深色各一套），这里只定尺寸和颜色变量的对应关系
// 菜单项高度跟着「组件大小」走，圆角跟着「圆角」走（外观设置）
const NAV_ITEM_HEIGHT: Record<SizeKey, number> = { small: 28, middle: 32, large: 38 };
const navMenuTokens = (size: SizeKey, radius: number) => ({
  itemBg: 'transparent',
  subMenuItemBg: 'transparent',
  itemHeight: NAV_ITEM_HEIGHT[size],
  itemBorderRadius: Math.round(8 * radius),
  itemMarginInline: 8,
  itemMarginBlock: size === 'small' ? 2 : 4,
  iconSize: 15,
  iconMarginInlineEnd: 10,
  itemColor: 'var(--mh-nav-text)',
  itemHoverColor: 'var(--mh-nav-text-strong)',
  itemHoverBg: 'var(--mh-nav-hover)',
  itemActiveBg: 'var(--mh-nav-hover)',
  itemSelectedColor: 'var(--mh-nav-text-strong)',
  itemSelectedBg: 'var(--mh-nav-active)',
  groupTitleColor: 'var(--mh-nav-icon)',
});
const SIDER_MIN = 200;
const SIDER_DEFAULT = 220;
const SIDER_MAX = 380;

// 左侧图标栏的入口，按用途分组：处理邮件（概览、邮件、草稿、订阅、通讯录）→ 回顾（报告、统计）→ 智能 / 安全 / 通知 → 审计，设置固定在底部。
// 邮件、草稿、智能、安全、通知和设置有子菜单，显示在右边面板里；其他入口直接打开页面，面板隐藏
type Section = 'home' | 'mail' | 'drafts' | 'reports' | 'stats' | 'subscriptions' | 'contacts' | 'ai' | 'security' | 'notify' | 'audit' | 'settings';
type PanelSection = 'mail' | 'drafts' | 'ai' | 'security' | 'notify' | 'settings';
// 名字按当前语言取：t.layout.sections[key]
const SECTIONS: { key: Section; icon: ReactNode; home: string }[] = [
  { key: 'home', icon: <HomeOutlined />, home: '/' },
  { key: 'mail', icon: <InboxOutlined className="inbox-icon" />, home: '/mail' },
  { key: 'drafts', icon: <FileTextOutlined />, home: '/outbox' },
  { key: 'subscriptions', icon: <NotificationOutlined />, home: '/subscriptions' },
  { key: 'contacts', icon: <ContactsOutlined />, home: '/contacts' },
  { key: 'reports', icon: <ProfileOutlined />, home: '/reports' },
  { key: 'stats', icon: <BarChartOutlined />, home: '/dashboard' },
  { key: 'ai', icon: <RobotOutlined />, home: '/ai/models' },
  { key: 'security', icon: <SafetyOutlined />, home: '/security' },
  { key: 'notify', icon: <BellOutlined />, home: '/notify/channels' },
  { key: 'audit', icon: <SecurityScanOutlined />, home: '/audit' },
  { key: 'settings', icon: <SettingOutlined />, home: '/settings/accounts' },
];
// 这些入口前面画一条分隔线，把分组隔开
const GROUP_START: Section[] = ['reports', 'ai', 'audit'];
const hasPanel = (x: Section): x is PanelSection => x === 'mail' || x === 'drafts' || x === 'ai' || x === 'security' || x === 'notify' || x === 'settings';
const sectionOf = (path: string): Section => {
  if (path === '/') return 'home';
  if (path === '/outbox') return 'drafts';
  if (/^\/reports(\/|$)/.test(path)) return 'reports';
  if (path === '/dashboard') return 'stats';
  if (path === '/subscriptions') return 'subscriptions';
  if (path === '/contacts') return 'contacts';
  if (path.startsWith('/ai/')) return 'ai';
  if (path === '/security' || path.startsWith('/security/')) return 'security';
  if (path === '/notify' || path.startsWith('/notify/')) return 'notify';
  if (path === '/audit') return 'audit';
  if (path.startsWith('/settings')) return 'settings';
  return 'mail';
};

/**
 * 菜单里的数字：总数浅灰；未读用浅蓝底小标签；需要处理的（待审批、发送失败）用浅橙 / 浅红底小标签。
 * 都是浅底彩色字，不用实色红徽标，整列不会太重。
 */
type CountLevel = 'total' | 'unread' | 'warning' | 'error';
function NavCount({ n, level = 'total' }: { n: number; level?: CountLevel }) {
  return <span className={`nav-count nav-count-${level}`}>{t.layout.shortCount(n)}</span>;
}
// 这些文件夹的未读没意义，垃圾邮件也不该用红点吸引注意，只显示总封数
const UNREADLESS = ['\\Sent', '\\Drafts', '\\Junk', '\\Trash'];

const DRAFT_ICONS: Record<(typeof DRAFT_TABS)[number]['key'], ReactNode> = {
  pending: <AuditOutlined />,
  drafts: <FileTextOutlined />,
  outbox: <ClockCircleOutlined />,
  sent: <SendOutlined />,
  failed: <ExclamationCircleOutlined />,
};

// 侧栏「分类」里列出的 AI 分类；重要、垃圾已有对应入口，不重复
const CATEGORY_ICONS: Array<[string, ReactNode]> = [
  ['finance', <AccountBookOutlined />],
  ['shipping', <CarOutlined />],
  ['verification', <KeyOutlined />],
  ['work', <SolutionOutlined />],
  ['personal', <UserOutlined />],
  ['social', <TeamOutlined />],
  ['notification', <BellOutlined />],
  ['marketing', <TagsOutlined />],
];

const clampWidth = (w: number) => Math.round(Math.min(SIDER_MAX, Math.max(SIDER_MIN, w)));

function loadWidth() {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY));
    return v ? clampWidth(v) : SIDER_DEFAULT;
  } catch {
    return SIDER_DEFAULT;
  }
}

function saveWidth(w: number) {
  try {
    localStorage.setItem(WIDTH_KEY, String(w));
  } catch {
    // 存不下只影响下次打开时的宽度
  }
}

function loadKeys(storageKey: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(storageKey) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

function saveKeys(storageKey: string, keys: string[]) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(keys));
  } catch {
    // 存不下只影响下次打开时的展开状态
  }
}

const isInboxFolder = (f: Folder) => f.specialUse === '\\Inbox' || f.path.toUpperCase() === 'INBOX';
const collapseKey = (accountId: number, node: FolderNode<Folder>) => `${accountId}:${node.key}`;
/** 侧栏里文件夹对应的菜单项。没开启同步的点击时提示开启，服务器上没有的只用来分组，点击时展开 / 收起 */
const folderItemKey = (accountId: number, node: FolderNode<Folder>) => {
  if (!node.folder) return `folder-parent:${collapseKey(accountId, node)}`;
  if (isInboxFolder(node.folder)) return `account:${accountId}`;
  return node.folder.syncEnabled ? `folder:${node.folder.id}` : `folder-off:${node.folder.id}`;
};

function FolderToggle({ name, collapsed, onToggle }: { name: string; collapsed: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="nav-folder-toggle"
      aria-expanded={!collapsed}
      aria-label={collapsed ? t.layout.mail.expandFolder(name) : t.layout.mail.collapseFolder(name)}
      // 只展开 / 收起，不触发菜单项自己的点击（打开文件夹）
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      }}
    >
      <RightOutlined rotate={collapsed ? 0 : 90} />
    </button>
  );
}

function loadCollapsed() {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

// 正常时不显示状态点，免得每个邮箱都挂一个绿点
const STATUS_TOKEN: Record<Exclude<AccountSummary['status'], 'idle'>, 'colorPrimary' | 'colorWarning' | 'colorError' | 'colorTextQuaternary'> = {
  syncing: 'colorPrimary',
  connecting: 'colorWarning',
  error: 'colorError',
  disabled: 'colorTextQuaternary',
};

export function AppLayout({ username, userId }: { username: string; userId: number }) {
  return (
    <ComposeProvider>
      <Shell userId={userId} username={username} />
    </ComposeProvider>
  );
}

function Shell({ username, userId }: { username: string; userId: number }) {
  useLiveEvents(userId);
  const compose = useCompose();
  // 首屏之后空闲时把邮件页和写信窗口先下好
  useEffect(() => {
    const run = () => {
      preloadMailPage();
      preloadCompose();
    };
    if (!window.requestIdleCallback) {
      const timer = setTimeout(run, 2000);
      return () => clearTimeout(timer);
    }
    const id = window.requestIdleCallback(run, { timeout: 5000 });
    return () => window.cancelIdleCallback(id);
  }, []);
  const pending = usePendingDrafts();
  const pendingCount = pending.data?.length ?? 0;
  // GitHub 上有更新的正式版本：设置图标、「更新日志」和头像菜单的版本号上挂红点
  const newRelease = useNewRelease();
  const newDot = newRelease ? <span className="nav-dot" title={t.about.newVersionBadge} /> : null;
  // 草稿面板里各分类的数量；已发送会越来越多，不显示
  const draftCount = {
    drafts: useDraftList('draft,rejected').data?.length ?? 0,
    outbox: useDraftList('queued,sending').data?.length ?? 0,
    failed: useDraftList('failed').data?.length ?? 0,
  };
  const { token } = theme.useToken();
  const { isMobile, isTablet, isDesktop } = useViewport();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const qc = useQueryClient();
  const { message, modal } = AntApp.useApp();
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [tabletDrawerOpen, setTabletDrawerOpen] = useState(false);
  const keepTabletDrawerRef = useRef(false);
  const [drawerSection, setDrawerSection] = useState<PanelSection>(() => {
    const initial = sectionOf(location.pathname);
    return hasPanel(initial) ? initial : 'mail';
  });
  // 手动收起/展开记在本地；窗口变窄时自动收起的不记
  const toggleCollapsed = (next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0');
    } catch {
      // 存不下只影响下次打开时的状态
    }
  };
  // 可以拖面板右边缘拉宽，好看全邮箱地址
  const [siderWidth, setSiderWidth] = useState(loadWidth);
  const [resizing, setResizing] = useState(false);
  const resize = (w: number) => {
    const next = clampWidth(w);
    setSiderWidth(next);
    saveWidth(next);
  };
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  // 助手默认是右下角的浮动小窗，展开后占满内容区（菜单面板也让出来）
  const [assistantExpanded, setAssistantExpanded] = useState(() => readAssistantPref(ASSISTANT_EXPANDED_KEY) === '1');
  const expandAssistant = (v: boolean) => {
    writeAssistantPref(ASSISTANT_EXPANDED_KEY, v ? '1' : null);
    setAssistantExpanded(v);
  };
  // 移动端助手以全屏浮层显示，绝不隐藏底下的 .app-canvas
  const assistantFull = !isMobile && assistantOpen && assistantExpanded;
  // 展开时跳到别的页面（点引用的邮件、点图标栏）就收成小窗，让出内容区；同时自动收起移动/平板导航抽屉
  const navKey = location.pathname + location.search;
  const lastNav = useRef(navKey);
  const fullRef = useRef(assistantFull);
  fullRef.current = assistantFull;
  useEffect(() => {
    if (lastNav.current === navKey) return;
    lastNav.current = navKey;
    if (fullRef.current) expandAssistant(false);
    setMobileDrawerOpen(false);
    if (keepTabletDrawerRef.current) {
      keepTabletDrawerRef.current = false;
    } else {
      setTabletDrawerOpen(false);
    }
  }, [navKey]);
  useEffect(() => {
    if (!isMobile) setMobileDrawerOpen(false);
    if (!isTablet) setTabletDrawerOpen(false);
  }, [isMobile, isTablet]);
  const accounts = useAccounts();
  const folders = useFolders();
  const stats = useStats();
  const labels = useLabels();
  // 分类名称以服务端的为准（拿到后 CATEGORY_META 改用它）
  useCategories();

  // 邮箱默认收起，展开状态记在本地
  const [openKeys, setOpenKeys] = useState(() => loadKeys(OPEN_KEYS));
  const onOpenChange = (keys: string[]) => {
    setOpenKeys(keys);
    saveKeys(OPEN_KEYS, keys);
  };
  // 文件夹默认展开，只记收起的
  const [collapsedFolders, setCollapsedFolders] = useState(() => loadKeys(COLLAPSED_FOLDERS));
  const toggleFolder = useCallback((key: string) => {
    setCollapsedFolders((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      saveKeys(COLLAPSED_FOLDERS, next);
      return next;
    });
  }, []);

  const totalUnread = (accounts.data ?? []).reduce((s, a) => s + a.inboxUnread, 0);
  const importantUnread = stats.data?.importantUnread ?? 0;
  const followUpsDue = stats.data?.followUpsDue ?? 0;
  const st = stats.data;
  // 只同步了默认的系统文件夹时，「全部邮件」和收件箱、已发送重复（不含草稿、垃圾邮件、已删除），不显示
  const hasExtraFolders = (folders.data ?? []).some(
    (f) => f.syncEnabled && f.path.toUpperCase() !== 'INBOX' && !['\\Inbox', '\\Sent', '\\Drafts', '\\Trash', '\\Junk'].includes(f.specialUse ?? ''),
  );

  const hasArchive = archiveSources(accounts.data ?? [], folders.data ?? []).length > 0;
  const hasJunk = (folders.data ?? []).some((f) => f.syncEnabled && f.specialUse === '\\Junk');

  const selectedKey = useMemo(() => {
    if (
      location.pathname.startsWith('/settings') ||
      location.pathname.startsWith('/ai/') ||
      location.pathname === '/security' ||
      location.pathname.startsWith('/security/') ||
      location.pathname.startsWith('/notify/')
    )
      return location.pathname;
    if (location.pathname === '/outbox') return `/outbox?tab=${params.get('tab') ?? defaultDraftTab(pendingCount)}`;
    if (params.get('folder')) return `folder:${params.get('folder')}`;
    const category = !params.get('account') && categoryOfQuery(params.get('q'));
    if (category) return `cat:${category}`;
    const labelName = !params.get('account') && labelOfQuery(params.get('q'));
    const label = labelName && labels.data?.find((l) => labelHasName(l, labelName));
    if (label) return `lbl:${label.id}`;
    if (params.get('account')) return `account:${params.get('account')}`;
    return `view:${params.get('view') ?? 'inbox'}`;
  }, [location.pathname, params, pendingCount, labels.data]);

  const section = sectionOf(location.pathname);
  // 切回某个分区时回到上次在这个分区看的页面
  const lastPath = useRef<Record<Section, string>>(Object.fromEntries(SECTIONS.map((x) => [x.key, x.home])) as Record<Section, string>);
  useEffect(() => {
    lastPath.current[section] = location.pathname + location.search;
  }, [section, location.pathname, location.search]);
  const openSection = (next: Section) => {
    if (isTablet) {
      if (hasPanel(next)) {
        if (next === section) {
          setTabletDrawerOpen((v) => !v);
        } else {
          keepTabletDrawerRef.current = true;
          setTabletDrawerOpen(true);
          navigate(lastPath.current[next]);
        }
        return;
      }
      setTabletDrawerOpen(false);
      if (next !== section) navigate(lastPath.current[next]);
      return;
    }
    if (collapsed && hasPanel(next)) toggleCollapsed(false);
    if (next !== section) navigate(lastPath.current[next]);
  };

  // 每个邮箱在侧栏里显示的文件夹
  const folderRows = useMemo(
    () =>
      new Map(
        (accounts.data ?? []).map((a): [number, FolderTreeRow<Folder>[]] => {
          const own = (folders.data ?? []).filter((f) => f.accountId === a.id);
          return [a.id, flattenFolderTree(folderTree(own), (f) => f.syncEnabled, (n) => collapsedFolders.includes(collapseKey(a.id, n)))];
        }),
      ),
    [accounts.data, folders.data, collapsedFolders],
  );
  // 正在看的文件夹被收起时，高亮收起它的上级
  const visibleKey = (key: string) => {
    if (!key.startsWith('folder:')) return key;
    for (const [accountId, rows] of folderRows) {
      const row = rows.find((r) => r.hidden.some((f) => key === `folder:${f.id}`));
      if (row) return folderItemKey(accountId, row.node);
    }
    return key;
  };

  const items: Record<PanelSection, MenuProps['items']> = useMemo(() => {
    // 未读数前面挂个红点，和总封数区分开
    const unreadMark = (n: number) => <NavCount n={n} level="unread" />;
    // 有未读显示未读（深色加粗）；没有未读或者未读没意义（已发送、草稿、垃圾邮件、已删除）的显示总封数，浅灰
    const folderCount = (unread: number, total: number, unreadless = false) =>
      !unreadless && unread > 0 ? (
        <Tooltip inControl title={t.layout.unreadCount(unread)} placement="right">
          {unreadMark(unread)}
        </Tooltip>
      ) : total > 0 ? (
        <Tooltip inControl title={t.layout.totalCount(total)} placement="right">
          <NavCount n={total} />
        </Tooltip>
      ) : null;
    // 收起后看不到的下级文件夹里的未读，合计到上级
    const hiddenUnread = (row?: FolderTreeRow<Folder>) =>
      (row?.hidden ?? []).reduce((n, f) => n + (UNREADLESS.includes(f.specialUse ?? '') ? 0 : f.unreadCount), 0);
    const folderToggle = (accountId: number, name: string, row?: FolderTreeRow<Folder>) =>
      row?.expandable && <FolderToggle name={name} collapsed={row.hidden.length > 0} onToggle={() => toggleFolder(collapseKey(accountId, row.node))} />;
    const accountItems = (accounts.data ?? []).map((a) => {
      const own = (folders.data ?? []).filter((f) => f.accountId === a.id);
      const inboxTotal = own.filter((f) => f.syncEnabled && isInboxFolder(f)).reduce((n, f) => n + f.localCount, 0);
      const allRows = folderRows.get(a.id) ?? [];
      const inboxRow = allRows.find(({ node }) => node.folder && isInboxFolder(node.folder));
      const rows = allRows.filter((r) => r !== inboxRow);
      return {
        key: `acc:${a.id}`,
        icon: (
          <span className="anticon" style={{ lineHeight: 0 }}>
            <Badge dot={a.status !== 'idle'} color={a.status === 'idle' ? undefined : token[STATUS_TOKEN[a.status]]} offset={[-2, 18]}>
              <SenderAvatar
                address={a.email}
                name={a.name}
                size={20}
                iconDomain={accountIconDomain(a)}
                color={a.color ?? colorFor(a.id)}
                text={a.name.trim().slice(0, 1).toUpperCase()}
              />
            </Badge>
          </span>
        ),
        label: (
          <Tooltip inControl title={`${a.email} · ${t.layout.accountStatus[a.status]}${a.lastError ? `：${a.lastError}` : ''}`} placement="right">
            <Flex justify="space-between" align="center" gap={8}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.name}</span>
              {!openKeys.includes(`acc:${a.id}`) && a.inboxUnread > 0 && <span style={{ marginInlineEnd: 18 }}>{unreadMark(a.inboxUnread)}</span>}
            </Flex>
          </Tooltip>
        ),
        children: [
          {
            key: `account:${a.id}`,
            icon: (
              <span className="anticon nav-folder-icon">
                {folderToggle(a.id, t.layout.mail.inbox, inboxRow)}
                <InboxOutlined className="inbox-icon" />
              </span>
            ),
            label: (
              <Flex justify="space-between" align="center" gap={8}>
                <span>{t.layout.mail.inbox}</span>
                {folderCount(a.inboxUnread + hiddenUnread(inboxRow), inboxTotal)}
              </Flex>
            ),
          },
          ...rows.map((r) => {
            const { node, depth } = r;
            const f = node.folder?.syncEnabled ? node.folder : null;
            // 侧栏较窄，缩进太大名字会显示不下；层级很深时不再继续缩进
            const indent = Math.min(depth, 4) * 8;
            return {
              key: folderItemKey(a.id, node),
              className: f || !node.folder ? undefined : 'nav-folder-off',
              icon: (
                <span className="anticon nav-folder-icon" style={{ marginInlineStart: indent }}>
                  {folderToggle(a.id, node.name, r)}
                  <FolderIcon folder={node.folder} />
                </span>
              ),
              label: (
                <Flex justify="space-between" align="center" gap={8}>
                  <span title={node.folder && !f ? t.layout.mail.folderOff(node.name) : node.name} style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {node.name}
                  </span>
                  {folderCount((f && !UNREADLESS.includes(f.specialUse ?? '') ? f.unreadCount : 0) + hiddenUnread(r), f?.localCount ?? 0)}
                </Flex>
              ),
            };
          }),
        ],
      };
    });

    // 分类收起时在标题上显示未读合计，和邮箱一样
    const catsOpen = openKeys.includes('cats') || selectedKey.startsWith('cat:');
    const catUnread = CATEGORY_ICONS.reduce((sum, [c]) => sum + (st?.categories[c]?.unread ?? 0), 0);
    // 标签：只列出「侧栏显示」的，和分类一样收起时标题上显示未读合计
    const pinnedLabels = (labels.data ?? []).filter((l) => l.pinned);
    const labelCount = (id: number) => st?.labels?.[id] ?? labels.data?.find((l) => l.id === id) ?? { total: 0, unread: 0 };
    const lblsOpen = openKeys.includes('lbls') || selectedKey.startsWith('lbl:');
    const lblUnread = pinnedLabels.reduce((sum, l) => sum + labelCount(l.id).unread, 0);
    const count = (n: number, level: CountLevel = 'total') => (n > 0 ? <NavCount n={n} level={level} /> : null);
    const group = (label: ReactNode, children: NonNullable<MenuProps['items']>, key?: string) => [
      { type: 'group' as const, ...(key ? { key } : {}), label, children },
    ];
    const row = (text: string, extra: ReactNode) => (
      <Flex justify="space-between" align="center" gap={8}>
        <span>{text}</span>
        {extra}
      </Flex>
    );

    return {
      mail: [
        { key: 'view:inbox', icon: <InboxOutlined className="inbox-icon" />, label: row(t.layout.mail.inbox, count(totalUnread, 'unread')) },
        { key: 'view:important', icon: <FireOutlined />, label: row(t.layout.mail.important, count(importantUnread, 'unread')) },
        {
          key: 'view:waiting',
          icon: <HourglassOutlined />,
          label: (
            <Tooltip inControl title={followUpsDue ? t.layout.mail.followUpsDue(followUpsDue) : t.layout.mail.waitingHint} placement="right">
              {row(t.layout.mail.waiting, followUpsDue ? count(followUpsDue, 'unread') : count(st?.waitingTotal ?? 0))}
            </Tooltip>
          ),
        },
        { key: 'view:unread', icon: <ReadOutlined />, label: row(t.layout.mail.unread, count(st?.unreadTotal ?? 0)) },
        { key: 'view:starred', icon: <StarOutlined />, label: row(t.layout.mail.starred, count(st?.starredTotal ?? 0)) },
        { key: 'view:sent', icon: <SendOutlined />, label: row(t.layout.mail.sent, count(st?.sentTotal ?? 0)) },
        // 有的邮箱没有归档文件夹；都没有时不显示
        ...(hasArchive ? [{ key: 'view:archive', icon: <ContainerOutlined />, label: row(t.layout.mail.archive, count(st?.archiveTotal ?? 0)) }] : []),
        ...(hasExtraFolders ? [{ key: 'view:all', icon: <MailOutlined />, label: row(t.layout.mail.all, count(st?.allTotal ?? 0)) }] : []),
        // 所有邮箱的垃圾邮件：「全部邮件」等视图不含垃圾邮件，误判进去的邮件在这里集中看
        ...(hasJunk ? [{ key: 'view:junk', icon: <WarningOutlined />, label: row(t.layout.mail.junk, count(st?.junkTotal ?? 0)) }] : []),
        // 安全检测判为可疑或危险的邮件（不含垃圾邮件、垃圾箱），有未读时数字按警示色显示
        {
          key: 'view:risky',
          icon: <AlertOutlined />,
          label: row(t.layout.mail.risky, count(st?.riskyTotal ?? 0, st?.riskyUnread ? 'warning' : 'total')),
        },
        // AI 分类，默认收起，展开状态和邮箱一起记在本地
        {
          key: 'cats',
          icon: <TagsOutlined />,
          label: (
            <Flex justify="space-between" align="center" gap={8}>
              <span>{t.layout.mail.categories}</span>
              {!catsOpen && catUnread > 0 && <span style={{ marginInlineEnd: 18 }}>{unreadMark(catUnread)}</span>}
            </Flex>
          ),
          children: CATEGORY_ICONS.map(([c, icon]) => ({
            key: `cat:${c}`,
            icon,
            label: (
              <Flex justify="space-between" align="center" gap={8}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{CATEGORY_META[c]?.label ?? c}</span>
                {folderCount(st?.categories[c]?.unread ?? 0, st?.categories[c]?.total ?? 0)}
              </Flex>
            ),
          })),
        },
        {
          key: 'lbls',
          icon: <TagOutlined />,
          label: (
            <Flex justify="space-between" align="center" gap={8}>
              <span>{t.layout.mail.labels}</span>
              {!lblsOpen && lblUnread > 0 && <span style={{ marginInlineEnd: 18 }}>{unreadMark(lblUnread)}</span>}
            </Flex>
          ),
          children: [
            ...pinnedLabels.map((l) => ({
              key: `lbl:${l.id}`,
              icon: (
                <span
                  className="nav-label-dot"
                  style={{ '--dot': (token as unknown as Record<string, string>)[l.color] ?? token.colorPrimary } as CSSProperties}
                />
              ),
              label: (
                <Flex justify="space-between" align="center" gap={8}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{labelName(l)}</span>
                  {folderCount(labelCount(l.id).unread, labelCount(l.id).total)}
                </Flex>
              ),
            })),
          ],
        },
        ...(accountItems.length
          ? group(row(t.layout.mail.accounts, <AccountOrderButton accounts={accounts.data ?? []} compact />), accountItems, 'accounts')
          : []),
      ],
      drafts: DRAFT_TABS.map((tab) => ({
        key: `/outbox?tab=${tab.key}`,
        icon: DRAFT_ICONS[tab.key],
        label: row(
          t.outbox.tabs[tab.key],
          tab.key === 'pending'
            ? count(pendingCount, 'warning')
            : tab.key === 'failed'
              ? count(draftCount.failed, 'error')
              : tab.key === 'sent'
                ? null
                : count(draftCount[tab.key]),
        ),
      })),
      // 按依赖排：先有模型，才能分析邮件、打分类与标签，再按分析结果执行收信规则，最后微调提示词
      ai: [
        ...group(t.layout.ai.analysis, [
          { key: '/ai/models', icon: <RobotOutlined />, label: t.layout.ai.models },
          { key: '/ai/analysis', icon: <FileSearchOutlined />, label: t.layout.ai.mailAnalysis },
          { key: '/ai/labels', icon: <TagOutlined />, label: t.layout.ai.labels },
          { key: '/ai/rules', icon: <ThunderboltOutlined />, label: t.layout.ai.rules },
          { key: '/ai/prompts', icon: <CodeOutlined />, label: t.layout.ai.prompts },
        ]),
        ...group(t.layout.ai.usage, [
          { key: '/ai/requests', icon: <UnorderedListOutlined />, label: t.layout.ai.requests },
          { key: '/ai/stats', icon: <LineChartOutlined />, label: t.layout.ai.stats },
        ]),
      ],
      security: [
        { key: '/security', icon: <AlertOutlined />, label: t.layout.security.mode },
        { key: '/security/rules', icon: <SlidersOutlined />, label: t.layout.security.rules },
        { key: '/security/brands', icon: <TrademarkOutlined />, label: t.layout.security.brands },
        { key: '/security/trusted', icon: <SafetyCertificateOutlined />, label: t.layout.security.trusted },
      ],
      notify: [
        { key: '/notify/channels', icon: <BellOutlined />, label: t.layout.notify.channels },
        { key: '/notify/deliveries', icon: <HistoryOutlined />, label: t.layout.notify.deliveries },
      ],
      settings: [
        ...group(t.layout.settings.basic, [
          { key: '/settings/appearance', icon: <BgColorsOutlined />, label: t.layout.settings.appearance },
          { key: '/settings/language', icon: <TranslationOutlined />, label: t.layout.settings.language },
        ]),
        ...group(t.layout.settings.mailAccess, [
          { key: '/settings/accounts', icon: <MailOutlined />, label: t.layout.settings.accounts },
          { key: '/settings/oauth', icon: <SafetyCertificateOutlined />, label: t.layout.settings.oauthApps },
          { key: '/settings/proxies', icon: <GlobalOutlined />, label: t.layout.settings.proxies },
        ]),
        ...group(t.layout.settings.openApi, [
          { key: '/settings/mcp', icon: <ApiOutlined />, label: t.layout.settings.mcp },
          { key: '/settings/api', icon: <KeyOutlined />, label: t.layout.settings.apiKey },
          { key: '/settings/mcp-oauth', icon: <ControlOutlined />, label: t.layout.settings.oauthSettings },
          { key: '/settings/mcp-authorizations', icon: <SafetyOutlined />, label: t.layout.settings.oauthGrants },
        ]),
        ...group(t.layout.settings.aboutGroup, [
          { key: '/settings/about', icon: <InfoCircleOutlined />, label: t.layout.settings.about },
          {
            key: '/settings/changelog',
            icon: <HistoryOutlined />,
            label: (
              <>
                {t.layout.settings.changelog}
                {newDot}
              </>
            ),
          },
        ]),
      ],
    };
  }, [
    accounts.data,
    folders.data,
    st,
    totalUnread,
    importantUnread,
    followUpsDue,
    hasExtraFolders,
    hasJunk,
    hasArchive,
    labels.data,
    openKeys,
    folderRows,
    toggleFolder,
    selectedKey,
    token,
    pendingCount,
    draftCount.drafts,
    draftCount.outbox,
    draftCount.failed,
    newDot,
  ]);

  // 侧栏菜单项左键点击去的地址
  const urlOf = (key: string): string | null => {
    if (key.startsWith('/')) return key;
    const [kind, value] = key.split(':');
    const next = new URLSearchParams();
    if (kind === 'view' && value !== 'inbox') next.set('view', value!);
    if (kind === 'account' || kind === 'acc') next.set('account', value!);
    if (kind === 'folder') next.set('folder', value!);
    if (kind === 'folder-off' || kind === 'folder-parent') return null;
    if (kind === 'cat') {
      next.set('view', 'all');
      next.set('q', categoryQuery(value!));
    }
    if (kind === 'lbl') {
      const label = labels.data?.find((l) => String(l.id) === value);
      if (!label) return null;
      next.set('view', 'all');
      next.set('q', labelQuery(labelName(label)));
    }
    return `/mail${next.size ? `?${next}` : ''}`;
  };
  // 路由切换在 transition 里渲染，选中高亮要等新页面渲染完才出现，看起来卡。
  // 点击时先单独把高亮切过去（普通更新，立即提交），页面随后渲染
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  useEffect(() => setPendingKey(null), [location.key]);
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
          navigate(`/mail?folder=${f.id}`);
        } catch (e) {
          message.error((e as Error).message);
        }
      },
    });
  };
  const onClick: MenuProps['onClick'] = ({ key }) => {
    if (key.startsWith('folder-parent:')) return toggleFolder(key.slice('folder-parent:'.length));
    if (key.startsWith('folder-off:')) return offerFolderSync(key.slice('folder-off:'.length));
    const url = urlOf(key);
    if (!url) return;
    if (key !== selectedKey) setPendingKey(key);
    navigate(url);
  };
  const onDrawerMenuClick: MenuProps['onClick'] = (info) => {
    onClick(info);
    // 只是展开 / 收起，还没选好要看的文件夹
    if (info.key.startsWith('folder-parent:')) return;
    setMobileDrawerOpen(false);
    setTabletDrawerOpen(false);
  };

  // 侧栏右键菜单：按菜单项算出名称、筛选条件、未读数
  const [navMenu, setNavMenu] = useState<NavMenuTarget | null>(null);
  const navMenuInfo = (key: string): Omit<NavMenuTarget, 'x' | 'y'> | null => {
    const [kind, value] = key.split(':');
    const url = urlOf(key);
    if (!url || !value) return null;
    const st = stats.data;
    if (kind === 'view') {
      if (value === 'sent' || value === 'waiting' || value === 'junk') return null;
      const unread: Record<string, number | undefined> = { inbox: totalUnread, important: importantUnread, unread: st?.unreadTotal, risky: st?.riskyUnread };
      const name = t.layout.mail[value as 'inbox' | 'important' | 'unread' | 'starred' | 'archive' | 'all' | 'risky'];
      return { name, url, unreadFilter: value !== 'unread', markRead: { body: { view: value }, unread: unread[value] } };
    }
    if (kind === 'cat')
      return {
        name: CATEGORY_META[value]?.label ?? value,
        url,
        unreadFilter: true,
        markRead: { body: { view: 'all', q: categoryQuery(value) }, unread: st?.categories[value]?.unread ?? 0 },
        category: true,
      };
    if (kind === 'lbl') {
      const label = labels.data?.find((l) => String(l.id) === value);
      if (!label) return null;
      const unread = st?.labels?.[label.id]?.unread ?? label.unread;
      return { name: labelName(label), url, unreadFilter: true, markRead: { body: { view: 'all', q: labelQuery(labelName(label)) }, unread }, label };
    }
    if (kind === 'acc' || kind === 'account') {
      const a = accounts.data?.find((x) => String(x.id) === value);
      if (!a) return null;
      return {
        name: kind === 'acc' ? a.name : `${a.name} · ${t.layout.mail.inbox}`,
        url,
        unreadFilter: true,
        markRead: { body: { account: a.id }, unread: a.inboxUnread },
        accountId: a.id,
      };
    }
    if (kind === 'folder') {
      const f = folders.data?.find((x) => String(x.id) === value);
      if (!f) return null;
      const unreadless = UNREADLESS.includes(f.specialUse ?? '');
      return {
        name: folderLabel(f),
        url,
        unreadFilter: !unreadless,
        markRead: unreadless ? undefined : { body: { folder: f.id }, unread: f.unreadCount },
        accountId: f.accountId,
      };
    }
    return null;
  };
  const onNavContextMenu = (e: ReactMouseEvent) => {
    // 按住 Shift 保留浏览器自己的菜单
    if (e.shiftKey) return;
    const el = (e.target as HTMLElement).closest('[data-menu-id]');
    const key = el?.getAttribute('data-menu-id')?.replace(/^app-nav-/, '');
    const info = key ? navMenuInfo(key) : null;
    if (!info) return;
    e.preventDefault();
    setNavMenu({ x: e.clientX, y: e.clientY, ...info });
  };
  const closeNavMenu = useCallback(() => setNavMenu(null), []);

  const componentSize = useComponentSize();
  const radiusScale = RADIUS[useRadius()].scale;
  useUpdateNotice();
  // 先把登录状态改成未登录，界面立即切到登录页；再清掉其余缓存的数据。
  // 不能直接 qc.clear()：登录状态的查询也会被删掉，页面收不到变化，看起来点了没反应
  const logout = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
      publishIdentity(null);
    } catch (e) {
      message.error((e as Error).message);
      return;
    }
    qc.setQueryData<{ needsSetup: boolean; user: CurrentUser | null }>(['auth'], { needsSetup: false, user: null });
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
  };

  const panelHidden = collapsed || !hasPanel(section) || assistantFull;
  const panelVisible = isDesktop ? !panelHidden : isTablet ? tabletDrawerOpen && hasPanel(section) : false;
  // 在别的分区或者面板收起时看不到未读数，在「邮件」图标上挂个红点
  const mailDot = (!panelVisible || section !== 'mail') && totalUnread > 0;
  const mobileMenuDot = (section !== 'mail' && totalUnread > 0) || pendingCount > 0 || Boolean(newRelease);
  // 移动端查看单封会话时由 ThreadView 接管顶部返回栏，隐藏壳层顶栏避免双顶栏
  const hideMobileTopbar = isMobile && location.pathname === '/mail' && Boolean(params.get('thread'));
  const startCompose = () => compose({ mode: 'new', accountId: Number(params.get('account')) || defaultSenderId(accounts.data) });
  const current = SECTIONS.find((x) => x.key === section)!;

  const mobileTitle = useMemo(() => {
    const subpageTitles: Record<string, string> = {
      '/ai/models': t.layout.ai.models,
      '/ai/analysis': t.layout.ai.mailAnalysis,
      '/ai/labels': t.layout.ai.labels,
      '/ai/rules': t.layout.ai.rules,
      '/ai/prompts': t.layout.ai.prompts,
      '/ai/requests': t.layout.ai.requests,
      '/ai/stats': t.layout.ai.stats,
      '/security': t.layout.security.mode,
      '/security/rules': t.layout.security.rules,
      '/security/brands': t.layout.security.brands,
      '/security/trusted': t.layout.security.trusted,
      '/notify/channels': t.layout.notify.channels,
      '/notify/deliveries': t.layout.notify.deliveries,
      '/settings/appearance': t.layout.settings.appearance,
      '/settings/language': t.layout.settings.language,
      '/settings/accounts': t.layout.settings.accounts,
      '/settings/oauth': t.layout.settings.oauthApps,
      '/settings/proxies': t.layout.settings.proxies,
      '/settings/mcp': t.layout.settings.mcp,
      '/settings/api': t.layout.settings.apiKey,
      '/settings/mcp-oauth': t.layout.settings.oauthSettings,
      '/settings/mcp-authorizations': t.layout.settings.oauthGrants,
      '/settings/about': t.layout.settings.about,
      '/settings/changelog': t.layout.settings.changelog,
    };
    const subpage = subpageTitles[location.pathname];
    if (subpage) return subpage;
    if (location.pathname === '/outbox') {
      const tab = (params.get('tab') ?? defaultDraftTab(pendingCount)) as (typeof DRAFT_TABS)[number]['key'];
      return t.outbox.tabs[tab] ?? t.layout.sections.drafts;
    }
    if (location.pathname === '/mail') {
      const folderId = params.get('folder');
      if (folderId) {
        const f = folders.data?.find((x) => String(x.id) === folderId);
        if (f) {
          const acc = accounts.data?.find((a) => a.id === f.accountId);
          return acc ? `${acc.name} · ${folderLabel(f)}` : folderLabel(f);
        }
      }
      const q = params.get('q') ?? '';
      const aiMode = params.get('ai') === '1' && Boolean(q);
      const accountId = params.get('account');
      if (!aiMode && !accountId) {
        const category = categoryOfQuery(q);
        if (category) return CATEGORY_META[category]?.label ?? category;
        const lblName = labelOfQuery(q);
        if (lblName) {
          const label = labels.data?.find((l) => labelHasName(l, lblName));
          return label ? labelName(label) : lblName;
        }
      }
      if (accountId) {
        const acc = accounts.data?.find((a) => String(a.id) === accountId);
        if (acc) return acc.name;
      }
      const view = params.get('view') ?? 'inbox';
      const mailViews: Record<string, string> = {
        inbox: t.layout.mail.inbox,
        important: t.layout.mail.important,
        waiting: t.layout.mail.waiting,
        unread: t.layout.mail.unread,
        starred: t.layout.mail.starred,
        sent: t.layout.mail.sent,
        archive: t.layout.mail.archive,
        junk: t.layout.mail.junk,
        risky: t.layout.mail.risky,
        all: t.layout.mail.all,
      };
      return mailViews[view] ?? t.layout.sections.mail;
    }
    return t.layout.sections[section];
  }, [location.pathname, params, pendingCount, folders.data, accounts.data, labels.data, section]);

  const effectiveOpenKeys = [
    ...openKeys,
    ...(selectedKey.startsWith('cat:') && !openKeys.includes('cats') ? ['cats'] : []),
    ...(selectedKey.startsWith('lbl:') && !openKeys.includes('lbls') ? ['lbls'] : []),
  ];

  const accountDropdownMenu: MenuProps = {
    items: [
      { type: 'group', label: t.layout.admin(username) },
      { key: 'settings', icon: <UserOutlined />, label: t.layout.accountSettings },
      { type: 'divider' },
      { key: 'logout', icon: <LogoutOutlined />, label: t.layout.logout, danger: true },
      { type: 'divider' },
      // 版本号和更新日志入口，点了去「关于」页的更新日志
      {
        key: 'changelog',
        icon: <InfoCircleOutlined />,
        label: (
          <>
            <span className="menu-version">{t.layout.versionItem(APP_VERSION)}</span>
            {newDot}
          </>
        ),
      },
    ],
    onClick: ({ key }) => {
      if (key === 'logout') void logout();
      else if (key === 'changelog') navigate(CHANGELOG_PATH);
      else setSettingsOpen(true);
    },
  };

  const openMobileDrawer = () => {
    setDrawerSection(hasPanel(section) ? section : 'mail');
    setMobileDrawerOpen(true);
  };

  const mobileRailItem = (x: (typeof SECTIONS)[number]) => {
    const panel = hasPanel(x.key);
    const isActive = panel && x.key === drawerSection;
    const isCurrent = x.key === section;
    return (
      <button
        key={x.key}
        type="button"
        className={`mobile-drawer-rail-item${isActive ? ' active' : ''}${isCurrent ? ' is-current' : ''}`}
        title={t.layout.sections[x.key]}
        aria-current={isCurrent ? 'page' : undefined}
        onClick={() => {
          if (hasPanel(x.key)) {
            setDrawerSection(x.key);
          } else {
            setMobileDrawerOpen(false);
            if (x.key !== section) navigate(lastPath.current[x.key]);
          }
        }}
      >
        <Badge
          dot={(x.key === 'mail' && totalUnread > 0) || (x.key === 'settings' && Boolean(newRelease))}
          count={x.key === 'drafts' ? pendingCount : undefined}
          color={x.key === 'drafts' && pendingCount ? token.colorWarning : undefined}
          size="small"
          title={x.key === 'drafts' && pendingCount ? t.layout.pendingApproval(pendingCount) : undefined}
          offset={x.key === 'drafts' ? [4, 0] : [-1, 2]}
        >
          <span className="rail-icon">{x.icon}</span>
        </Badge>
        <span className="rail-label">
          {(x.key === 'subscriptions' || x.key === 'contacts' || x.key === 'notify' ? t.layout.railShort[x.key] : null) ?? t.layout.sections[x.key]}
        </span>
      </button>
    );
  };

  const railItem = (x: (typeof SECTIONS)[number]) => (
    <button
      key={x.key}
      type="button"
      className={`rail-item${x.key === section && !assistantFull ? ' active' : ''}`}
      title={t.layout.sections[x.key]}
      aria-current={x.key === section ? 'page' : undefined}
      onClick={() => {
        if (assistantFull) expandAssistant(false);
        openSection(x.key);
      }}
    >
      <Badge
        dot={(x.key === 'mail' && mailDot) || (x.key === 'settings' && Boolean(newRelease))}
        // 只有草稿显示数字；其他图标传 count=0 时 antd 不显示红点（dot && !isZero），所以不传
        count={x.key === 'drafts' ? pendingCount : undefined}
        color={x.key === 'drafts' && pendingCount ? token.colorWarning : undefined}
        size="small"
        title={x.key === 'drafts' && pendingCount ? t.layout.pendingApproval(pendingCount) : undefined}
        offset={x.key === 'drafts' ? [4, 0] : [-1, 2]}
      >
        <span className="rail-icon">{x.icon}</span>
      </Badge>
      <span className="rail-label">
        {(x.key === 'subscriptions' || x.key === 'contacts' || x.key === 'notify' ? t.layout.railShort[x.key] : null) ?? t.layout.sections[x.key]}
      </span>
    </button>
  );

  const railSections = useMemo(() => SECTIONS.filter((x) => x.key !== 'settings'), []);
  const railSectionKey = railSections.map((x) => x.key).join(',');
  const railScrollRef = useRef<HTMLDivElement>(null);
  const railBottomRef = useRef<HTMLDivElement>(null);
  // 记住带文字时滚动区和底部「助手 / 设置」一共需要多高，用于切回带文字模式时避免在临界高度来回跳
  const railRequiredHeight = useRef(0);
  const [railCompact, setRailCompact] = useState(false);
  const railCompactRef = useRef(railCompact);
  railCompactRef.current = railCompact;

  const measureRail = useCallback(() => {
    const el = railScrollRef.current;
    if (!el) return;
    // 横向布局（如窄屏底栏）不启用紧凑模式
    if (getComputedStyle(el).flexDirection !== 'column') {
      railRequiredHeight.current = 0;
      if (railCompactRef.current) {
        railCompactRef.current = false;
        setRailCompact(false);
      }
      return;
    }
    if (!el.clientHeight) return;
    const bottomHeight = railBottomRef.current?.getBoundingClientRect().height ?? 0;
    if (!railCompactRef.current) {
      if (el.scrollHeight > el.clientHeight + 1) {
        // 紧凑模式也会让底部「助手 / 设置」变矮，把两块合起来量，切回时才不会因为滚动区变高而反复横跳
        railRequiredHeight.current = el.scrollHeight + bottomHeight;
        railCompactRef.current = true;
        setRailCompact(true);
      }
    } else if (railRequiredHeight.current > 0 && el.clientHeight + bottomHeight >= railRequiredHeight.current + 1) {
      railRequiredHeight.current = 0;
      railCompactRef.current = false;
      setRailCompact(false);
    }
  }, []);

  useLayoutEffect(() => {
    // 入口变化时先切回带文字状态，让下一次布局测量最新的所需高度
    if (railCompactRef.current) {
      railRequiredHeight.current = 0;
      railCompactRef.current = false;
      setRailCompact(false);
      return;
    }
    measureRail();
  }, [railSectionKey, measureRail]);

  useLayoutEffect(() => {
    measureRail();
  }, [railCompact, isMobile, measureRail]);

  useEffect(() => {
    const el = railScrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measureRail);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureRail, isMobile]);

  const settingsSection = SECTIONS.find((x) => x.key === 'settings')!;

  return (
    <Layout hasSider={!isMobile} className={`app-shell${isMobile ? ' is-mobile' : ''}${isTablet ? ' is-tablet' : ''}`} style={{ height: '100%' }}>
      {!isMobile && (
        <Flex
          vertical
          align="center"
          component="nav"
          aria-label={t.layout.mainNav}
          className={`app-rail${railCompact ? ' rail-compact' : ''}`}
          style={{ width: RAIL_WIDTH, flex: 'none', height: '100%' }}
        >
          <Flex align="center" justify="center" style={{ height: 56, flex: 'none' }}>
            <Link
              to="/"
              className="app-logo"
              aria-label={t.layout.backHome}
              title={t.layout.sections.home}
              onClick={() => isTablet && setTabletDrawerOpen(false)}
            >
              <MailFilled />
            </Link>
          </Flex>
          {/* 面板收起或平板模式下写邮件按钮挪到图标栏 */}
          {(collapsed || isTablet) && section === 'mail' && (
            <Tooltip title={t.layout.compose} placement="right">
              <Button
                type="primary"
                aria-label={t.layout.compose}
                icon={<EditOutlined />}
                disabled={!accounts.data?.length}
                style={{ width: 40, height: 40, marginBottom: 8, flex: 'none' }}
                onClick={() => {
                  if (isTablet) setTabletDrawerOpen(false);
                  startCompose();
                }}
                onPointerEnter={preloadCompose}
              />
            </Tooltip>
          )}
          {/* 入口多，窗口矮时这一段可以滚动，设置和头像始终在底部 */}
          <Flex ref={railScrollRef} vertical align="center" gap={4} className="rail-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', width: '100%' }}>
            {railSections.map((x) => (
              <Fragment key={x.key}>
                {GROUP_START.includes(x.key) && <div className="rail-sep" role="separator" />}
                {railItem(x)}
              </Fragment>
            ))}
          </Flex>
          {((isDesktop && collapsed) || isTablet) && hasPanel(section) && (
            <Tooltip title={isTablet && tabletDrawerOpen ? t.layout.collapseMenu : t.layout.expandMenu} placement="right">
              <Button
                type="text"
                aria-label={isTablet && tabletDrawerOpen ? t.layout.collapseMenu : t.layout.expandMenu}
                aria-expanded={isTablet ? tabletDrawerOpen : undefined}
                icon={isTablet && tabletDrawerOpen ? <MenuFoldOutlined style={{ fontSize: 16 }} /> : <MenuUnfoldOutlined style={{ fontSize: 16 }} />}
                onClick={() => (isTablet ? setTabletDrawerOpen((v) => !v) : toggleCollapsed(false))}
              />
            </Tooltip>
          )}
          {/* AI 助手入口放在图标栏，不再浮在内容上挡住分页和按钮 */}
          <Flex ref={railBottomRef} vertical align="center" gap={4} style={{ paddingTop: 4, flex: 'none' }}>
            <button
              type="button"
              className={`rail-item${assistantOpen ? ' active' : ''}`}
              title={t.layout.assistantTitle}
              aria-pressed={assistantOpen}
              onClick={() => {
                if (isTablet) setTabletDrawerOpen(false);
                setAssistantOpen(!assistantOpen);
              }}
              onPointerEnter={preloadAssistant}
            >
              <span className="rail-icon">
                <MessageOutlined />
              </span>
              <span className="rail-label">{t.layout.railShort.assistant ?? t.layout.assistant}</span>
            </button>
            {railItem(settingsSection)}
          </Flex>
          <Dropdown trigger={['click']} placement="topLeft" menu={accountDropdownMenu}>
            <Button type="text" aria-label={t.layout.accountMenu(username)} style={{ width: 44, height: 44, padding: 0, margin: '8px 0 12px', flex: 'none' }}>
              <Avatar size={30} style={{ background: colorFor(username) }}>
                {username.slice(0, 1).toUpperCase()}
              </Avatar>
            </Button>
          </Dropdown>
        </Flex>
      )}
      {isDesktop && (
        <Layout.Sider
          width={siderWidth}
          collapsedWidth={0}
          collapsible
          trigger={null}
          collapsed={panelHidden}
          onCollapse={(next, type) => (type === 'responsive' ? setCollapsed(next) : toggleCollapsed(next))}
          breakpoint="lg"
          theme="light"
          className="app-sider"
          style={{ transition: resizing ? 'none' : undefined }}
        >
          {/* 固定内容宽度，收起动画时菜单不被挤压换行；按分区重建，切换分区或面板出现时菜单淡入滑入 */}
          <Flex key={section} vertical className="app-sider-inner" style={{ height: '100%', width: siderWidth }}>
            <Flex align="center" style={{ height: 56, padding: '0 10px 0 18px', flex: 'none' }}>
              <span className="app-nav-title" style={{ flex: 1 }}>
                {t.layout.sections[current.key]}
              </span>
              <Tooltip title={t.layout.collapseMenu}>
                <Button
                  type="text"
                  size="small"
                  aria-label={t.layout.collapseMenu}
                  icon={<MenuFoldOutlined />}
                  onClick={() => toggleCollapsed(true)}
                  style={{ color: token.colorTextTertiary }}
                />
              </Tooltip>
            </Flex>
            {section === 'mail' && (
              <Button
                type="primary"
                icon={<EditOutlined />}
                disabled={!accounts.data?.length}
                onClick={startCompose}
                onPointerEnter={preloadCompose}
                className="compose-button"
                style={{ margin: '0 8px 8px', flex: 'none' }}
              >
                {t.layout.compose}
              </Button>
            )}
            <ConfigProvider theme={{ components: { Menu: navMenuTokens(componentSize, radiusScale) } }}>
              <Menu
                // 固定 id：菜单项的 data-menu-id 是「app-nav-<key>」，右键菜单靠它找到点的是哪一项
                id="app-nav"
                className="app-nav"
                onContextMenu={onNavContextMenu}
                mode="inline"
                items={hasPanel(section) ? items[section] : []}
                selectedKeys={[visibleKey(pendingKey ?? selectedKey)]}
                // 选中某个分类 / 标签时自动展开对应的分组
                openKeys={effectiveOpenKeys}
                onOpenChange={onOpenChange}
                onClick={onClick}
                style={{ borderInlineEnd: 0, flex: 1, minHeight: 0, overflow: 'auto' }}
              />
            </ConfigProvider>
          </Flex>
          {!panelHidden && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t.layout.resizeMenu}
              aria-valuemin={SIDER_MIN}
              aria-valuemax={SIDER_MAX}
              aria-valuenow={siderWidth}
              tabIndex={0}
              title={t.layout.resizeHint}
              onPointerDown={(e) => {
                e.preventDefault();
                const left = e.currentTarget.parentElement!.getBoundingClientRect().left;
                e.currentTarget.setPointerCapture(e.pointerId);
                setResizing(true);
                const el = e.currentTarget;
                const move = (ev: PointerEvent) => setSiderWidth(clampWidth(ev.clientX - left));
                const up = (ev: PointerEvent) => {
                  el.removeEventListener('pointermove', move);
                  el.removeEventListener('pointerup', up);
                  el.removeEventListener('pointercancel', up);
                  setResizing(false);
                  resize(ev.clientX - left);
                };
                el.addEventListener('pointermove', move);
                el.addEventListener('pointerup', up);
                el.addEventListener('pointercancel', up);
              }}
              onDoubleClick={() => resize(SIDER_DEFAULT)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  e.preventDefault();
                  resize(siderWidth + (e.key === 'ArrowRight' ? 16 : -16));
                }
              }}
              // 悬停交给 CSS :hover；不用 pointerenter/leave 记状态，否则鼠标停在拖动条上时面板被隐藏（切到没有子菜单的页面），
              // 收不到 pointerleave，面板再出现时细线会一直亮着
              className={`sider-resize${resizing ? ' active' : ''}`}
            />
          )}
        </Layout.Sider>
      )}
      {isMobile && !hideMobileTopbar && (
        <header className="mobile-topbar">
          <Button
            type="text"
            className="mobile-topbar-btn mobile-topbar-menu"
            aria-label={t.layout.openMenu}
            aria-expanded={mobileDrawerOpen}
            onClick={openMobileDrawer}
          >
            <Badge dot={mobileMenuDot} offset={[-2, 3]}>
              <MenuOutlined style={{ fontSize: 18 }} />
            </Badge>
          </Button>
          <span className="mobile-topbar-title" title={mobileTitle}>
            {mobileTitle}
          </span>
          <div className="mobile-topbar-actions">
            {Boolean(accounts.data?.length) && (
              <Button
                type="text"
                className="mobile-topbar-btn"
                aria-label={t.layout.compose}
                icon={<EditOutlined style={{ fontSize: 17 }} />}
                onClick={startCompose}
              />
            )}
            <Button
              type="text"
              className={`mobile-topbar-btn${assistantOpen ? ' is-active' : ''}`}
              aria-label={t.layout.assistantTitle}
              aria-pressed={assistantOpen}
              icon={<MessageOutlined style={{ fontSize: 17 }} />}
              onClick={() => setAssistantOpen(!assistantOpen)}
              onPointerEnter={preloadAssistant}
            />
            <Dropdown trigger={['click']} placement="bottomRight" menu={accountDropdownMenu}>
              <Button type="text" className="mobile-topbar-btn" aria-label={t.layout.accountMenu(username)}>
                <Avatar size={28} style={{ background: colorFor(username) }}>
                  {username.slice(0, 1).toUpperCase()}
                </Avatar>
              </Button>
            </Dropdown>
          </div>
        </header>
      )}
      {isTablet && (
        <Drawer
          placement="left"
          size={280}
          open={tabletDrawerOpen && hasPanel(section)}
          onClose={() => setTabletDrawerOpen(false)}
          closable={false}
          focusable={{ trap: false }}
          rootClassName="tablet-nav-drawer"
          styles={{
            header: { display: 'none' },
            body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' },
          }}
        >
          <div className="tablet-nav-head">
            <span className="app-nav-title" style={{ flex: 1 }}>
              {t.layout.sections[current.key]}
            </span>
            <Button
              type="text"
              className="mobile-drawer-close"
              aria-label={t.layout.closeMenu}
              icon={<CloseOutlined />}
              onClick={() => setTabletDrawerOpen(false)}
            />
          </div>
          {section === 'mail' && (
            <Button
              type="primary"
              icon={<EditOutlined />}
              disabled={!accounts.data?.length}
              onClick={() => {
                setTabletDrawerOpen(false);
                startCompose();
              }}
              className="compose-button"
              style={{ margin: '0 8px 8px', flex: 'none' }}
            >
              {t.layout.compose}
            </Button>
          )}
          <ConfigProvider theme={{ components: { Menu: navMenuTokens(componentSize, radiusScale) } }}>
            <Menu
              id="app-nav"
              className="app-nav"
              onContextMenu={onNavContextMenu}
              mode="inline"
              items={hasPanel(section) ? items[section] : []}
              selectedKeys={[visibleKey(pendingKey ?? selectedKey)]}
              openKeys={effectiveOpenKeys}
              onOpenChange={onOpenChange}
              onClick={onDrawerMenuClick}
              style={{ borderInlineEnd: 0, flex: 1, minHeight: 0, overflow: 'auto' }}
            />
          </ConfigProvider>
        </Drawer>
      )}
      {isMobile && (
        <Drawer
          placement="left"
          size="min(340px, 90vw)"
          open={mobileDrawerOpen}
          onClose={() => setMobileDrawerOpen(false)}
          closable={false}
          rootClassName="mobile-nav-drawer"
          styles={{
            header: { display: 'none' },
            body: { padding: 0, display: 'flex', flexDirection: 'row', height: '100%', overflow: 'hidden' },
          }}
        >
          <nav className="mobile-drawer-rail" aria-label={t.layout.mainNav}>
            <div className="mobile-drawer-logo">
              <Link to="/" className="app-logo" aria-label={t.layout.backHome} onClick={() => setMobileDrawerOpen(false)}>
                <MailFilled />
              </Link>
            </div>
            <div className="mobile-drawer-rail-scroll">
              {railSections.map((x) => (
                <Fragment key={x.key}>
                  {GROUP_START.includes(x.key) && <div className="rail-sep" role="separator" />}
                  {mobileRailItem(x)}
                </Fragment>
              ))}
            </div>
            <div className="mobile-drawer-rail-foot">{mobileRailItem(settingsSection)}</div>
          </nav>
          <div className="mobile-drawer-pane">
            <div className="mobile-drawer-head">
              <span className="app-nav-title" style={{ flex: 1 }}>
                {t.layout.sections[drawerSection]}
              </span>
              <Button
                type="text"
                className="mobile-drawer-close"
                aria-label={t.layout.closeMenu}
                icon={<CloseOutlined />}
                onClick={() => setMobileDrawerOpen(false)}
              />
            </div>
            {drawerSection === 'mail' && (
              <Button
                type="primary"
                icon={<EditOutlined />}
                disabled={!accounts.data?.length}
                onClick={() => {
                  setMobileDrawerOpen(false);
                  startCompose();
                }}
                className="compose-button"
                style={{ margin: '0 8px 8px', flex: 'none' }}
              >
                {t.layout.compose}
              </Button>
            )}
            <ConfigProvider
              theme={{
                components: {
                  Menu: {
                    ...navMenuTokens(componentSize, radiusScale),
                    itemHeight: Math.max(40, NAV_ITEM_HEIGHT[componentSize]),
                  },
                },
              }}
            >
              <Menu
                id="app-nav"
                className="app-nav"
                mode="inline"
                items={items[drawerSection]}
                selectedKeys={[visibleKey(pendingKey ?? selectedKey)]}
                openKeys={effectiveOpenKeys}
                onOpenChange={onOpenChange}
                onClick={onDrawerMenuClick}
                style={{ borderInlineEnd: 0, flex: 1, minHeight: 0, overflow: 'auto' }}
              />
            </ConfigProvider>
          </div>
        </Drawer>
      )}
      <Layout.Content className="app-canvas" style={{ minWidth: 0, display: assistantFull ? 'none' : undefined }}>
        {/* 按分区重建：切换分区时新页面淡入、轻轻上移，避免整块内容瞬间替换显得闪 */}
        <div key={section} className="app-page">
          <LoadBoundary>
            <Suspense fallback={<Spin size="large" style={{ display: 'block', margin: '30vh auto 0' }} />}>
              <Outlet />
            </Suspense>
          </LoadBoundary>
        </div>
      </Layout.Content>
      <Assistant open={assistantOpen} expanded={assistantExpanded} username={username} onClose={() => setAssistantOpen(false)} onExpand={expandAssistant} />
      <NavContextMenu target={navMenu} onClose={closeNavMenu} />
      <AccountSettingsModal open={settingsOpen} username={username} onClose={() => setSettingsOpen(false)} />
    </Layout>
  );
}
