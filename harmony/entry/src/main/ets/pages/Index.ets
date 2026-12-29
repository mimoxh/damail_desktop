import { common, Want } from '@kit.AbilityKit';
import BuildProfile from 'BuildProfile';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { webview } from '@kit.ArkWeb';
import { window } from '@kit.ArkUI';
import { notificationManager } from '@kit.NotificationKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { picker } from '@kit.CoreFileKit';
import { fileIo } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  DOMAIN,
  TAG,
  HarmonyHost,
  HarmonyProbeInfo
} from '../common/HarmonyHost';
import {
  harmonyInvoke,
  harmonyEnsureAlive,
  harmonySimulateDrop,
  harmonyEnterProbeMode,
  harmonyExitProbeMode,
  harmonyValidateExternalUrl,
  harmonyPrepareDownload
} from 'libdamail_bridge.so';

interface InvokeEnvelope {
  ok: boolean;
  value?: Object;
  error?: string;
  effects?: InvokeEffect[];
}

interface InvokeEffect {
  type: string;
  name?: string;
  payload?: Object;
  title?: string;
  body?: string;
  attribution?: string | null;
  sound?: boolean;
  text?: string;
  count?: number;
}

interface ValidationResult {
  ok: boolean;
  url?: string;
  error?: string;
}

interface DownloadCacheInfo {
  cachePath?: string;
  filename?: string;
  size?: number;
}

interface PrepareDownloadResult {
  ok: boolean;
  info?: DownloadCacheInfo;
  error?: string;
}

interface OpenUrlArgs {
  url?: string;
}

interface CopyTextArgs {
  text?: string;
  autoClearSecs?: number;
}

interface DownloadArgs {
  url?: string;
}

interface MailtoArg {
  uri: string;
}

interface DropResult {
  ok?: boolean;
  error?: string;
}

interface ErrorEnvelope {
  ok: boolean;
  error: string;
}

interface EnabledValue {
  enabled: boolean;
}

interface PermissionEnvelope {
  ok: boolean;
  value: EnabledValue;
}

function errText(err: Object): string {
  const e = err as BusinessError;
  if (e && typeof e.message === 'string' && e.message.length > 0) {
    return JSON.stringify(err);
  }
  try {
    return JSON.stringify(err);
  } catch (_) {
    return String(err);
  }
}

function errorEnvelope(code: string, detail: string): string {
  const env: ErrorEnvelope = { ok: false, error: `[dm:${code}|${detail}] HarmonyOS bridge error` };
  return JSON.stringify(env);
}

class NativeProxy {
  private controller: webview.WebviewController;
  private notificationId: number = 1000;

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  // ───────────────────────── ArkWeb JS bridge (all sync in methodList) ─────────────────────────

  /** Main Tauri-style `invoke` entry: resolves via `window.__dmResolve(requestId, envelopeJson)`. */
  invoke(cmd: string, argsJson: string, requestId: string): void {
    if (cmd === 'open_external_url') {
      this.handleOpenExternal(argsJson, requestId);
      return;
    }
    if (cmd === 'copy_text') {
      this.handleCopyText(argsJson, requestId);
      return;
    }
    if (cmd === 'download_attachment') {
      this.handleDownload(argsJson, requestId);
      return;
    }
    if (cmd === 'get_harmony_info') {
      this.finish(requestId, JSON.stringify({ ok: true, value: this.harmonyInfo() }));
      return;
    }
    if (cmd === 'probe_notification_permission') {
      this.handleNotificationPermission(requestId);
      return;
    }
    let envelopeJson: string = '';
    try {
      envelopeJson = harmonyInvoke(cmd, HarmonyHost.shell, argsJson);
    } catch (err) {
      envelopeJson = errorEnvelope('bridge_error', errText(err));
    }
    this.applyEffects(envelopeJson);
    this.finish(requestId, envelopeJson);
  }

  reportSummary(json: string): void {
    hilog.info(DOMAIN, TAG, 'PROBE_SUMMARY %{public}s', json);
  }

  /** Hidden debug probe bridge methods (all synchronous so ArkWeb can return values). */
  ensureGatewayAlive(nextPath: string): string {
    try {
      return harmonyEnsureAlive(nextPath);
    } catch (err) {
      return JSON.stringify({ error: errText(err) });
    }
  }

