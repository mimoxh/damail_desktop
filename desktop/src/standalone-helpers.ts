import type { ConnectionMode, StandaloneStatus } from './types.ts';
import { localizeDesktopError } from './lib/desktop-errors.ts';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(val)} B` : `${val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function validateStandalonePortInput(
  raw: unknown,
  zh = true,
): { ok: true; port: number } | { ok: false; error: string } {
  const num = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    return {
      ok: false,
      error: zh
        ? '端口必须为 1024 到 65535 之间的整数'
        : 'Port must be an integer between 1024 and 65535',
    };
  }
  return { ok: true, port: num };
}

export function validateMasterKeyInput(
  raw: string,
  zh = true,
): { ok: true; key: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return {
      ok: false,
      error: zh
        ? '请输入 64 位十六进制主密钥'
        : 'Please enter a 64-character hexadecimal master key',
    };
  }
  return { ok: true, key: trimmed.toLowerCase() };
}

export function shouldAutoStartStandalone(opts: {
  connMode: ConnectionMode;
  statusState: StandaloneStatus['state'];
  runtimeAvailable: boolean;
  starting: boolean;
  attempted: boolean;
  skipAutoStart: boolean;
}): boolean {
  return (
    opts.connMode === 'standalone' &&
    opts.statusState === 'stopped' &&
    opts.runtimeAvailable &&
    !opts.starting &&
    !opts.attempted &&
    !opts.skipAutoStart
  );
}

export function formatStandaloneStatusLabel(status: StandaloneStatus, zh: boolean): string {
  switch (status.state) {
    case 'stopped':
      return zh ? '未启动' : 'Stopped';
    case 'initializingDb':
      return zh ? '正在初始化本地数据...' : 'Initializing local data...';
    case 'startingPostgres':
      return zh ? '正在启动本地数据库...' : 'Starting local database...';
    case 'startingServer':
      return zh ? '正在启动本机服务...' : 'Starting local service...';
    case 'upgradingData':
      return zh
        ? '正在升级本地数据，邮件较多时需要几分钟，请不要退出...'
        : 'Upgrading local data. This can take several minutes for large mailboxes. Please keep the app open...';
    case 'running':
      return zh
        ? `运行中 · 127.0.0.1:${status.port}`
        : `Running · 127.0.0.1:${status.port}`;
    case 'stopping':
      return zh ? '正在停止本机服务...' : 'Stopping local service...';
    case 'error':
      return status.message
        ? localizeDesktopError(status.message, zh)
        : zh
          ? '本机服务启动失败'
          : 'Local service error';
  }
}

export function isStandaloneBusy(status: StandaloneStatus): boolean {
  return (
    status.state === 'initializingDb' ||
    status.state === 'startingPostgres' ||
    status.state === 'startingServer' ||
    status.state === 'upgradingData' ||
    status.state === 'stopping'
  );
}

export function formatTitleBarServerLabel(opts: {
  mode: ConnectionMode;
  standalonePort: number;
  activeProfileName: string | null;
  activeServerUrl: string | null;
  zh: boolean;
}): string | null {
  if (opts.mode === 'standalone') {
    return opts.zh
      ? `本机服务 · 127.0.0.1:${opts.standalonePort}`
      : `Local Service · 127.0.0.1:${opts.standalonePort}`;
  }
  return opts.activeProfileName || opts.activeServerUrl || null;
}
