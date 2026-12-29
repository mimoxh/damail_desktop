import { Want, WantAgent, wantAgent } from '@kit.AbilityKit';
import BuildProfile from 'BuildProfile';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { notificationManager } from '@kit.NotificationKit';
import { commonEventManager, pasteboard, BusinessError } from '@kit.BasicServicesKit';
import { harmonyInvokeAsync } from 'libdamail_bridge.so';
import { DOMAIN, TAG, HarmonyHost } from './HarmonyHost';

export interface NotificationButtonEffect {
  label: string;
  action: string;
  silent?: boolean;
}

export interface NotificationEffect {
  type: string;
  title?: string;
  body?: string;
  attribution?: string | null;
  sound?: boolean;
  kind?: string;
  profileId?: string | null;
  zh?: boolean;
  action?: string;
  buttons?: NotificationButtonEffect[];
}

export interface ActivationEffect {
  type: string;
  name?: string;
  payload?: Object;
  count?: number;
  text?: string;
  title?: string;
  body?: string;
  attribution?: string | null;
  sound?: boolean;
}

interface ActivationEnvelope {
  ok: boolean;
  error?: string;
  value?: Object;
  effects?: ActivationEffect[];
}

interface ActivationValue {
  type?: string;
  text?: string;
  nextPath?: string | null;
}

interface ActivationArgs {
  action: string;
  profileId?: string;
  cold?: boolean;
}

interface PendingActivation {
  action: string;
  profileId: string;
  cold: boolean;
  notificationId: number;
}

interface BuiltAgents {
  card: WantAgent | null;
  buttons: WantAgent[];
}

interface PublishedNotification {
  id: number;
  title: string;
  body: string;
  attribution: string;
  action: string;
  profileId: string;
  zh: boolean;
  kind: string;
  buttons: NotificationButtonEffect[];
  cardAgent: WantAgent | null;
  buttonAgents: WantAgent[];
}

/**
 * Silent notification buttons (Copy Code / Mark as Read) are delivered through a private common
 * event so they run in the background without bringing the ability to the foreground. Opening
 * buttons and the notification body use START_ABILITY, which wakes/focuses the main ability even
 * from a cold start. If the process was killed, SEND_COMMON_EVENT has no subscriber (HarmonyOS
 * NEXT has no background service for third-party apps here); the card/non-silent buttons still
 * work because START_ABILITY cold-starts the ability.
 */
const SILENT_EVENT_ACTION = 'com.damail.harmony.probe.EVENT_NOTIFICATION_ACTION';
const ABILITY_NAME = 'EntryAbility';
const PASTEBOARD_BUSY_CODE = 27787277;

const published = new Map<number, PublishedNotification>();
let nextNotificationId: number = 1000;
let nextRequestCode: number = 100000 + (Date.now() % 200000) * 1000;
let actionSubscriber: commonEventManager.CommonEventSubscriber | null = null;
let subscriberStarting: boolean = false;
let pendingActivation: PendingActivation | null = null;

