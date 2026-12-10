/// <reference types="vite/client" />

declare global {
  const __APP_RELEASE__: import('@web/lib/release').ReleaseInfo;
}

export {};
