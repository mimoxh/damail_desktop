import { DesktopOutlined } from '@ant-design/icons';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { getLocale } from '@web/i18n';

/**
 * Zero-intrusion native Ant Design menu portal:
 * When the user opens DaMail's Settings section (`/settings/*`), mounts a native
 * "桌面与服务连接" / "Desktop & Server" item inside `#app-nav` under the Basic group
 * without modifying a single line of upstream `web/src/components/AppLayout.tsx`.
 */
export function DesktopSettingsNavPortal() {
  const location = useLocation();
  const navigate = useNavigate();
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const inSettings = location.pathname.startsWith('/settings');
  const active = location.pathname === '/settings/desktop';
  const label = getLocale() === 'zh-CN' ? '桌面与服务连接' : 'Desktop & Server';

  useEffect(() => {
    if (!inSettings) {
      setContainer(null);
      return;
    }

    const locate = () => {
      const list = document.querySelector<HTMLElement>('#app-nav .ant-menu-item-group-list');
      setContainer((prev) => (prev === list ? prev : list));
    };

    locate();
    const observer = new MutationObserver(locate);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [inSettings]);

  if (!inSettings || !container) return null;

  return createPortal(
    <li
      role="menuitem"
      tabIndex={0}
      data-menu-id="app-nav-/settings/desktop"
      className={`ant-menu-item${active ? ' ant-menu-item-selected' : ''}`}
      style={{ paddingLeft: 24 }}
      onClick={() => navigate('/settings/desktop')}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          navigate('/settings/desktop');
        }
      }}
    >
      <DesktopOutlined className="ant-menu-item-icon" />
      <span className="ant-menu-title-content">{label}</span>
    </li>,
    container,
  );
}
