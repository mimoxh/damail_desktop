import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DESKTOP_ROUTES,
  getDesktopSettingsNavGroup,
  resolveDesktopSettingsActionRoute,
} from '../src/desktop-nav.ts';

describe('getDesktopSettingsNavGroup', () => {
  it('returns localized Chinese group with Service Connection and Desktop Settings', () => {
    const group = getDesktopSettingsNavGroup('zh-CN');
    assert.equal(group.groupTitle, '桌面客户端');
    assert.deepEqual(
      group.items.map((item) => ({ route: item.route, icon: item.icon, label: item.label })),
      [
        { route: '/settings/connection', icon: 'connection', label: '服务连接' },
        { route: '/settings/desktop', icon: 'desktop', label: '桌面设置' },
      ],
    );
  });

  it('returns localized English group with Server Connection and Desktop Settings', () => {
    const group = getDesktopSettingsNavGroup('en-US');
    assert.equal(group.groupTitle, 'Desktop App');
    assert.deepEqual(
      group.items.map((item) => ({ route: item.route, icon: item.icon, label: item.label })),
      [
        { route: '/settings/connection', icon: 'connection', label: 'Server Connection' },
        { route: '/settings/desktop', icon: 'desktop', label: 'Desktop Settings' },
      ],
    );
  });
});

describe('resolveDesktopSettingsActionRoute', () => {
  it('maps tray and action tabs to exact connection, desktop, or about routes', () => {
    assert.equal(resolveDesktopSettingsActionRoute('connection'), DESKTOP_ROUTES.connection);
    assert.equal(resolveDesktopSettingsActionRoute('server'), DESKTOP_ROUTES.connection);
    assert.equal(resolveDesktopSettingsActionRoute('desktop'), DESKTOP_ROUTES.desktop);
    assert.equal(resolveDesktopSettingsActionRoute('about'), DESKTOP_ROUTES.desktopAbout);
    assert.equal(resolveDesktopSettingsActionRoute(null), DESKTOP_ROUTES.desktop);
    assert.equal(resolveDesktopSettingsActionRoute(undefined), DESKTOP_ROUTES.desktop);
  });
});
