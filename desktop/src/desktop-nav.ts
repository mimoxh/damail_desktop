export const DESKTOP_ROUTES = {
  connection: '/settings/connection',
  desktop: '/settings/desktop',
  desktopAbout: '/settings/desktop?section=about',
  notifications: '/notify/desktop',
} as const;

export type DesktopSettingsRoute =
  | typeof DESKTOP_ROUTES.connection
  | typeof DESKTOP_ROUTES.desktop;

export interface DesktopSettingsNavItem {
  key: DesktopSettingsRoute;
  route: DesktopSettingsRoute;
  icon: 'connection' | 'desktop';
  label: string;
}

export interface DesktopSettingsNavGroup {
  groupTitle: string;
  items: DesktopSettingsNavItem[];
}

export interface DesktopNotifyNavItem {
  key: typeof DESKTOP_ROUTES.notifications;
  route: typeof DESKTOP_ROUTES.notifications;
  icon: 'desktop-notify';
  label: string;
}

/**
 * Single source of truth for the native `#app-nav` Desktop settings group.
 * Keeps concise 4-character Chinese labels matching upstream DaMail's Settings sidebar.
 */
export function getDesktopSettingsNavGroup(locale: string): DesktopSettingsNavGroup {
  const zh = locale === 'zh-CN';
  return {
    groupTitle: zh ? '桌面客户端' : 'Desktop App',
    items: [
      {
        key: DESKTOP_ROUTES.connection,
        route: DESKTOP_ROUTES.connection,
        icon: 'connection',
        label: zh ? '服务连接' : 'Server Connection',
      },
      {
        key: DESKTOP_ROUTES.desktop,
        route: DESKTOP_ROUTES.desktop,
        icon: 'desktop',
        label: zh ? '桌面设置' : 'Desktop Settings',
      },
    ],
  };
}

/**
 * Single source of truth for the native `#app-nav` item injected at the top of the
 * left-sidebar Bell ("通知" / "Notifications") section.
 */
export function getDesktopNotifyNavItem(locale: string): DesktopNotifyNavItem {
  const zh = locale === 'zh-CN';
  return {
    key: DESKTOP_ROUTES.notifications,
    route: DESKTOP_ROUTES.notifications,
    icon: 'desktop-notify',
    label: zh ? '本机桌面通知' : 'Desktop Notifications',
  };
}

/**
 * Map Rust tray / notification `OpenDesktopSettings` tab identifiers to exact SPA routes.
 */
export function resolveDesktopSettingsActionRoute(tab?: string | null): string {
  if (tab === 'notifications' || tab === 'notify') {
    return DESKTOP_ROUTES.notifications;
  }
  if (tab === 'connection' || tab === 'server') {
    return DESKTOP_ROUTES.connection;
  }
  if (tab === 'about') {
    return DESKTOP_ROUTES.desktopAbout;
  }
  return DESKTOP_ROUTES.desktop;
}
