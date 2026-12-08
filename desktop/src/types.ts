export type ConnectionMode = 'remote' | 'standalone';
export type CloseBehavior = 'minimizeToTray' | 'exit';

export interface ServerProfile {
  id: string;
  name: string;
  url: string;
  note: string;
  lastConnectedAt: string | null;
  lastStatus: string | null;
}

export interface NotificationSettings {
  enabled: boolean;
  doNotDisturb: boolean;
  newMail: boolean;
  pendingApproval: boolean;
  otpAlert: boolean;
  autoCopyOtp: boolean;
}

export interface ShortcutSettings {
  enabled: boolean;
  toggleWindow: string;
}

export interface StandaloneReservation {
  port: number;
  dataDir: string | null;
}

export interface DesktopConfig {
  schemaVersion: number;
  mode: ConnectionMode;
  profiles: ServerProfile[];
  activeProfileId: string | null;
  closeBehavior: CloseBehavior;
  autostart: boolean;
  startMinimized: boolean;
  notifications: NotificationSettings;
  shortcuts: ShortcutSettings;
  standalone: StandaloneReservation;
}

export interface ConnectionDiagnostic {
  profileId: string | null;
  profileName: string | null;
  url: string;
  message: string;
}

export interface RecentOtpEntry {
  code: string;
  messageId: number;
  threadId: string;
  from: string;
  subject: string;
  receivedAtMs: number;
}

export interface LauncherState {
  config: DesktopConfig;
  view: 'servers' | 'settings' | 'about' | string;
  desktopVersion: string;
  desktopRepo: string;
  desktopIssuesUrl: string;
  desktopReleasesUrl: string;
  upstreamRepoUrl: string;
  shortcutError: string | null;
  diagnostic: ConnectionDiagnostic | null;
  recentCodes: RecentOtpEntry[];
  unreadTotal: number;
  pendingApprovalTotal: number;
  autostartActual: boolean;
}

export interface ServerProbeResult {
  ok: boolean;
  normalizedUrl: string;
  isDamail: boolean;
  latencyMs: number;
  needsSetup: boolean | null;
  loggedIn: boolean;
  username: string | null;
  httpStatus: number | null;
  error: string | null;
}

export interface DesktopUpdateInfo {
  currentVersion: string;
  repo: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string | null;
  releaseNotes: string | null;
  error: string | null;
}

export interface MailtoPayload {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
}

export type PendingBridgeAction =
  | { type: 'compose' }
  | { type: 'mailto'; payload: MailtoPayload }
  | { type: 'openPendingApprovals' }
  | { type: 'openThread'; threadId: string }
  | { type: 'openUnread' }
  | { type: 'checkNow' };

export interface MailNotificationItem {
  messageId: number;
  threadId: string;
  from: string;
  subject: string;
  snippet: string;
  category: string | null;
  risk: 'suspicious' | 'dangerous' | null;
  aiCodes: string[];
}

export interface PendingDraftItem {
  id: number;
  subject: string;
  toSummary: string;
  source: string;
  note: string | null;
}

export interface MailSnapshot {
  serverKey: string;
  unreadTotal: number;
  pendingApprovalTotal: number;
  unreadItems: MailNotificationItem[];
  pendingDrafts: PendingDraftItem[];
}

export interface BridgeStatus {
  desktopVersion: string;
  profileId: string | null;
  profileName: string | null;
  serverUrl: string | null;
  notifications: NotificationSettings;
  recentCodes: RecentOtpEntry[];
}
