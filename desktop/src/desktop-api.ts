import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  CloseBehavior,
  DesktopConfig,
  DesktopState,
  DesktopUpdateInfo,
  MailSnapshot,
  NotificationSettings,
  PendingDesktopAction,
  RecentNotificationEntry,
  RecentOtpEntry,
  ServerProbeResult,
  ShortcutSettings,
  StandaloneInfo,
  StandaloneStatus,
  WindowStatePayload,
} from './types';

export function hasTauri(): boolean {
  return typeof window !== 'undefined' && isTauri();
}

export async function invokeDesktop<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (!hasTauri()) {
    throw new Error('Desktop runtime IPC unavailable');
  }
  return invoke<T>(cmd, args);
}

export function listenDesktop<T = unknown>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  if (!hasTauri()) return Promise.resolve(() => {});
  return listen<T>(event, (ev) => handler(ev.payload));
}

export const desktopApi = {
  getState: () => invokeDesktop<DesktopState>('get_desktop_state'),
  probeServer: (url: string, profileId?: string | null) =>
    invokeDesktop<ServerProbeResult>('probe_server', { url, profileId: profileId ?? null }),
  saveProfile: (input: { id?: string | null; name: string; url: string; note?: string }) =>
    invokeDesktop<DesktopConfig>('save_profile', {
      input: { id: input.id ?? null, name: input.name, url: input.url, note: input.note ?? '' },
    }),
  deleteProfile: (id: string) => invokeDesktop<DesktopConfig>('delete_profile', { id }),
  activateServer: (input: {
    profileId?: string | null;
    name?: string | null;
    url: string;
    note?: string;
    clearSession?: boolean;
    stopStandalone?: boolean;
  }) =>
    invokeDesktop<ServerProbeResult>('activate_server', {
      input: {
        profileId: input.profileId ?? null,
        name: input.name ?? null,
        url: input.url,
        note: input.note ?? '',
        clearSession: Boolean(input.clearSession),
        stopStandalone: input.stopStandalone ?? true,
      },
    }),
  disconnectServer: (clearSession = false) =>
    invokeDesktop<DesktopConfig>('disconnect_server', { clearSession }),
  clearActiveSession: () => invokeDesktop<void>('clear_active_session'),
  updateSettings: (patch: {
    closeBehavior?: CloseBehavior;
    startMinimized?: boolean;
    notifications?: NotificationSettings;
    shortcuts?: ShortcutSettings;
    locale?: string;
  }) => invokeDesktop<DesktopConfig>('update_desktop_settings', { patch }),
  setAutostart: (enabled: boolean) => invokeDesktop<boolean>('set_autostart_enabled', { enabled }),
  registerShortcut: (enabled: boolean, shortcut: string) =>
    invokeDesktop<ShortcutSettings>('register_global_shortcut', { enabled, shortcut }),
  checkUpdates: () => invokeDesktop<DesktopUpdateInfo>('check_desktop_updates'),
  openExternalUrl: (url: string) => invokeDesktop<void>('open_external_url', { url }),
  copyText: (text: string, autoClearSecs?: number) =>
    invokeDesktop<void>('copy_text', { text, autoClearSecs: autoClearSecs ?? null }),
  dismissConfigRecoveryNotice: () => invokeDesktop<void>('dismiss_config_recovery_notice'),
  syncMailSnapshot: (snapshot: MailSnapshot) =>
    invokeDesktop<RecentOtpEntry[]>('sync_mail_snapshot', { snapshot }),
  sendTestNotification: (kind: 'verification' | 'newMail', locale?: string) =>
    invokeDesktop<RecentNotificationEntry>('send_test_notification', {
      kind,
      locale: locale ?? null,
    }),
  consumePendingAction: () => invokeDesktop<PendingDesktopAction | null>('consume_pending_action'),
  windowMinimize: () => invokeDesktop<void>('window_minimize'),
  windowToggleMaximize: () => invokeDesktop<boolean>('window_toggle_maximize'),
  windowClose: () => invokeDesktop<void>('window_close'),
  windowState: () => invokeDesktop<WindowStatePayload>('window_state'),
  standaloneGetInfo: () => invokeDesktop<StandaloneInfo>('standalone_get_info'),
  standaloneGetLogs: () => invokeDesktop<string[]>('standalone_get_logs'),
  standaloneStart: (port?: number | null) =>
    invokeDesktop<StandaloneStatus>('standalone_start', { port: port ?? null }),
  standaloneStop: () => invokeDesktop<StandaloneStatus>('standalone_stop'),
  standaloneRestart: (port?: number | null) =>
    invokeDesktop<StandaloneStatus>('standalone_restart', { port: port ?? null }),
  activateStandalone: (input?: { port?: number | null; clearSession?: boolean }) =>
    invokeDesktop<ServerProbeResult>('activate_standalone', {
      port: input?.port ?? null,
      clearSession: Boolean(input?.clearSession),
    }),
  probeStandalone: () => invokeDesktop<ServerProbeResult>('probe_standalone'),
  standaloneUpdatePort: (port: number) =>
    invokeDesktop<DesktopConfig>('standalone_update_port', { port }),
  standaloneExportMasterKey: () => invokeDesktop<string>('standalone_export_master_key'),
  standaloneImportMasterKey: (key: string) =>
    invokeDesktop<void>('standalone_import_master_key', { key }),
  standaloneOpenDataDir: () => invokeDesktop<void>('standalone_open_data_dir'),
};
