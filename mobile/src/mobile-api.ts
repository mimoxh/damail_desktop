import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ISSUES_URL, MOBILE_REPO, RELEASES_URL } from './lib/about-mobile';
import type {
  GatewayAliveInfo,
  MailSnapshot,
  MobileState,
  MobileUpdateInfo,
  NotificationSettings,
  PendingMobileAction,
  ServerProbeResult,
  ServerProfile,
} from './types';

export function hasNativeRuntime(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

export async function listenMobile<T = unknown>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  if (!hasNativeRuntime()) return () => {};
  return listen<T>(event, (ev) => handler(ev.payload));
}

const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  enabled: true,
  doNotDisturb: false,
  newMail: true,
  mailFilterMode: 'all',
  soundEnabled: true,
  taskbarBadge: true,
  quietHoursEnabled: false,
  quietHoursStart: '23:00',
  quietHoursEnd: '08:00',
  mutedAccountIds: [],
  pendingApproval: true,
  otpAlert: true,
  autoCopyOtp: false,
  draftFailed: true,
  followupDue: true,
  accountError: true,
};

/** Browser-preview fallback state when running inside local gateway / browser verification without native host. */
function buildBrowserPreviewState(): MobileState {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return {
    config: {
      schemaVersion: 1,
      profiles: origin
        ? [
            {
              id: 'preview-local',
              name: typeof window !== 'undefined' ? window.location.host : 'DaMail',
              url: origin,
              note: '',
            },
          ]
        : [],
      activeProfileId: origin ? 'preview-local' : null,
      notifications: { ...DEFAULT_NOTIFICATIONS },
      gatewayPort: null,
      locale: null,
    },
    appVersion: typeof __APP_RELEASE__ !== 'undefined' ? __APP_RELEASE__.version.replace(/^v/, '') : '0.6.0',
    repo: MOBILE_REPO,
    issuesUrl: ISSUES_URL,
    releasesUrl: RELEASES_URL,
    platform: 'mobile',
    activeServerUrl: origin || null,
    activeProfileName: typeof window !== 'undefined' ? window.location.host : null,
    unreadTotal: 0,
    pendingApprovalTotal: 0,
    recentCodes: [],
    recentNotifications: [],
    configRecoveryNotice: null,
  };
}

let browserFallbackState: MobileState | null = null;

function getBrowserFallbackState(): MobileState {
  if (!browserFallbackState) {
    browserFallbackState = buildBrowserPreviewState();
  }
  return browserFallbackState;
}

