/// <reference types="vite/client" />

export interface TauriGlobal {
  core?: {
    invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
  event?: {
    listen: <T = unknown>(event: string, cb: (ev: { payload: T }) => void) => Promise<() => void>;
  };
}

declare global {
  const __APP_RELEASE__: import('@web/lib/release').ReleaseInfo;
  interface Window {
    __TAURI__?: TauriGlobal;
  }
}
