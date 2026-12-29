import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window, display } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';
import {
  DOMAIN,
  TAG,
  HarmonyHost,
  SHELL_DESKTOP,
  SHELL_MOBILE
} from '../common/HarmonyHost';
import {
  actionKindOf,
  dispose as disposeNotifier,
  ensureActionSubscriber,
  handleOpenActivation,
  processPendingActivation,
  queuePendingActivation
} from '../common/HarmonyNotifier';
import {
  harmonyStart,
  harmonyEnsureAlive,
  harmonySwitchShell,
  harmonyStop,
  harmonyBootstrapUrl
} from 'libdamail_bridge.so';

interface StartEnvelope {
  ok: boolean;
  error?: string;
  port?: number;
  origin?: string;
  bootstrapUrl?: string;
  shell?: string;
}

interface InitialShellResult {
  ok: boolean;
  error?: string;
  port?: number;
  shell?: string;
  bootstrapUrl?: string;
}

interface AliveEnvelope {
  url?: string;
  port?: number;
  restarted?: boolean;
  bootstrapUrl?: string;
  error?: string;
}

interface SwitchEnvelope {
  ok: boolean;
  error?: string;
  shell?: string;
  bootstrapUrl?: string;
  port?: number;
}

interface BootstrapEnvelope {
  ok: boolean;
  bootstrapUrl?: string;
  shell?: string;
  error?: string;
}

