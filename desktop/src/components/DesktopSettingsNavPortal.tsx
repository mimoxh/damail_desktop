import { CloudServerOutlined, DesktopOutlined } from '@ant-design/icons';
import { Tooltip } from 'antd';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { useLocale } from '@web/i18n';
import { getDesktopSettingsNavGroup } from '../desktop-nav';

const GROUP_MARKER_ATTR = 'data-desktop-nav-group';

/**
 * Zero-intrusion native Ant Design menu portal:
 * When the user opens DaMail's Settings section (`/settings/*`), inserts a native
 * Ant Design `.ant-menu-item-group` ("桌面客户端" / "Desktop App") right below the Basic
 * group inside `#app-nav`, hosting two independent items:
 * - "服务连接" / "Server Connection" (`/settings/connection`)
 * - "桌面设置" / "Desktop Settings" (`/settings/desktop`)
 * without modifying a single line of upstream `web/src/components/AppLayout.tsx`.
 */
export function DesktopSettingsNavPortal() {
  const location = useLocation();
  const navigate = useNavigate();
  const locale = useLocale();
  const [groupHost, setGroupHost] = useState<HTMLLIElement | null>(null);
  const inSettings = location.pathname.startsWith('/settings');

  useEffect(() => {
    if (!inSettings) {
      setGroupHost(null);
      document.querySelectorAll(`#app-nav > li[${GROUP_MARKER_ATTR}]`).forEach((el) => el.remove());
      return;
    }

    let createdEl: HTMLLIElement | null = null;

    const ensureHost = () => {
      const nav = document.getElementById('app-nav');
      if (!nav) {
        setGroupHost(null);
        return;
      }

      // Reuse our existing host element if still attached inside `#app-nav`
      const existing = nav.querySelector<HTMLLIElement>(`:scope > li[${GROUP_MARKER_ATTR}]`);
      if (existing) {
        createdEl = existing;
        setGroupHost((prev) => (prev === existing ? prev : existing));
        return;
      }

      const li = document.createElement('li');
      li.setAttribute('role', 'presentation');
      li.setAttribute(GROUP_MARKER_ATTR, '1');
      li.className = 'ant-menu-item-group';

      // Insert right after the first upstream group ("基础设置" / "Basic") so it is immediately visible
      const firstGroup = nav.querySelector(':scope > li.ant-menu-item-group');
      if (firstGroup && firstGroup.nextSibling) {
        nav.insertBefore(li, firstGroup.nextSibling);
      } else {
        nav.appendChild(li);
      }

      createdEl = li;
      setGroupHost(li);
    };

    ensureHost();
    const observer = new MutationObserver(ensureHost);
    observer.observe(document.body, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      if (createdEl && createdEl.parentNode) {
        createdEl.parentNode.removeChild(createdEl);
      }
      setGroupHost(null);
    };
  }, [inSettings]);

  if (!inSettings || !groupHost) return null;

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
    groupHost,
  );
}