  simulateGatewayDrop(): string {
    try {
      const raw: string = harmonySimulateDrop();
      const parsed: DropResult = JSON.parse(raw) as DropResult;
      return JSON.stringify({ dropped: parsed.ok === true });
    } catch (err) {
      return JSON.stringify({ dropped: false, error: errText(err) });
    }
  }

  runAssetProbe(): string {
    return HarmonyHost.probeAssetRoundTrip();
  }

  enterProbeMode(): string {
    try {
      return harmonyEnterProbeMode();
    } catch (err) {
      return errorEnvelope('probe_mode_failed', errText(err));
    }
  }

  exitProbeMode(): string {
    try {
      return harmonyExitProbeMode();
    } catch (err) {
      return errorEnvelope('probe_mode_failed', errText(err));
    }
  }

  quitApp(): void {
    try {
      const ctx = HarmonyHost.context;
      if (ctx) {
        ctx.terminateSelf();
      }
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'terminateSelf failed: %{public}s', errText(err));
    }
  }

  startWindowDrag(): void {
    try {
      const w = HarmonyHost.mainWindow;
      if (w) {
        w.startMoving().catch((err: BusinessError) => {
          hilog.warn(DOMAIN, TAG, 'startMoving failed: %{public}s', JSON.stringify(err));
        });
      }
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'startWindowDrag failed: %{public}s', errText(err));
    }
  }

  /** EXIT_IMMERSIVE matches the system maximize button; the default presentation would go full screen. */
  toggleWindowMaximize(): void {
    try {
      const w = HarmonyHost.mainWindow;
      if (w) {
        const status: window.WindowStatusType = w.getWindowStatus();
        const maximized: boolean = status === window.WindowStatusType.MAXIMIZE ||
          status === window.WindowStatusType.FULL_SCREEN;
        const change: Promise<void> = maximized ?
          w.recover() : w.maximize(window.MaximizePresentation.EXIT_IMMERSIVE);
        change.catch((err: BusinessError) => {
          hilog.warn(DOMAIN, TAG, 'toggleWindowMaximize failed: %{public}s', JSON.stringify(err));
        });
      }
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'toggleWindowMaximize threw: %{public}s', errText(err));
    }
  }

  getHarmonyInfo(): string {
    return JSON.stringify(this.harmonyInfo());
  }

  // ───────────────────────── system capability handlers ─────────────────────────

  private harmonyInfo(): HarmonyProbeInfo {
    const info: HarmonyProbeInfo = {
      platform: 'harmony',
      shell: HarmonyHost.shell,
      deviceType: HarmonyHost.deviceType,
      windowWidthVp: HarmonyHost.windowWidthVp,
      windowHeightVp: HarmonyHost.windowHeightVp,
      topInsetVp: HarmonyHost.topInsetVp,
      decorVisible: HarmonyHost.decorVisible,
      decorHeightVp: HarmonyHost.decorHeightVp,
      masterKeySource: 'asset-store-kit'
    };
    return info;
  }

  private finish(requestId: string, envelopeJson: string): void {
    const idLit: string = JSON.stringify(requestId);
    const envLit: string = JSON.stringify(envelopeJson);
    const script: string =
      `(function(){if(window.__dmResolve){window.__dmResolve(${idLit}, ${envLit});}else{window.__dmPending=window.__dmPending||[];window.__dmPending.push([${idLit}, ${envLit}]);}})()`;
    this.runJs(script);
  }

  private runJs(script: string): void {
    try {
      this.controller.runJavaScript(script).catch((err: BusinessError) => {
        hilog.warn(DOMAIN, TAG, 'runJavaScript failed: %{public}s', JSON.stringify(err));
      });
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'runJavaScript threw: %{public}s', errText(err));
    }
  }

  private emitEvent(name: string, payloadJson: string): void {
    const script: string =
      `(function(){if(window.__dmEmit){window.__dmEmit(${JSON.stringify(name)}, ${JSON.stringify(payloadJson)});}})()`;
    this.runJs(script);
  }

  private applyEffects(envelopeJson: string): void {
    let env: InvokeEnvelope | null = null;
    try {
      env = JSON.parse(envelopeJson) as InvokeEnvelope;
    } catch (err) {
      return;
    }
    if (!env || !env.effects || env.effects.length === 0) {
      return;
    }
    for (let i = 0; i < env.effects.length; i++) {
      const effect: InvokeEffect = env.effects[i];
      if (effect.type === 'emit' && effect.name) {
        const payloadJson: string = JSON.stringify(effect.payload ?? null);
        this.emitEvent(effect.name, payloadJson);
      } else if (effect.type === 'clipboard' && typeof effect.text === 'string') {
        this.setClipboard(effect.text, true, '');
      } else if (effect.type === 'badge' && typeof effect.count === 'number') {
        this.setBadge(effect.count);
      } else if (effect.type === 'notification') {
        this.publishNotification(
          effect.title ?? 'DaMail',
          effect.body ?? '',
          effect.attribution ?? '',
          effect.sound === true
        );
      }
    }
  }

  private handleOpenExternal(argsJson: string, requestId: string): void {
    let args: OpenUrlArgs = {};
    try {
      args = JSON.parse(argsJson) as OpenUrlArgs;
    } catch (err) {
      args = {};
    }
    const url: string = args.url ?? '';
    const validated: ValidationResult = JSON.parse(harmonyValidateExternalUrl(url)) as ValidationResult;
    if (!validated.ok || !validated.url) {
      this.finish(requestId, JSON.stringify({
        ok: false,
        error: validated.error ?? '[dm:external_url_invalid] Invalid external URL'
      }));
      return;
    }
    const ctx = HarmonyHost.context;
    if (!ctx) {
      this.finish(requestId, errorEnvelope('browser_open_failed', 'context unavailable'));
      return;
    }
    const want: Want = {
      action: 'ohos.want.action.viewData',
      uri: validated.url
    };
    ctx.startAbility(want).then(() => {
      hilog.info(DOMAIN, TAG, 'EXTERNAL_URL_OPENED url=%{public}s', validated.url);
      this.finish(requestId, JSON.stringify({ ok: true, value: null }));
    }).catch((err: BusinessError) => {
      hilog.error(DOMAIN, TAG, 'startAbility failed: %{public}s', JSON.stringify(err));
      this.finish(requestId, errorEnvelope('browser_open_failed', errText(err)));
    });
  }

  private handleCopyText(argsJson: string, requestId: string): void {
    let args: CopyTextArgs = {};
    try {
      args = JSON.parse(argsJson) as CopyTextArgs;
    } catch (err) {
      args = {};
    }
    const text: string = args.text ?? '';
    const autoClear: number = args.autoClearSecs ?? 0;
    this.setClipboardAsync(text, true, requestId, autoClear);
  }

  private setClipboardAsync(text: string, resolveRequest: boolean, requestId: string, autoClearSecs: number): void {
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        hilog.info(DOMAIN, TAG, 'CLIPBOARD_COPIED len=%{public}d', text.length);
        if (autoClearSecs > 0 && autoClearSecs <= 300) {
          setTimeout(() => {
            this.setClipboard('', false, '');
          }, autoClearSecs * 1000);
        }
        if (resolveRequest) {
          this.finish(requestId, JSON.stringify({ ok: true, value: null }));
        }
      }).catch((err: BusinessError) => {
        hilog.error(DOMAIN, TAG, 'clipboard setData failed: %{public}s', JSON.stringify(err));
        if (resolveRequest) {
          this.finish(requestId, errorEnvelope('clipboard_failed', errText(err)));
        }
      });
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'clipboard threw: %{public}s', errText(err));
      if (resolveRequest) {
        this.finish(requestId, errorEnvelope('clipboard_failed', errText(err)));
      }
    }
  }

  private setClipboard(text: string, resolveRequest: boolean, requestId: string): void {
    this.setClipboardAsync(text, resolveRequest, requestId, 0);
  }

  private handleDownload(argsJson: string, requestId: string): void {
    let args: DownloadArgs = {};
    try {
      args = JSON.parse(argsJson) as DownloadArgs;
    } catch (err) {
      args = {};
    }
    const url: string = args.url ?? '';
    let prepared: PrepareDownloadResult = { ok: false };
    try {
      prepared = JSON.parse(harmonyPrepareDownload(url)) as PrepareDownloadResult;
    } catch (err) {
      prepared = { ok: false, error: errText(err) };
    }
    if (!prepared.ok || !prepared.info || !prepared.info.cachePath) {
      this.finish(requestId, JSON.stringify({
        ok: false,
        error: prepared.error ?? '[dm:download_failed] Failed to download attachment'
      }));
      return;
    }
    this.saveDownloadedFile(
      prepared.info.cachePath,
      prepared.info.filename ?? 'attachment.bin',
      requestId
    );
  }

  private async saveDownloadedFile(cachePath: string, filename: string, requestId: string): Promise<void> {
    try {
      const ctx = HarmonyHost.context;
      if (!ctx) {
        throw new Error('context unavailable');
      }
      const documentPicker = new picker.DocumentViewPicker(ctx);
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [filename];
      const uris: Array<string> = await documentPicker.save(options);
      if (!uris || uris.length === 0) {
        this.finish(requestId, JSON.stringify({
          ok: false,
          error: '[dm:download_cancelled] Save cancelled by user'
        }));
        return;
      }
      const destUri: string = uris[0];
      const srcFile = fileIo.openSync(cachePath, fileIo.OpenMode.READ_ONLY);
      try {
        const destFile = fileIo.openSync(destUri, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
        try {
          fileIo.copyFileSync(srcFile.fd, destFile.fd);
        } finally {
          fileIo.closeSync(destFile);
        }
      } finally {
        fileIo.closeSync(srcFile);
      }
      hilog.info(DOMAIN, TAG, 'ATTACHMENT_SAVED uri=%{public}s name=%{public}s', destUri, filename);
      this.finish(requestId, JSON.stringify({ ok: true, value: destUri }));
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'saveDownloadedFile failed: %{public}s', errText(err));
      this.finish(requestId, errorEnvelope('download_failed', errText(err)));
    }
  }

  private handleNotificationPermission(requestId: string): void {
    this.requestNotificationEnabled().then((enabled: boolean) => {
      hilog.info(DOMAIN, TAG, 'NOTIFICATION_PERMISSION enabled=%{public}s', String(enabled));
      const value: EnabledValue = { enabled: enabled };
      const envelope: PermissionEnvelope = { ok: true, value: value };
      this.finish(requestId, JSON.stringify(envelope));
    });
  }

  private requestNotificationEnabled(): Promise<boolean> {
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
            hilog.error(DOMAIN, TAG, 'requestEnableNotification failed: %{public}s', JSON.stringify(err));
            resolve(false);
          });
        }).catch((err: BusinessError) => {
          hilog.error(DOMAIN, TAG, 'isNotificationEnabled failed: %{public}s', JSON.stringify(err));
          resolve(false);
        });
      } catch (err) {
        hilog.error(DOMAIN, TAG, 'notification permission threw: %{public}s', errText(err));
        resolve(false);
      }
    });
  }

  private setBadge(count: number): void {
    try {
      notificationManager.setBadgeNumber(count).then(() => {
        hilog.info(DOMAIN, TAG, 'BADGE_SET count=%{public}d', count);
      }).catch((err: BusinessError) => {
        hilog.warn(DOMAIN, TAG, 'setBadgeNumber failed: %{public}s', JSON.stringify(err));
      });
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'setBadgeNumber threw: %{public}s', errText(err));
    }
  }

  private publishNotification(title: string, body: string, attribution: string, sound: boolean): void {
    const requestIdNum: number = ++this.notificationId;
    this.requestNotificationEnabled().then((enabled: boolean) => {
      if (!enabled) {
        hilog.warn(DOMAIN, TAG, 'NOTIFICATION_SKIPPED permission disabled title=%{public}s', title);
        return;
      }
      try {
        const normal: notificationManager.NotificationBasicContent = {
          title: title,
          text: body,
          additionalText: attribution.length > 0 ? attribution : undefined
        };
        const content: notificationManager.NotificationContent = {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: normal
        };
        const request: notificationManager.NotificationRequest = {
          id: requestIdNum,
          content: content,
          notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION
        };
        notificationManager.publish(request).then(() => {
          hilog.info(DOMAIN, TAG,
            'NOTIFICATION_PUBLISHED id=%{public}d slot=SERVICE_INFORMATION sound=%{public}s title=%{public}s body=%{public}s',
            requestIdNum, String(sound), title, body);
        }).catch((err: BusinessError) => {
          hilog.error(DOMAIN, TAG, 'NOTIFICATION_PUBLISH_FAILED id=%{public}d err=%{public}s',
            requestIdNum, JSON.stringify(err));
        });
      } catch (err) {
        hilog.error(DOMAIN, TAG, 'publishNotification threw: %{public}s', errText(err));
      }
    });
  }

  /** Handle `mailto:` navigations intercepted by the WebView. */
  handlePageMailto(uri: string): void {
    try {
      const arg: MailtoArg = { uri: uri };
      const argsJson: string = JSON.stringify(arg);
      const envelopeJson: string = harmonyInvoke('dispatch_mailto', HarmonyHost.shell, argsJson);
      this.applyEffects(envelopeJson);
      hilog.info(DOMAIN, TAG, 'MAILTO_DISPATCHED');
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'handlePageMailto failed: %{public}s', errText(err));
    }
  }
}