function safeJson(value: Object): string {
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

function logError(context: string, err: Object): void {
  const e = err as BusinessError;
  if (e && typeof e.message === 'string' && e.message.length > 0) {
    const code: number = typeof e.code === 'number' ? e.code : 0;
    hilog.error(DOMAIN, TAG, '%{public}s code=%{public}d message=%{public}s', context, code, e.message);
  } else {
    hilog.error(DOMAIN, TAG, '%{public}s err=%{public}s', context, safeJson(err));
  }
}

/** Safe action label for logs — NEVER contains OTP digits or thread ids. */
export function actionKindOf(action: string): string {
  if (action.startsWith('copy-otp:')) {
    return 'copyOtp';
  }
  if (action.startsWith('mark-read:')) {
    return 'markRead';
  }
  if (action === 'test-mark-read') {
    return 'testMarkRead';
  }
  if (action.startsWith('open-thread:')) {
    return 'openThread';
  }
  if (action === 'open-pending') {
    return 'openPending';
  }
  if (action === 'open-unread') {
    return 'openUnread';
  }
  if (action.startsWith('open-path:')) {
    return 'openPath';
  }
  return 'unknown';
}

function readString(params: Record<string, Object>, key: string): string {
  const value = params[key];
  if (typeof value === 'string') {
    return value as string;
  }
  return '';
}

function readNumber(params: Record<string, Object>, key: string): number {
  const value = params[key];
  if (typeof value === 'number') {
    return value as number;
  }
  if (typeof value === 'string') {
    const parsed: number = parseInt(value as string, 10);
    return isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function basicContent(title: string, text: string, attribution?: string): notificationManager.NotificationContent {
  const normal: notificationManager.NotificationBasicContent = {
    title: title,
    text: text,
    additionalText: attribution !== undefined && attribution.length > 0 ? attribution : undefined
  };
  return {
    notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
    normal: normal
  };
}

export function ensureActionSubscriber(): void {
  if (actionSubscriber !== null || subscriberStarting) {
    return;
  }
  subscriberStarting = true;
  try {
    const info: commonEventManager.CommonEventSubscribeInfo = {
      events: [SILENT_EVENT_ACTION],
      publisherBundleName: BuildProfile.BUNDLE_NAME
    };
    commonEventManager.createSubscriber(info, (err: BusinessError, sub: commonEventManager.CommonEventSubscriber) => {
      subscriberStarting = false;
      if (err) {
        logError('NOTIFICATION_SUBSCRIBE_CREATE_FAILED', err);
        return;
      }
      actionSubscriber = sub;
      try {
        commonEventManager.subscribe(sub, (subErr: BusinessError, data: commonEventManager.CommonEventData) => {
          if (subErr) {
            logError('NOTIFICATION_SUBSCRIBE_FAILED', subErr);
            return;
          }
          try {
            const params: Record<string, Object> | undefined =
              data.parameters as Record<string, Object> | undefined;
            handleSilentEvent(params);
          } catch (handlerErr) {
            logError('NOTIFICATION_SILENT_HANDLER_THREW', handlerErr);
          }
        });
        hilog.info(DOMAIN, TAG, 'NOTIFICATION_SUBSCRIBER_READY');
      } catch (subscribeErr) {
        logError('NOTIFICATION_SUBSCRIBE_THREW', subscribeErr);
      }
    });
  } catch (err) {
    subscriberStarting = false;
    logError('NOTIFICATION_SUBSCRIBE_CREATE_THREW', err);
  }
}

export function dispose(): void {
  pendingActivation = null;
  published.clear();
  if (actionSubscriber !== null) {
    const sub = actionSubscriber;
    actionSubscriber = null;
    try {
      commonEventManager.unsubscribe(sub, (err: BusinessError) => {
        if (err) {
          logError('NOTIFICATION_UNSUBSCRIBE_FAILED', err);
        }
      });
    } catch (err) {
      logError('NOTIFICATION_UNSUBSCRIBE_THREW', err);
    }
  }
  HarmonyHost.setWebEventSink(null);
}

function nextCode(): number {
  nextRequestCode += 1;
  return nextRequestCode;
}

function buildStartAbilityAgent(action: string, profileId: string, notificationId: number): Promise<WantAgent> {
  const want: Want = {
    bundleName: BuildProfile.BUNDLE_NAME,
    abilityName: ABILITY_NAME,
    parameters: {
      dmAction: action,
      dmProfileId: profileId,
      dmNotificationId: notificationId
    }
  };
  const info: wantAgent.WantAgentInfo = {
    wants: [want],
    actionType: wantAgent.OperationType.START_ABILITY,
    requestCode: nextCode(),
    wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
  };
  return wantAgent.getWantAgent(info);
}

function buildSilentAgent(action: string, profileId: string, notificationId: number): Promise<WantAgent> {
  const want: Want = {
    action: SILENT_EVENT_ACTION,
    parameters: {
      dmAction: action,
      dmProfileId: profileId,
      dmNotificationId: notificationId
    }
  };
  const info: wantAgent.WantAgentInfo = {
    wants: [want],
    actionType: wantAgent.OperationType.SEND_COMMON_EVENT,
    requestCode: nextCode(),
    wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
  };
  return wantAgent.getWantAgent(info);
}

async function buildAgents(
  action: string,
  profileId: string,
  notificationId: number,
  buttons: NotificationButtonEffect[]
): Promise<BuiltAgents> {
  let card: WantAgent | null = null;
  if (action.length > 0) {
    card = await buildStartAbilityAgent(action, profileId, notificationId);
  }
  const buttonAgents: WantAgent[] = [];
  for (let i = 0; i < buttons.length; i++) {
    const button = buttons[i];
    if (button.silent === true) {
      buttonAgents.push(await buildSilentAgent(button.action, profileId, notificationId));
    } else {
      buttonAgents.push(await buildStartAbilityAgent(button.action, profileId, notificationId));
    }
  }
  return { card: card, buttons: buttonAgents };
}

export function requestNotificationEnabled(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      notificationManager.isNotificationEnabled().then((enabled: boolean) => {
        if (enabled) {
          resolve(true);
          return;
        }
        const ctx = HarmonyHost.context;
        if (!ctx) {
          resolve(false);
          return;
        }
        notificationManager.requestEnableNotification(ctx).then(() => {
          hilog.info(DOMAIN, TAG, 'requestEnableNotification granted');
          resolve(true);
        }).catch((err: BusinessError) => {
          logError('requestEnableNotification failed', err);
          resolve(false);
        });
      }).catch((err: BusinessError) => {
        logError('isNotificationEnabled failed', err);
        resolve(false);
      });
    } catch (err) {
      logError('notification permission threw', err);
      resolve(false);
    }
  });
}

