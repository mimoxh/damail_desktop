import type { ConnectionMode, StandaloneStatus } from './types';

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
      return zh ? '本机服务未启动' : 'Local engine stopped';
    case 'initializingDb':
      return zh ? '正在初始化本地数据库...' : 'Initializing local PostgreSQL 17 database...';
    case 'startingPostgres':
      return zh ? '正在启动本地 PostgreSQL 17...' : 'Starting local PostgreSQL 17...';
    case 'startingServer':
      return zh ? '正在启动本机邮件与 AI 引擎...' : 'Starting local DaMail & AI engine...';
    case 'running':
      return zh
        ? `本机服务已就绪 · 127.0.0.1:${status.port}`
        : `Local engine ready · 127.0.0.1:${status.port}`;
    case 'stopping':
      return zh ? '正在优雅停止本机服务...' : 'Stopping local engine...';
    case 'error':
      return status.message || (zh ? '本机引擎启动异常' : 'Local engine error');
  }
}

export function isStandaloneBusy(status: StandaloneStatus): boolean {
  return (
    status.state === 'initializingDb' ||
    status.state === 'startingPostgres' ||
    status.state === 'startingServer' ||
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
      : `Local Engine · 127.0.0.1:${opts.standalonePort}`;
  }
  return opts.activeProfileName || opts.activeServerUrl || null;
}