export default class EntryAbility extends UIAbility {
  private windowEventsBound: boolean = false;
  private engineStarted: boolean = false;

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    HarmonyHost.context = this.context;
    hilog.info(DOMAIN, TAG, 'EntryAbility onCreate deviceType=%{public}s', deviceInfo.deviceType);
    this.captureMailtoWant(want);
    this.captureNotificationWant(want, true);
    ensureActionSubscriber();
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    this.captureMailtoWant(want);
    this.captureNotificationWant(want, false);
  }

  private captureMailtoWant(want: Want): void {
    const uri: string | undefined = want.uri;
    if (uri && uri.toLowerCase().startsWith('mailto:')) {
      AppStorage.setOrCreate<string>('pendingMailto', uri);
      hilog.info(DOMAIN, TAG, 'captured mailto want');
    }
  }

  /** Notification body tap / non-silent action button delivered via START_ABILITY. */
  private captureNotificationWant(want: Want, cold: boolean): void {
    try {
      const params = want.parameters as Record<string, Object> | undefined;
      if (!params) {
        return;
      }
      const rawAction = params['dmAction'];
      if (typeof rawAction !== 'string' || (rawAction as string).length === 0) {
        return;
      }
      const action: string = rawAction as string;
      const rawProfile = params['dmProfileId'];
      const profileId: string = typeof rawProfile === 'string' ? rawProfile as string : '';
      let notificationId: number = 0;
      const rawNotifId = params['dmNotificationId'];
      if (typeof rawNotifId === 'number') {
        notificationId = rawNotifId as number;
      } else if (typeof rawNotifId === 'string') {
        const parsed: number = parseInt(rawNotifId as string, 10);
        notificationId = isNaN(parsed) ? 0 : parsed;
      }
      const treatAsCold: boolean = cold || !HarmonyHost.gatewayReady;
      // Privacy: only the action kind is logged (open-path/open-thread/...), never raw params.
      hilog.info(DOMAIN, TAG, 'NOTIFICATION_WANT kind=%{public}s cold=%{public}s id=%{public}d',
        actionKindOf(action), String(treatAsCold), notificationId);
      if (treatAsCold) {
        queuePendingActivation(action, profileId, true, notificationId);
        return;
      }
      handleOpenActivation(action, profileId, false, notificationId).catch((err: Object) => {
        hilog.error(DOMAIN, TAG, 'NOTIFICATION_WANT_HANDLE_FAILED err=%{public}s', JSON.stringify(err));
      });
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'captureNotificationWant failed: %{public}s', JSON.stringify(err));
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    HarmonyHost.windowStage = windowStage;
    try {
      HarmonyHost.mainWindow = windowStage.getMainWindowSync();
      HarmonyHost.deviceType = deviceInfo.deviceType;
      const rect = HarmonyHost.mainWindow.getWindowProperties().windowRect;
      const density: number = HarmonyHost.density();
      HarmonyHost.windowWidthVp = density > 0 ? Math.round(rect.width / density) : Math.round(rect.width / 3.5);
      HarmonyHost.windowHeightVp = density > 0 ? Math.round(rect.height / density) : Math.round(rect.height / 3.5);
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'window property probe failed: %{public}s', JSON.stringify(err));
    }
    const shell: string = HarmonyHost.chooseShell(HarmonyHost.deviceType, HarmonyHost.windowWidthVp);
    HarmonyHost.shell = shell;
    hilog.info(DOMAIN, TAG,
      'onWindowStageCreate deviceType=%{public}s widthVp=%{public}d shell=%{public}s',
      HarmonyHost.deviceType, HarmonyHost.windowWidthVp, shell);

    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(DOMAIN, TAG, 'Failed to load Index: %{public}s', JSON.stringify(err));
        return;
      }
      hilog.info(DOMAIN, TAG, 'Index loaded');
      this.configureWindowChrome(shell);
      this.bindWindowEvents();
      this.startEngine(shell);
    });
  }

  private startEngine(initialShell: string): void {
    if (this.engineStarted) {
      return;
    }
    this.engineStarted = true;
    const ctx = this.context;
    let shellForStart: string = initialShell;

    (async (): Promise<void> => {
      try {
        // 1. Hardware-backed 32B master key from Asset Store Kit (never falls back to a file key).
        const masterKeyHex: string = HarmonyHost.ensureMasterKeyHex();
        // 2. Copy bundled Vite shells (mobile/desktop) + hidden probe page to the sandbox.
        const webAssetsDir: string = await HarmonyHost.copyRawWebAssetsToSandbox(ctx);
        const dataDir: string = ctx.filesDir + '/damail-harmony';
        // 3. Start the loopback gateway + command host.
        const started: StartEnvelope = JSON.parse(
          harmonyStart(dataDir, webAssetsDir, 43873, masterKeyHex, shellForStart)
        ) as StartEnvelope;
        if (!started.ok || !started.bootstrapUrl) {
          throw new Error(started.error ?? '[dm:gateway_start_failed] Failed to start local gateway');
        }
        const activeShell: string = started.shell ?? shellForStart;
        HarmonyHost.shell = activeShell;
        HarmonyHost.gatewayReady = true;
        AppStorage.setOrCreate<string>('gatewayError', '');
        AppStorage.setOrCreate<string>('shell', activeShell);
        AppStorage.setOrCreate<number>('gatewayPort', started.port ?? 0);

        // Cold start from a notification: resolve the pending activation before the WebView loads.
        // `open-path` activations boot straight into the target path via a fresh bootstrap URL;
        // other open actions queue a pending action that the shell drains on first mount.
        let bootstrapUrl: string = started.bootstrapUrl;
        try {
          const nextPath: string | null = await processPendingActivation();
          if (nextPath !== null) {
            const raw: string = harmonyBootstrapUrl(nextPath);
            const res: BootstrapEnvelope = JSON.parse(raw) as BootstrapEnvelope;
            if (res.ok && res.bootstrapUrl) {
              bootstrapUrl = res.bootstrapUrl;
              hilog.info(DOMAIN, TAG, 'cold notification activation nextPath=%{public}s', nextPath);
            } else {
              hilog.warn(DOMAIN, TAG, 'cold notification bootstrap override failed: %{public}s',
                res.error ?? raw);
            }
          }
        } catch (activationErr) {
          hilog.warn(DOMAIN, TAG, 'cold notification activation failed: %{public}s', JSON.stringify(activationErr));
        }
        AppStorage.setOrCreate<string>('bootstrapUrl', bootstrapUrl);
        hilog.info(DOMAIN, TAG,
          'gateway started port=%{public}d shell=%{public}s url=%{public}s',
          started.port ?? 0, activeShell, bootstrapUrl);
        this.configureWindowChrome(activeShell);
      } catch (err) {
        const e = err as Error;
        const message: string = e && e.message ? e.message : JSON.stringify(err);
        HarmonyHost.gatewayReady = false;
        AppStorage.setOrCreate<string>('gatewayError', message);
        AppStorage.setOrCreate<string>('bootstrapUrl', '');
        hilog.error(DOMAIN, TAG, 'startup failed: %{public}s', message);
      }
    })();
  }

  /** Configure immersive window chrome (2in1 titlebar / safe areas). */
  private configureWindowChrome(shell: string): void {
    const w: window.Window | null = HarmonyHost.mainWindow;
    if (!w) {
      return;
    }
    try {
      if (shell === SHELL_DESKTOP && HarmonyHost.deviceType === '2in1') {
        try {
          const decorHeight: number = w.getWindowDecorHeight();
          HarmonyHost.decorHeightVp = decorHeight;
        } catch (err) {
          hilog.info(DOMAIN, TAG, 'getWindowDecorHeight unavailable: %{public}s', JSON.stringify(err));
        }
        try {
          w.setWindowDecorVisible(false);
          HarmonyHost.decorVisible = false;
          hilog.info(DOMAIN, TAG, '2in1 immersive: setWindowDecorVisible(false) ok');
        } catch (err) {
          hilog.warn(DOMAIN, TAG, 'setWindowDecorVisible(false) failed: %{public}s', JSON.stringify(err));
        }
        try {
          w.setWindowTitleMoveEnabled(false);
        } catch (err) {
          hilog.info(DOMAIN, TAG, 'setWindowTitleMoveEnabled unavailable: %{public}s', JSON.stringify(err));
        }
        try {
          w.setWindowTitleButtonVisible(true, true, true);
        } catch (err) {
          hilog.info(DOMAIN, TAG, 'setWindowTitleButtonVisible unavailable: %{public}s', JSON.stringify(err));
        }
      }
      HarmonyHost.topInsetVp = HarmonyHost.readTopInsetVp(w);
      hilog.info(DOMAIN, TAG, 'window chrome configured shell=%{public}s topInsetVp=%{public}d decorVisible=%{public}s decorHeightVp=%{public}d',
        shell, HarmonyHost.topInsetVp, String(HarmonyHost.decorVisible), HarmonyHost.decorHeightVp);
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'configureWindowChrome failed: %{public}s', JSON.stringify(err));
    }
    AppStorage.setOrCreate<string>('windowChromeSeq', String(Date.now()));
  }

  private bindWindowEvents(): void {
    if (this.windowEventsBound || !HarmonyHost.mainWindow) {
      return;
    }
    this.windowEventsBound = true;
    try {
      HarmonyHost.mainWindow.on('windowSizeChange', (size: window.Size) => {
        const density: number = HarmonyHost.density();
        const widthVp: number = density > 0 ? Math.round(size.width / density) : Math.round(size.width / 3.5);
        HarmonyHost.windowWidthVp = widthVp;
        const nextShell: string = HarmonyHost.chooseShell(HarmonyHost.deviceType, widthVp);
        hilog.info(DOMAIN, TAG, 'windowSizeChange widthVp=%{public}d nextShell=%{public}s currentShell=%{public}s',
          widthVp, nextShell, HarmonyHost.shell);
        if (nextShell !== HarmonyHost.shell) {
          this.switchShell(nextShell, '/');
        } else {
          this.configureWindowChrome(HarmonyHost.shell);
        }
      });
      HarmonyHost.mainWindow.on('avoidAreaChange', (data: window.AvoidAreaOptions) => {
        HarmonyHost.topInsetVp = HarmonyHost.readTopInsetVp(HarmonyHost.mainWindow as window.Window);
        AppStorage.setOrCreate<string>('windowChromeSeq', String(Date.now()));
      });
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'bindWindowEvents failed: %{public}s', JSON.stringify(err));
    }
  }

  private switchShell(nextShell: string, nextPath: string): void {
    try {
      const raw: string = harmonySwitchShell(nextShell, nextPath);
      const res: SwitchEnvelope = JSON.parse(raw) as SwitchEnvelope;
      if (!res.ok || !res.bootstrapUrl) {
        hilog.error(DOMAIN, TAG, 'switchShell failed: %{public}s', res.error ?? raw);
        return;
      }
      HarmonyHost.shell = res.shell ?? nextShell;
      this.configureWindowChrome(HarmonyHost.shell);
      AppStorage.setOrCreate<string>('shell', HarmonyHost.shell);
      AppStorage.setOrCreate<string>('bootstrapUrl', res.bootstrapUrl);
      const prev: number = AppStorage.get<number>('reloadSeq') ?? 0;
      AppStorage.setOrCreate<number>('reloadSeq', prev + 1);
      hilog.info(DOMAIN, TAG, 'switched UI shell -> %{public}s', HarmonyHost.shell);
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'switchShell threw: %{public}s', JSON.stringify(err));
    }
  }

  onForeground(): void {
    try {
      const raw: string = harmonyEnsureAlive('/');
      const info: AliveEnvelope = JSON.parse(raw) as AliveEnvelope;
      hilog.info(DOMAIN, TAG, 'onForeground ensureGatewayAlive restarted=%{public}s port=%{public}d error=%{public}s',
        String(info.restarted ?? false), info.port ?? 0, info.error ?? '');
      if (info.restarted && info.bootstrapUrl) {
        AppStorage.setOrCreate<string>('bootstrapUrl', info.bootstrapUrl);
        const prev: number = AppStorage.get<number>('reloadSeq') ?? 0;
        AppStorage.setOrCreate<number>('reloadSeq', prev + 1);
        hilog.warn(DOMAIN, TAG, 'gateway listener reclaimed in background -> reloading via fresh bootstrapUrl');
      }
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'onForeground ensureGatewayAlive failed: %{public}s', JSON.stringify(err));
    }
  }

  onBackground(): void {
    hilog.info(DOMAIN, TAG, 'onBackground (gateway stays alive; onForeground will call ensureGatewayAlive)');
  }

  onDestroy(): void {
    HarmonyHost.gatewayReady = false;
    try {
      disposeNotifier();
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'notifier dispose failed: %{public}s', JSON.stringify(err));
    }
    try {
      const res: string = harmonyStop();
      hilog.info(DOMAIN, TAG, 'onDestroy harmonyStop %{public}s', res);
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'onDestroy harmonyStop failed: %{public}s', JSON.stringify(err));
    }
  }
}