export function setBadge(count: number): void {
  try {
    notificationManager.setBadgeNumber(count).then(() => {
      hilog.info(DOMAIN, TAG, 'BADGE_SET count=%{public}d', count);
    }).catch((err: BusinessError) => {
      logError('setBadgeNumber failed', err);
    });
  } catch (err) {
    logError('setBadgeNumber threw', err);
  }
}

function buildPublishRequest(
  record: PublishedNotification,
  body: string,
  includeButtons: boolean,
  alertOnce: boolean
): notificationManager.NotificationRequest {
  const request: notificationManager.NotificationRequest = {
    id: record.id,
    content: basicContent(record.title, body, record.attribution),
    // Keep the card in place when an action button is tapped (HarmonyOS treats tapDismissed=true
    // as dismissing on action taps too, which would erase the copy feedback / mark-read state).
    // Card taps cancel the notification explicitly once the open activation is handled.
    tapDismissed: false,
    notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION
  };
  if (alertOnce) {
    request.isAlertOnce = true;
  }
  if (record.cardAgent !== null) {
    request.wantAgent = record.cardAgent;
  }
  if (includeButtons && record.buttons.length > 0) {
    const actionButtons: notificationManager.NotificationActionButton[] = [];
    for (let i = 0; i < record.buttons.length && i < record.buttonAgents.length; i++) {
      actionButtons.push({
        title: record.buttons[i].label,
        wantAgent: record.buttonAgents[i]
      });
    }
    if (actionButtons.length > 0) {
      request.actionButtons = actionButtons;
    }
  }
  return request;
}