@Entry
@Component
struct Index {
  @StorageLink('bootstrapUrl') @Watch('onBootstrapChanged') bootstrapUrl: string = '';
  @StorageLink('gatewayError') gatewayError: string = '';
  @StorageLink('reloadSeq') @Watch('onReloadSeqChanged') reloadSeq: number = 0;
  @StorageLink('windowChromeSeq') @Watch('onChromeChanged') windowChromeSeq: string = '';
  @StorageLink('pendingMailto') @Watch('onPendingMailtoChanged') pendingMailto: string = '';
  @State pageReady: boolean = false;
  private controller: webview.WebviewController = new webview.WebviewController();
  private nativeProxy: NativeProxy = new NativeProxy(this.controller);

  aboutToAppear(): void {
    // Debug builds only: expose ArkWeb DevTools socket for `hdc fport tcp:9222 localabstract:webview_devtools_remote_<pid>`.
    webview.WebviewController.setWebDebuggingAccess(BuildProfile.DEBUG);
    hilog.info(DOMAIN, TAG, 'aboutToAppear setWebDebuggingAccess(%{public}s) shell=%{public}s', String(BuildProfile.DEBUG), HarmonyHost.shell);
  }

  onBootstrapChanged(): void {
    if (this.pageReady && this.bootstrapUrl.length > 0) {
      hilog.info(DOMAIN, TAG, 'bootstrapUrl changed -> loadUrl');
      this.loadUrlSafe(this.bootstrapUrl);
    }
  }