export const mobileApi = {
  getState: async (): Promise<MobileState> => {
    if (!hasNativeRuntime()) return { ...getBrowserFallbackState() };
    return invoke<MobileState>('get_mobile_state');
  },

  probeServer: async (url: string, profileId?: string | null): Promise<ServerProbeResult> => {
    if (!hasNativeRuntime()) {
      const normalized = url.trim().replace(/\/+$/, '');
      try {
        const res = await fetch('/api/auth/status', {
          credentials: 'same-origin',
          headers: { 'x-damail': '1' },
        });
        if (res.ok) {
          const data = (await res.json()) as { needsSetup?: boolean; user?: { username?: string } | null };
          return {
            ok: true,
            normalizedUrl: normalized || window.location.origin,
            isDamail: true,
            latencyMs: 12,
            needsSetup: Boolean(data.needsSetup),
            loggedIn: Boolean(data.user),
            username: data.user?.username ?? null,
            httpStatus: res.status,
            error: null,
          };
        }
      } catch {
        // fall through
      }
      return {
        ok: false,
        normalizedUrl: normalized,
        isDamail: false,
        latencyMs: 0,
        loggedIn: false,
        httpStatus: null,
        error: '[dm:probe_unreachable] Unable to connect to server',
      };
    }
    return invoke<ServerProbeResult>('probe_server', {
      url,
      profileId: profileId ?? null,
    });
  },

  saveProfile: async (input: {
    id?: string;
    name: string;
    url: string;
    note?: string;
  }): Promise<ServerProfile> => {
    if (!hasNativeRuntime()) {
      const st = getBrowserFallbackState();
      const id = input.id || `srv-${Date.now().toString(16)}`;
      const profile: ServerProfile = {
        id,
        name: input.name.trim() || input.url.trim(),
        url: input.url.trim().replace(/\/+$/, ''),
        note: (input.note ?? '').trim(),
      };
      const idx = st.config.profiles.findIndex((p) => p.id === id);
      if (idx >= 0) st.config.profiles[idx] = profile;
      else st.config.profiles.push(profile);
      return profile;
    }
    return invoke<ServerProfile>('save_profile', { input });
  },

  deleteProfile: async (profileId: string): Promise<void> => {
    if (!hasNativeRuntime()) {
      const st = getBrowserFallbackState();
      st.config.profiles = st.config.profiles.filter((p) => p.id !== profileId);
      if (st.config.activeProfileId === profileId) {
        st.config.activeProfileId = null;
        st.activeServerUrl = null;
        st.activeProfileName = null;
      }
      return;
    }
    return invoke('delete_profile', { profileId });
  },

  activateServer: async (profileId: string): Promise<MobileState> => {
    if (!hasNativeRuntime()) {
      const st = getBrowserFallbackState();
      const target = st.config.profiles.find((p) => p.id === profileId);
      if (!target) throw new Error('[dm:profile_not_found] Server profile not found');
      st.config.activeProfileId = target.id;
      st.activeServerUrl = target.url;
      st.activeProfileName = target.name;
      return { ...st };
    }
    return invoke<MobileState>('activate_server', { profileId });
  },

  disconnectServer: async (): Promise<MobileState> => {
    if (!hasNativeRuntime()) {
      const st = getBrowserFallbackState();
      st.config.activeProfileId = null;
      st.activeServerUrl = null;
      st.activeProfileName = null;
      return { ...st };
    }
    return invoke<MobileState>('disconnect_server');
  },

  clearActiveSession: async (): Promise<void> => {
    if (!hasNativeRuntime()) return;
    return invoke('clear_active_session');
  },

  updateSettings: async (input: {
    notifications?: NotificationSettings;
    locale?: string;
  }): Promise<MobileState> => {
    if (!hasNativeRuntime()) {
      const st = getBrowserFallbackState();
      if (input.notifications) st.config.notifications = input.notifications;
      if (input.locale) st.config.locale = input.locale;
      return { ...st };
    }
    return invoke<MobileState>('update_mobile_settings', { input });
  },

  checkUpdates: async (): Promise<MobileUpdateInfo> => {
    if (!hasNativeRuntime()) {
      return {
        currentVersion: getBrowserFallbackState().appVersion,
        repo: MOBILE_REPO,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: RELEASES_URL,
        releaseNotes: null,
        publishedAt: null,
        error: null,
      };
    }
    return invoke<MobileUpdateInfo>('check_mobile_updates');
  },

  openExternalUrl: async (url: string): Promise<void> => {
    if (!hasNativeRuntime()) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    return invoke('open_external_url', { url });
  },

  copyText: async (text: string): Promise<void> => {
    if (!hasNativeRuntime()) {
      await navigator.clipboard?.writeText(text);
      return;
    }
    return invoke('copy_text', { text });
  },

  syncMailSnapshot: async (snapshot: MailSnapshot): Promise<void> => {
    if (!hasNativeRuntime()) return;
    return invoke('sync_mail_snapshot', { snapshot });
  },

  sendTestNotification: async (
    kind: 'verification' | 'newMail' | 'pendingApproval',
    locale?: string,
  ): Promise<void> => {
    if (!hasNativeRuntime()) return;
    return invoke('send_test_notification', { kind, locale: locale ?? null });
  },

  consumePendingAction: async (): Promise<PendingMobileAction | null> => {
    if (!hasNativeRuntime()) return null;
    return invoke<PendingMobileAction | null>('consume_pending_action');
  },

  ensureGatewayAlive: async (nextPath?: string): Promise<GatewayAliveInfo> => {
    if (!hasNativeRuntime()) {
      return {
        url: window.location.origin,
        port: Number(window.location.port) || 80,
        restarted: false,
        bootstrapUrl: null,
      };
    }
    return invoke<GatewayAliveInfo>('ensure_gateway_alive', {
      nextPath: nextPath ?? '/',
    });
  },

  downloadAttachment: async (url: string): Promise<string> => {
    if (!hasNativeRuntime()) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return url;
    }
    return invoke<string>('download_attachment', { url });
  },

  dispatchMailto: async (uri: string): Promise<void> => {
    if (!hasNativeRuntime()) return;
    return invoke('dispatch_mailto', { uri });
  },

  dismissConfigRecoveryNotice: async (): Promise<void> => {
    if (!hasNativeRuntime()) return;
    return invoke('dismiss_config_recovery_notice');
  },
};