/** Publish a notification produced by a Rust `notification` effect (with card/button WantAgents). */
export function publishFromEffect(effect: NotificationEffect): void {
  const title: string = effect.title ?? 'DaMail';
  const body: string = effect.body ?? '';
  const attribution: string = effect.attribution ?? '';
  const action: string = effect.action ?? '';
  const profileId: string = effect.profileId ?? '';
  const buttons: NotificationButtonEffect[] = effect.buttons ?? [];
  const kind: string = effect.kind ?? 'unknown';
  const zh: boolean = effect.zh !== false;
  const id: number = nextNotificationId;
  nextNotificationId += 1;
  requestNotificationEnabled().then((enabled: boolean) => {
    if (!enabled) {
      hilog.warn(DOMAIN, TAG, 'NOTIFICATION_SKIPPED permission disabled id=%{public}d', id);
      return;
    }
    buildAgents(action, profileId, id, buttons).then(async (agents: BuiltAgents): Promise<void> => {
      const record: PublishedNotification = {
        id: id,
        title: title,
        body: body,
        attribution: attribution,
        action: action,
        profileId: profileId,
        zh: zh,
        kind: kind,
        buttons: buttons,
        cardAgent: agents.card,
        buttonAgents: agents.buttons
      };
      try {
        await notificationManager.publish(buildPublishRequest(record, body, buttons.length > 0, false));
        published.set(id, record);
        // Privacy: never log title/body/OTP — verification notification titles contain the code.
        hilog.info(DOMAIN, TAG,
          'NOTIFICATION_PUBLISHED id=%{public}d kind=%{public}s buttons=%{public}d profile=%{public}s',
          id, kind, buttons.length, profileId);
      } catch (publishErr) {
        logError('NOTIFICATION_PUBLISH_FAILED id=' + id, publishErr);
      }
    }).catch((err: Object) => {
      logError('NOTIFICATION_WANTAGENT_FAILED id=' + id, err);
    });
  });
}

function handleSilentEvent(params: Record<string, Object> | undefined): void {
  if (!params) {
    return;
  }
  const action: string = readString(params, 'dmAction');
  if (action.length === 0) {
    return;
  }
  const profileId: string = readString(params, 'dmProfileId');
  const notificationId: number = readNumber(params, 'dmNotificationId');
  const kind: string = actionKindOf(action);
  hilog.info(DOMAIN, TAG, 'NOTIFICATION_ACTION_RECEIVED kind=%{public}s id=%{public}d', kind, notificationId);
  const args: ActivationArgs = { action: action, cold: false };
  if (profileId.length > 0) {
    args.profileId = profileId;
  }
  let pending: Promise<string>;
  try {
    pending = harmonyInvokeAsync('activate_notification', HarmonyHost.shell, JSON.stringify(args));
  } catch (err) {
    logError('NOTIFICATION_ACTION_INVOKE_THREW kind=' + kind, err);
    feedbackOnFailure(notificationId, kind);
    return;
  }
  pending.then((raw: string) => {
    handleSilentEnvelope(raw, notificationId, kind);
  }).catch((err: Object) => {
    logError('NOTIFICATION_ACTION_INVOKE_FAILED kind=' + kind, err);
    feedbackOnFailure(notificationId, kind);
  });
}

function feedbackOnFailure(notificationId: number, kind: string): void {
  if (kind === 'copyOtp') {
    publishCopyFeedback(notificationId, false);
  }
}

function handleSilentEnvelope(raw: string, notificationId: number, kind: string): void {
  let env: ActivationEnvelope | null = null;
  try {
    env = JSON.parse(raw) as ActivationEnvelope;
  } catch (err) {
    logError('NOTIFICATION_ACTION_BAD_ENVELOPE kind=' + kind, err);
    feedbackOnFailure(notificationId, kind);
    return;
  }
  if (env === null || !env.ok) {
    const detail: string = env !== null && env.error ? env.error : '';
    hilog.error(DOMAIN, TAG, 'NOTIFICATION_ACTION_FAILED kind=%{public}s id=%{public}d error=%{public}s',
      kind, notificationId, detail);
    feedbackOnFailure(notificationId, kind);
    return;
  }
  const value: ActivationValue = (env.value ?? {}) as ActivationValue;
  if (value.type === 'copyOtp') {
    copyOtpToClipboard(notificationId, value.text ?? '');
    return;
  }
  if (value.type === 'markRead') {
    cancelNotification(notificationId);
    applyActivationEffects(env.effects);
    hilog.info(DOMAIN, TAG, 'NOTIFICATION_MARK_READ_OK kind=%{public}s id=%{public}d', kind, notificationId);
    return;
  }
  applyActivationEffects(env.effects);
}

