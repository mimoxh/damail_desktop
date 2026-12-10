import { useEffect, useState } from 'react';
import { useLocale } from '@web/i18n';
import { desktopApi, hasTauri, listenDesktop } from '../desktop-api';
import type { WindowStatePayload } from '../types';

interface DesktopTitleBarProps {
  /** 'auth' blends with auth page bg; 'shell' blends with main glassmorphic shell bg */
  surface: 'auth' | 'shell';
  platform?: string;
  serverLabel?: string | null;
  serverOffline?: boolean;
  onClickServerNode?: () => void;
}

/**
 * Integrated cross-platform titlebar:
 * - Windows: pixel-accurate 32px Windows 11 Segoe Fluent caption controls
 * - macOS: 38px immersive overlay titlebar with left traffic-light safe inset (resets in fullscreen)
 */
export function DesktopTitleBar({
  surface,
  platform = 'windows',
  serverLabel,
  serverOffline,
  onClickServerNode,
}: DesktopTitleBarProps) {
  const zh = useLocale() === 'zh-CN';
  const isMac = platform === 'macos';
  const [winState, setWinState] = useState<WindowStatePayload>({
    maximized: false,
    focused: true,
    fullscreen: false,
  });

  useEffect(() => {
    if (!hasTauri()) return;
    let active = true;
    void desktopApi
      .windowState()
      .then((s) => {
        if (active) setWinState(s);
      })
      .catch(() => {});

    let unlisten: (() => void) | null = null;
    void listenDesktop<WindowStatePayload>('desktop:window-state', (payload) => {
      if (active) setWinState(payload);
    }).then((fn) => {
      if (!active) fn();
      else unlisten = fn;
    });

    const onBlur = () => setWinState((s) => ({ ...s, focused: false }));
    const onFocus = () => setWinState((s) => ({ ...s, focused: true }));
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);

    return () => {
      active = false;
      unlisten?.();
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  const toggleMaximize = () => {
    if (!hasTauri()) return;
    void desktopApi
      .windowToggleMaximize()
      .then((next) => setWinState((s) => ({ ...s, maximized: next })))
      .catch(() => {});
  };

  return (
    <header
      className={`win-titlebar surface-${surface}${isMac ? ' is-macos' : ''}${winState.fullscreen ? ' is-fullscreen' : ''}${winState.focused ? '' : ' is-unfocused'}`}
      role="banner"
    >
      <div className="win-titlebar-left" data-tauri-drag-region>
        <span className="win-titlebar-brand" data-tauri-drag-region>
          <svg
            className="win-titlebar-icon"
            viewBox="0 0 64 64"
            fill="none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="dm-tb-g" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor="#5a9bff" />
                <stop offset="1" stopColor="#1677ff" />
              </linearGradient>
            </defs>
            <rect width="64" height="64" rx="18" fill="url(#dm-tb-g)" />
            <rect x="14" y="19" width="36" height="26" rx="5" fill="#fff" />
            <path
              d="M16 22.5 32 34l16-11.5"
              stroke="#1677ff"
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>DaMail Desktop</span>
        </span>

        {surface === 'shell' && serverLabel && (
          <button
            type="button"
            className="win-node-pill"
            title={
              serverOffline
                ? zh
                  ? `${serverLabel}（连接中断，点击管理服务器）`
                  : `${serverLabel} (Disconnected, click to manage)`
                : zh
                  ? `当前服务器：${serverLabel}（点击管理或切换）`
                  : `Active server: ${serverLabel} (click to manage or switch)`
            }
            onClick={onClickServerNode}
          >
            <span className={`win-node-dot${serverOffline ? ' offline' : ''}`} />
            <span className="win-node-pill-text">{serverLabel}</span>
          </button>
        )}
      </div>

      <div
        className="win-titlebar-drag"
        data-tauri-drag-region
        onDoubleClick={toggleMaximize}
      />

      {!isMac && (
        <div className="win-caption-controls" role="group" aria-label={zh ? '窗口控制' : 'Window controls'}>
          <button
            type="button"
            className="win-caption-btn win-caption-minimize"
            aria-label={zh ? '最小化' : 'Minimize'}
            title={zh ? '最小化' : 'Minimize'}
            onClick={() => void desktopApi.windowMinimize()}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M0 5.5H10" stroke="currentColor" strokeWidth="1" shapeRendering="crispEdges" />
            </svg>
          </button>

          <button
            type="button"
            className="win-caption-btn win-caption-maximize"
            aria-label={
              winState.maximized ? (zh ? '向下还原' : 'Restore Down') : zh ? '最大化' : 'Maximize'
            }
            title={
              winState.maximized ? (zh ? '向下还原' : 'Restore Down') : zh ? '最大化' : 'Maximize'
            }
            onClick={toggleMaximize}
          >
            {winState.maximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="0.5" y="2.5" width="7" height="7" rx="1.25" stroke="currentColor" strokeWidth="1" />
                <path
                  d="M2.5 2.5V1.75C2.5 1.06 3.06 0.5 3.75 0.5H8.25C8.94 0.5 9.5 1.06 9.5 1.75V6.25C9.5 6.94 8.94 7.5 8.25 7.5H7.5"
                  stroke="currentColor"
                  strokeWidth="1"
                />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="0.5" y="0.5" width="9" height="9" rx="1.25" stroke="currentColor" strokeWidth="1" />
              </svg>
            )}
          </button>

          <button
            type="button"
            className="win-caption-btn win-caption-close"
            aria-label={zh ? '关闭' : 'Close'}
            title={zh ? '关闭' : 'Close'}
            onClick={() => void desktopApi.windowClose()}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
        </div>
      )}
    </header>
  );
}