  onReloadSeqChanged(): void {
    if (this.bootstrapUrl.length > 0) {
      hilog.warn(DOMAIN, TAG, 'reloadSeq=%{public}d -> loadUrl fresh bootstrap', this.reloadSeq);
      this.loadUrlSafe(this.bootstrapUrl);
    }
  }

  onChromeChanged(): void {
    if (this.pageReady) {
      this.applyChrome();
    }
  }

  onPendingMailtoChanged(): void {
    if (this.pageReady && this.pendingMailto.length > 0) {
      const uri: string = this.pendingMailto;
      AppStorage.setOrCreate<string>('pendingMailto', '');
      this.nativeProxy.handlePageMailto(uri);
    }
  }

  private loadUrlSafe(url: string): void {
    try {
      this.controller.loadUrl(url);
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'loadUrl threw: %{public}s', JSON.stringify(err));
    }
  }

  private applyChrome(): void {
    const inset: number = HarmonyHost.topInsetVp;
    const script: string =
      `(function(){var r=document.documentElement;if(r){r.style.setProperty('--dm-harmony-top-inset', '${inset}px');}if(document.body&&document.body.classList){document.body.classList.add('harmony-platform');}})()`;
    try {
      this.controller.runJavaScript(script).catch((err: BusinessError) => {
        hilog.warn(DOMAIN, TAG, 'applyChrome failed: %{public}s', JSON.stringify(err));
      });
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'applyChrome threw: %{public}s', JSON.stringify(err));
    }
  }

  private handleNavigation(rawUrl: string): boolean {
    const url: string = rawUrl.trim();
    const lower: string = url.toLowerCase();
    if (lower.startsWith('mailto:')) {
      this.nativeProxy.handlePageMailto(url);
      return true;
    }
    if (lower.startsWith('about:') || lower.startsWith('blob:') || lower.startsWith('data:')) {
      return false;
    }
    if (lower.startsWith('http://127.0.0.1:') || lower.startsWith('http://localhost:')) {
      const port: number = HarmonyHost.mainWindow ? AppStorage.get<number>('gatewayPort') ?? 0 : 0;
      if (port > 0 && (lower.startsWith(`http://127.0.0.1:${port}/`) || lower.startsWith(`http://127.0.0.1:${port}`))) {
        return false;
      }
      if (port > 0 && lower.startsWith(`http://localhost:${port}`)) {
        return false;
      }
      return true;
    }
    if (lower.startsWith('http://') || lower.startsWith('https://')) {
      this.openExternalInBrowser(url);
      return true;
    }
    // Block file:, javascript:, tauri:, etc.
    hilog.warn(DOMAIN, TAG, 'blocked navigation to %{public}s', url);
    return true;
  }

  private openExternalInBrowser(url: string): void {
    const ctx = HarmonyHost.context;
    if (!ctx) {
      return;
    }
    const want: Want = {
      action: 'ohos.want.action.viewData',
      uri: url
    };
    ctx.startAbility(want).then(() => {
      hilog.info(DOMAIN, TAG, 'EXTERNAL_URL_OPENED url=%{public}s', url);
    }).catch((err: BusinessError) => {
      hilog.warn(DOMAIN, TAG, 'startAbility failed: %{public}s', JSON.stringify(err));
    });
  }

  build() {
    Column() {
      if (this.bootstrapUrl.length > 0) {
        Web({ src: this.bootstrapUrl, controller: this.controller })
          .domStorageAccess(true)
          .javaScriptAccess(true)
          .fileAccess(false)
          .mixedMode(MixedMode.None)
          .javaScriptProxy({
            object: this.nativeProxy,
            name: 'dmNative',
            methodList: [
              'invoke',
              'reportSummary',
              'ensureGatewayAlive',
              'simulateGatewayDrop',
              'runAssetProbe',
              'enterProbeMode',
              'exitProbeMode',
              'quitApp',
              'startWindowDrag',
              'toggleWindowMaximize',
              'getHarmonyInfo'
            ],
            controller: this.controller
          })
          .onPageEnd((event) => {
            this.pageReady = true;
            hilog.info(DOMAIN, TAG, 'onPageEnd url=%{public}s', event.url);
            this.applyChrome();
            if (this.pendingMailto.length > 0) {
              const uri: string = this.pendingMailto;
              AppStorage.setOrCreate<string>('pendingMailto', '');
              this.nativeProxy.handlePageMailto(uri);
            }
          })
          .onConsole((event) => {
            hilog.info(DOMAIN, TAG, '[web-console] %{public}s', event.message.getMessage());
            return false;
          })
          .onErrorReceive((event) => {
            hilog.error(DOMAIN, TAG, 'onErrorReceive url=%{public}s code=%{public}d info=%{public}s',
              event.request.getRequestUrl(), event.error.getErrorCode(), event.error.getErrorInfo());
          })
          .onLoadIntercept((event) => {
            return this.handleNavigation(event.data.getRequestUrl());
          })
          .width('100%')
          .height('100%')
      } else if (this.gatewayError.length > 0) {
        Column() {
          Text('DaMail 无法启动')
            .fontSize(20)
            .fontWeight(FontWeight.Bold)
            .margin({ bottom: 12 })
          Text('The HarmonyOS host failed to start the secure loopback gateway.')
            .fontSize(14)
            .margin({ bottom: 12 })
          Text(this.gatewayError)
            .fontSize(12)
            .fontColor('#c92a2a')
            .padding(12)
          Text('凭据主密钥必须由 Asset Store Kit 提供，应用不会降级为明文或文件密钥。')
            .fontSize(12)
            .fontColor('#666666')
            .margin({ top: 12 })
            .padding({ left: 16, right: 16 })
        }
        .justifyContent(FlexAlign.Center)
        .width('100%')
        .height('100%')
        .padding(20)
      } else {
        Column() {
          Text('正在启动 DaMail 本地安全网关…')
            .fontSize(16)
            .margin(16)
        }
        .justifyContent(FlexAlign.Center)
        .width('100%')
        .height('100%')
      }
    }
    .width('100%')
    .height('100%')
  }
}