function setClipboardText(text: string, retriesLeft: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        resolve();
      }).catch((err: BusinessError) => {
        const code: number = err && typeof err.code === 'number' ? err.code : 0;
        if (code === PASTEBOARD_BUSY_CODE && retriesLeft > 0) {
          setTimeout(() => {
            setClipboardText(text, retriesLeft - 1).then(() => resolve()).catch((retryErr: Object) => {
              reject(retryErr);
            });
          }, 150);
        } else {
          reject(err);
        }
      });
    } catch (err) {
      reject(err);
    }
  });
}

function copyFeedbackBody(zh: boolean, copied: boolean): string {
  if (zh) {
    return copied
      ? '✓ 验证码已复制到剪贴板\n点击卡片可打开 DaMail'
      : '复制验证码失败，请打开 DaMail 重试';
  }
  return copied
    ? '✓ Code copied to clipboard\nTap to open DaMail'
    : 'Failed to copy code. Open DaMail to retry.';
}

function publishCopyFeedback(notificationId: number, copied: boolean): void {
  const record = published.get(notificationId);
  if (record !== undefined) {
    const body: string = copyFeedbackBody(record.zh, copied);
    const request: notificationManager.NotificationRequest =
      buildPublishRequest(record, body, true, true);
    try {
      notificationManager.publish(request).then(() => {
        hilog.info(DOMAIN, TAG, 'NOTIFICATION_COPY_FEEDBACK id=%{public}d copied=%{public}s',
          notificationId, String(copied));
      }).catch((err: BusinessError) => {
        logError('NOTIFICATION_COPY_FEEDBACK_FAILED id=' + notificationId, err);
      });
    } catch (err) {
      logError('NOTIFICATION_COPY_FEEDBACK_THREW id=' + notificationId, err);
    }
    return;
  }
  const fallback: string = copied
    ? '✓ 验证码已复制到剪贴板 · Code copied to clipboard'
    : '复制验证码失败 · Failed to copy code';
  const content: notificationManager.NotificationContent = basicContent('DaMail', fallback);
  const request: notificationManager.NotificationRequest = {
    id: notificationId,
    content: content,
    isAlertOnce: true,
    tapDismissed: true,
    notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION
  };
  try {
    notificationManager.publish(request).then(() => {
      hilog.info(DOMAIN, TAG, 'NOTIFICATION_COPY_FEEDBACK_FALLBACK id=%{public}d copied=%{public}s',
        notificationId, String(copied));
    }).catch((err: BusinessError) => {
      logError('NOTIFICATION_COPY_FEEDBACK_FALLBACK_FAILED id=' + notificationId, err);
    });
  } catch (err) {
    logError('NOTIFICATION_COPY_FEEDBACK_FALLBACK_THREW id=' + notificationId, err);
  }
}

function copyOtpToClipboard(notificationId: number, code: string): void {
  if (code.length === 0) {
    hilog.error(DOMAIN, TAG, 'NOTIFICATION_COPY_OTP_EMPTY id=%{public}d', notificationId);
    publishCopyFeedback(notificationId, false);
    return;
  }
  setClipboardText(code, 2).then(() => {
    // Privacy: log only the code length, never the code itself.
    hilog.info(DOMAIN, TAG, 'NOTIFICATION_COPY_OTP_CLIPBOARD_OK id=%{public}d len=%{public}d',
      notificationId, code.length);
    publishCopyFeedback(notificationId, true);
  }).catch((err: Object) => {
    logError('NOTIFICATION_COPY_OTP_CLIPBOARD_FAILED id=' + notificationId, err);
    publishCopyFeedback(notificationId, false);
  });
}

