export const DESKTOP_ROUTES = {
  connection: '/settings/connection',
  desktop: '/settings/desktop',
  desktopAbout: '/settings/desktop?section=about',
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
 * Map Rust tray / notification `OpenDesktopSettings` tab identifiers to exact SPA routes.
 */
export function resolveDesktopSettingsActionRoute(tab?: string | null): string {
  if (tab === 'connection' || tab === 'server') {
    return DESKTOP_ROUTES.connection;
  }
  if (tab === 'about') {
    return DESKTOP_ROUTES.desktopAbout;
  }
  return DESKTOP_ROUTES.desktop;
}
