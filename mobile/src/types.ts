export interface ServerProfile {
  id: string;
  name: string;
  url: string;
  note: string;
  lastConnectedAt?: string | null;
  lastStatus?: string | null;
}

export type MailFilterMode = 'all' | 'importantOnly' | 'off';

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

export interface MobileConfig {
  schemaVersion: number;
  profiles: ServerProfile[];
  activeProfileId?: string | null;
  notifications: NotificationSettings;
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

export interface RecentNotificationEntry {
  id: string;
  kind:
    | 'newMail'
    | 'verificationCode'
    | 'pendingApproval'
    | 'draftFailed'
    | 'followupDue'
    | 'accountError'
    | 'summary';
  title: string;
  body: string;
  attribution?: string | null;
  otpCode?: string | null;
  threadId?: string | null;
  route?: string | null;
  receivedAtMs: number;
  silenced: boolean;
}

export interface MobileState {
  config: MobileConfig;
  appVersion: string;
  repo: string;
  issuesUrl: string;
  releasesUrl: string;
  platform: 'android' | 'ios' | 'macos' | 'mobile' | string;
  activeServerUrl?: string | null;
  activeProfileName?: string | null;
  unreadTotal: number;
  pendingApprovalTotal: number;
  recentCodes: RecentOtpEntry[];
  recentNotifications: RecentNotificationEntry[];
  configRecoveryNotice?: string | null;
}

export interface ServerProbeResult {
  ok: boolean;
  normalizedUrl: string;
  redirectedUrl?: string | null;
  isDamail: boolean;
  latencyMs: number;
  needsSetup?: boolean | null;
  loggedIn: boolean;
  username?: string | null;
  httpStatus?: number | null;
  error?: string | null;
}

export interface MobileUpdateInfo {
  currentVersion: string;
  repo: string;
  latestVersion?: string | null;
  hasUpdate: boolean;
  releaseUrl?: string | null;
  releaseNotes?: string | null;
  publishedAt?: string | null;
  error?: string | null;
}

export interface GatewayAliveInfo {
  url: string;
  port: number;
  restarted: boolean;
  bootstrapUrl?: string | null;
}

export interface MailNotificationItem {
  messageId: number;
  threadId: string;
  copyThreadIds?: string[];
  accountIds?: number[];
  accountName?: string | null;
  accountEmail?: string | null;
  from: string;
  subject: string;
  snippet: string;
  category?: string | null;
  priority?: string | null;
  needsReply?: boolean;
  risk?: string | null;
  aiCodes: string[];
  receivedAtMs?: number | null;
}

export interface PendingDraftItem {
  id: number;
  accountId?: number | null;
  accountEmail?: string | null;
  subject: string;
  toSummary: string;
  source: string;
  note?: string | null;
}

export interface FailedDraftItem {
  id: number;
  accountId?: number | null;
  accountEmail?: string | null;
  subject: string;
  toSummary: string;
  error?: string | null;
  updatedAt?: string | null;
}

export interface FollowupDueItem {
  followupId: number;
  threadId: string;
  accountIds?: number[];
  accountName?: string | null;
  accountEmail?: string | null;
  subject: string;
  toSummary: string;
  dueAt?: string | null;
}

export interface AccountStatusItem {
  id: number;
  name: string;
  email: string;
  status: string;
  lastError?: string | null;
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

export interface MailtoPayload {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
}

export type PendingMobileAction =
  | { type: 'compose' }
  | { type: 'mailto'; payload: MailtoPayload }
  | { type: 'openPendingApprovals' }
  | { type: 'openThread'; threadId: string }
  | { type: 'openUnread' }
  | { type: 'openPath'; path: string }
  | { type: 'switchServer' }
  | { type: 'checkNow' };
