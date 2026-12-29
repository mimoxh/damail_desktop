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
  harmonyStart,
  harmonyEnsureAlive,
  harmonySwitchShell,
  harmonyStop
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

export default class EntryAbility extends UIAbility {
  private windowEventsBound: boolean = false;
  private engineStarted: boolean = false;

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    HarmonyHost.context = this.context;
    hilog.info(DOMAIN, TAG, 'EntryAbility onCreate deviceType=%{public}s', deviceInfo.deviceType);
    this.captureMailtoWant(want);
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    this.captureMailtoWant(want);
  }

  private captureMailtoWant(want: Want): void {
    const uri: string | undefined = want.uri;
    if (uri && uri.toLowerCase().startsWith('mailto:')) {
      AppStorage.setOrCreate<string>('pendingMailto', uri);
      hilog.info(DOMAIN, TAG, 'captured mailto want');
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
        AppStorage.setOrCreate<string>('gatewayError', '');
        AppStorage.setOrCreate<string>('shell', activeShell);
        AppStorage.setOrCreate<number>('gatewayPort', started.port ?? 0);
        AppStorage.setOrCreate<string>('bootstrapUrl', started.bootstrapUrl);
        hilog.info(DOMAIN, TAG,
          'gateway started port=%{public}d shell=%{public}s url=%{public}s',
          started.port ?? 0, activeShell, started.bootstrapUrl);
        this.configureWindowChrome(activeShell);
      } catch (err) {
        const e = err as Error;
        const message: string = e && e.message ? e.message : JSON.stringify(err);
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
    try {
      const res: string = harmonyStop();
      hilog.info(DOMAIN, TAG, 'onDestroy harmonyStop %{public}s', res);
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'onDestroy harmonyStop failed: %{public}s', JSON.stringify(err));
    }
  }
}
