/** 构建时注入的版本号和更新日志（vite.config.ts，数据来自 web/scripts/release-info.mjs） */
declare const __APP_RELEASE__: import('./lib/release').ReleaseInfo;

interface Window {
  /** index.html 里提前发出的 /api/auth/status 请求 */
  __authStatus?: Promise<any>;
}
