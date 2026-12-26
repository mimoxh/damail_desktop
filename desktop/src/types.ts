export type ConnectionMode = 'remote' | 'standalone';
export type CloseBehavior = 'minimizeToTray' | 'exit';
export type MailFilterMode = 'all' | 'importantOnly' | 'off';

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
  mailFilterMode: MailFilterMode;
  soundEnabled: boolean;
  taskbarBadge: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  mutedAccountIds: number[];
  pendingApproval: boolean;
  otpAlert: boolean;
  autoCopyOtp: boolean;
  draftFailed: boolean;
  followupDue: boolean;
  accountError: boolean;
}

export interface ShortcutSettings {
  enabled: boolean;
  toggleWindow: string;
}

export interface StandaloneReservation {
  port: number;
  dataDir: string | null;
}

export type StandaloneStatus =
  | { state: 'stopped' }
  | { state: 'initializingDb' }
  | { state: 'startingPostgres' }
  | { state: 'startingServer' }
  | { state: 'upgradingData' }
  | {
      state: 'running';
      port: number;
      pgPort: number;
      pid: number;
      mcpUrl: string;
      startedAt: number;
    }
  | { state: 'stopping' }
  | { state: 'error'; stage: string; message: string };

export interface StandaloneInfo {
  status: StandaloneStatus;
  runtimeAvailable: boolean;
  runtimeError: string | null;
  configuredPort: number;
  dataDir: string;
  dataSizeBytes: number;
  mcpUrl: string;
  hasMasterKey: boolean;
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
  gatewayPort?: number | null;
  locale?: string | null;
}

export interface RecentOtpEntry {
  code: string;
  messageId: number;
  threadId: string;
  from: string;
  subject: string;
  receivedAtMs: number;
}

export type NotificationKind =
  | 'newMail'
  | 'verificationCode'
  | 'pendingApproval'
  | 'draftFailed'
  | 'followupDue'
  | 'accountError'
  | 'summary';

export interface RecentNotificationEntry {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  attribution: string | null;
  otpCode: string | null;
  threadId: string | null;
  route: string | null;
  receivedAtMs: number;
  silenced: boolean;
}

export interface DesktopState {
  config: DesktopConfig;
  desktopVersion: string;
  desktopRepo: string;
  desktopIssuesUrl: string;
  desktopReleasesUrl: string;
  upstreamRepoUrl: string;
  platform: 'windows' | 'macos' | string;
  standaloneSupported: boolean;
  shortcutError: string | null;
  recentCodes: RecentOtpEntry[];
  recentNotifications: RecentNotificationEntry[];
  unreadTotal: number;
  pendingApprovalTotal: number;
  autostartActual: boolean;
  activeServerUrl: string | null;
  activeProfileName: string | null;
  standalone: StandaloneInfo;
  configRecoveryNotice: string | null;
}

export interface WindowStatePayload {
  maximized: boolean;
  focused: boolean;
  fullscreen: boolean;
}

export interface ServerProbeResult {
  ok: boolean;
  normalizedUrl: string;
  redirectedUrl?: string | null;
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
  publishedAt?: string | null;
  error: string | null;
}

export interface MailtoPayload {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
}

export type PendingDesktopAction =
  | { type: 'compose' }
  | { type: 'mailto'; payload: MailtoPayload }
  | { type: 'openPendingApprovals' }
  | { type: 'openThread'; threadId: string }
  | { type: 'openUnread' }
  | { type: 'openDesktopSettings'; tab?: string | null }
  | { type: 'openPath'; path: string }
  | { type: 'switchServer' }
  | { type: 'checkNow' };

export interface MailNotificationItem {
  messageId: number;
  threadId: string;
  copyThreadIds: string[];
  accountIds: number[];
  accountName: string | null;
  accountEmail: string | null;
  from: string;
  subject: string;
  snippet: string;
  category: string | null;
  priority: string | null;
  needsReply: boolean;
  risk: 'suspicious' | 'dangerous' | null;
  aiCodes: string[];
  receivedAtMs?: number | null;
}

export interface PendingDraftItem {
  id: number;
  accountId: number | null;
  accountEmail: string | null;
  subject: string;
  toSummary: string;
  source: string;
  note: string | null;
}

export interface FailedDraftItem {
  id: number;
  accountId: number | null;
  accountEmail: string | null;
  subject: string;
  toSummary: string;
  error: string | null;
  updatedAt: string | null;
}

export interface FollowupDueItem {
  followupId: number;
  threadId: string;
  accountIds: number[];
  accountName: string | null;
  accountEmail: string | null;
  subject: string;
  toSummary: string;
  dueAt: string | null;
}

export interface AccountStatusItem {
  id: number;
  name: string;
  email: string;
  status: string;
  lastError: string | null;
}

export interface MailSnapshot {
  serverKey: string;
  locale?: string | null;
  unreadTotal: number;
  pendingApprovalTotal: number;
  unreadItems: MailNotificationItem[];
  pendingDrafts: PendingDraftItem[];
  failedDrafts: FailedDraftItem[];
  dueFollowups: FollowupDueItem[];
  accountStatuses: AccountStatusItem[];
}