function cancelNotification(notificationId: number): void {
  if (notificationId <= 0) {
    return;
  }
  try {
    notificationManager.cancel(notificationId).then(() => {
      published.delete(notificationId);
      hilog.info(DOMAIN, TAG, 'NOTIFICATION_CANCELLED id=%{public}d', notificationId);
    }).catch((err: BusinessError) => {
      logError('NOTIFICATION_CANCEL_FAILED id=' + notificationId, err);
    });
  } catch (err) {
    logError('NOTIFICATION_CANCEL_THREW id=' + notificationId, err);
  }
}

export function applyActivationEffects(effects: ActivationEffect[] | undefined): void {
  if (!effects) {
    return;
  }
  for (let i = 0; i < effects.length; i++) {
    const effect: ActivationEffect = effects[i];
    if (effect.type === 'badge' && typeof effect.count === 'number') {
      setBadge(effect.count);
    } else if (effect.type === 'emit' && effect.name) {
      const payloadJson: string = JSON.stringify(effect.payload ?? null);
      HarmonyHost.emitWebEvent(effect.name, payloadJson);
    } else if (effect.type === 'clipboard' && typeof effect.text === 'string') {
      setClipboardText(effect.text, 2).catch((err: Object) => {
        logError('ACTIVATION_CLIPBOARD_FAILED', err);
      });
    }
  }
}

/** Remember a notification activation received while the gateway was not ready (cold start). */
export function queuePendingActivation(action: string, profileId: string, cold: boolean, notificationId: number): void {
  pendingActivation = { action: action, profileId: profileId, cold: cold, notificationId: notificationId };
}

export async function processPendingActivation(): Promise<string | null> {
  const pending = pendingActivation;
  pendingActivation = null;
  if (pending === null) {
    return null;
  }
  return await handleOpenActivation(pending.action, pending.profileId, pending.cold, pending.notificationId);
}

/**
 * Handle an open-style activation (notification body tap or non-silent action button, delivered via
 * `START_ABILITY` -> `onCreate`/`onNewWant`). Returns the validated `nextPath` for cold starts.
 */
export async function handleOpenActivation(
  action: string,
  profileId: string,
  cold: boolean,
  notificationId: number = 0
): Promise<string | null> {
  const kind: string = actionKindOf(action);
  const args: ActivationArgs = { action: action, cold: cold };
  if (profileId.length > 0) {
    args.profileId = profileId;
  }
  try {
    const raw: string = await harmonyInvokeAsync('activate_notification', HarmonyHost.shell, JSON.stringify(args));
    const env: ActivationEnvelope = JSON.parse(raw) as ActivationEnvelope;
    if (!env || !env.ok) {
      hilog.error(DOMAIN, TAG, 'NOTIFICATION_OPEN_FAILED kind=%{public}s error=%{public}s',
        kind, env && env.error ? env.error : '');
      return null;
    }
    const value: ActivationValue = (env.value ?? {}) as ActivationValue;
    if (notificationId > 0) {
      cancelNotification(notificationId);
    }
    if (env.effects && env.effects.length > 0) {
      applyActivationEffects(env.effects);
    }
    hilog.info(DOMAIN, TAG, 'NOTIFICATION_OPEN_HANDLED kind=%{public}s cold=%{public}s id=%{public}d',
      kind, String(cold), notificationId);
    if (cold && value.type === 'open' && typeof value.nextPath === 'string' && value.nextPath.length > 0) {
      const nextPath: string = value.nextPath as string;
      if (nextPath.startsWith('/') && !nextPath.startsWith('//')) {
        return nextPath;
      }
    }
    return null;
  } catch (err) {
    logError('NOTIFICATION_OPEN_INVOKE_FAILED kind=' + kind, err);
    return null;
  }
}
