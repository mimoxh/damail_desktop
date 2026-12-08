import { CloudServerOutlined, DesktopOutlined } from '@ant-design/icons';
import { Tooltip } from 'antd';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { useLocale } from '@web/i18n';
import { getDesktopNotifyNavItem, getDesktopSettingsNavGroup } from '../desktop-nav';

const SETTINGS_GROUP_MARKER_ATTR = 'data-desktop-nav-group';
const NOTIFY_HOST_MARKER_ATTR = 'data-desktop-notify-host';

/**
 * Zero-intrusion native Ant Design menu portal:
 * 1. When in Settings (`/settings/*`), inserts a native `.ant-menu-item-group`
 *    ("桌面客户端" / "Desktop App") below Basic inside `#app-nav` with:
 *    - "服务连接" / "Server Connection" (`/settings/connection`)
 *    - "桌面设置" / "Desktop Settings" (`/settings/desktop`)
 * 2. When in Notifications (`/notify` or `/notify/*`), inserts a native menu item
 *    at the top of `#app-nav`:
 *    - "本机桌面通知" / "Desktop Notifications" (`/notify/desktop`)
 *    alongside upstream "通知渠道" (`/notify/channels`) and "推送记录" (`/notify/deliveries`),
 *    with strict mutually exclusive `ant-menu-item-selected` highlight and zero DOM residue
 *    when switching to any other section.
 */
export function DesktopSettingsNavPortal() {
  const location = useLocation();
  const navigate = useNavigate();
  const locale = useLocale();
  const [settingsHost, setSettingsHost] = useState<HTMLLIElement | null>(null);
  const [notifyHost, setNotifyHost] = useState<HTMLLIElement | null>(null);

  const inSettings = location.pathname.startsWith('/settings');
  const inNotify = location.pathname === '/notify' || location.pathname.startsWith('/notify/');

  // Settings section portal (`/settings/*`)
  useEffect(() => {
    if (!inSettings) {
      setSettingsHost(null);
      document
        .querySelectorAll(`#app-nav > li[${SETTINGS_GROUP_MARKER_ATTR}]`)
        .forEach((el) => el.remove());
      return;
    }

    let createdEl: HTMLLIElement | null = null;

    const ensureHost = () => {
      const nav = document.getElementById('app-nav');
      if (!nav) {
        setSettingsHost(null);
        return;
      }

      const existing = nav.querySelector<HTMLLIElement>(
        `:scope > li[${SETTINGS_GROUP_MARKER_ATTR}]`,
      );
      if (existing) {
        createdEl = existing;
        setSettingsHost((prev) => (prev === existing ? prev : existing));
        return;
      }

      const li = document.createElement('li');
      li.setAttribute('role', 'presentation');
      li.setAttribute(SETTINGS_GROUP_MARKER_ATTR, '1');
      li.className = 'ant-menu-item-group';

      const firstGroup = nav.querySelector(':scope > li.ant-menu-item-group');
      if (firstGroup && firstGroup.nextSibling) {
        nav.insertBefore(li, firstGroup.nextSibling);
      } else {
        nav.appendChild(li);
      }

      createdEl = li;
      setSettingsHost(li);
    };

    ensureHost();
    const observer = new MutationObserver(ensureHost);
    observer.observe(document.body, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      if (createdEl && createdEl.parentNode) {
        createdEl.parentNode.removeChild(createdEl);
      }
      setSettingsHost(null);
    };
  }, [inSettings]);

  // Notifications section portal (`/notify/*`)
  useEffect(() => {
    if (!inNotify) {
      setNotifyHost(null);
      document
        .querySelectorAll(`#app-nav > li[${NOTIFY_HOST_MARKER_ATTR}]`)
        .forEach((el) => el.remove());
      return;
    }

    let createdEl: HTMLLIElement | null = null;

    const ensureHost = () => {
      const nav = document.getElementById('app-nav');
      if (!nav) {
        setNotifyHost(null);
        return;
      }

      const existing = nav.querySelector<HTMLLIElement>(
        `:scope > li[${NOTIFY_HOST_MARKER_ATTR}]`,
      );
      if (existing) {
        // Keep pinned to the very top of `#app-nav` if Ant Design re-rendered children
        if (nav.firstElementChild !== existing) {
          nav.insertBefore(existing, nav.firstChild);
        }
        createdEl = existing;
        setNotifyHost((prev) => (prev === existing ? prev : existing));
        return;
      }

      const li = document.createElement('li');
      li.setAttribute('role', 'presentation');
      li.setAttribute(NOTIFY_HOST_MARKER_ATTR, '1');
      li.className = 'ant-menu-item-group desktop-notify-nav-host';

      nav.insertBefore(li, nav.firstChild);

      createdEl = li;
      setNotifyHost(li);
    };

    ensureHost();
    const observer = new MutationObserver(ensureHost);
    observer.observe(document.body, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      if (createdEl && createdEl.parentNode) {
        createdEl.parentNode.removeChild(createdEl);
      }
      setNotifyHost(null);
    };
  }, [inNotify]);

  const settingsPortal =
    inSettings && settingsHost
      ? (() => {
          const { groupTitle, items } = getDesktopSettingsNavGroup(locale);
          return createPortal(
            <>
              <div role="presentation" className="ant-menu-item-group-title" title={groupTitle}>
                {groupTitle}
              </div>
              <ul className="ant-menu-item-group-list">
                {items.map((item) => {
                  const active = location.pathname === item.route;
                  return (
                    <Tooltip key={item.key} title={item.label} placement="right" mouseEnterDelay={0.45}>
                      <li
                        role="menuitem"
                        tabIndex={0}
                        title={item.label}
                        aria-current={active ? 'page' : undefined}
                        data-menu-id={`app-nav-${item.route}`}
                        className={`ant-menu-item${active ? ' ant-menu-item-selected' : ''}`}
                        style={{ paddingLeft: 24 }}
                        onClick={() => navigate(item.route)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            navigate(item.route);
                          }
                        }}
                      >
                        {item.icon === 'connection' ? (
                          <CloudServerOutlined className="ant-menu-item-icon" />
                        ) : (
                          <DesktopOutlined className="ant-menu-item-icon" />
                        )}
                        <span className="ant-menu-title-content">{item.label}</span>
                      </li>
                    </Tooltip>
                  );
                })}
              </ul>
            </>,
            settingsHost,
          );
        })()
      : null;

  const notifyPortal =
    inNotify && notifyHost
      ? (() => {
          const item = getDesktopNotifyNavItem(locale);
          const active = location.pathname === item.route;
          return createPortal(
            <ul className="ant-menu-item-group-list">
              <Tooltip title={item.label} placement="right" mouseEnterDelay={0.45}>
                <li
                  role="menuitem"
                  tabIndex={0}
                  title={item.label}
                  aria-current={active ? 'page' : undefined}
                  data-menu-id={`app-nav-${item.route}`}
                  className={`ant-menu-item${active ? ' ant-menu-item-selected' : ''}`}
                  style={{ paddingLeft: 24 }}
                  onClick={() => navigate(item.route)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      navigate(item.route);
                    }
                  }}
                >
                  <DesktopOutlined className="ant-menu-item-icon" />
                  <span className="ant-menu-title-content">{item.label}</span>
                </li>
              </Tooltip>
            </ul>,
            notifyHost,
          );
        })()
      : null;

  return (
    <>
      {settingsPortal}
      {notifyPortal}
    </>
  );
}
