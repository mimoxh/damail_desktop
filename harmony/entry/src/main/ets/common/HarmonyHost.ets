import { common } from '@kit.AbilityKit';
import { window, display } from '@kit.ArkUI';
import { resourceManager } from '@kit.LocalizationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { asset } from '@kit.AssetStoreKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { fileIo } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';

export const DOMAIN = 0x0000;
export const TAG = 'DamailHarmony';
export const SHELL_MOBILE = 'mobile';
export const SHELL_DESKTOP = 'desktop';
export const WIDE_SCREEN_VP = 840;
export const MASTER_KEY_ALIAS = 'damail.harmony.master_key.v1';
export const PROBE_ASSET_ALIAS = 'damail.harmony.probe.key.v1';
export const MASTER_KEY_LEN = 32;

export interface AssetProbeResult {
  ok: boolean;
  equal: boolean;
  keyLength: number;
  reusedExisting: boolean;
  fingerprint: string;
  alias: string;
  accessibility: string;
  authType: string;
  error: string;
}

export interface HarmonyProbeInfo {
  platform: string;
  shell: string;
  deviceType: string;
  windowWidthVp: number;
  windowHeightVp: number;
  topInsetVp: number;
  decorVisible: boolean;
  decorHeightVp: number;
  masterKeySource: string;
}

function errorMessage(err: Object): string {
  const e = err as BusinessError;
  if (e && typeof e.message === 'string' && e.message.length > 0) {
    const code = typeof e.code === 'number' ? `(${e.code}) ` : '';
    return code + e.message;
  }
  try {
    return JSON.stringify(err);
  } catch (_) {
    return String(err);
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const h = bytes[i].toString(16);
    out.push(h.length === 1 ? '0' + h : h);
  }
  return out.join('');
}

export function fnvFingerprint(bytes: Uint8Array): string {
  let hash: number = 5381;
  for (let i = 0; i < bytes.length; i++) {
    hash = ((hash * 33) + bytes[i]) >>> 0;
  }
  return 'fp-' + hash.toString(16).padStart(8, '0');
}

export class HarmonyHost {
  static context: common.UIAbilityContext | null = null;
  static mainWindow: window.Window | null = null;
  static windowStage: window.WindowStage | null = null;
  static deviceType: string = 'phone';
  static shell: string = SHELL_MOBILE;
  static windowWidthVp: number = 0;
  static windowHeightVp: number = 0;
  static topInsetVp: number = 0;
  static decorVisible: boolean = true;
  static decorHeightVp: number = 0;
  /** True once `harmonyStart` has succeeded and the N-API host state exists. */
  static gatewayReady: boolean = false;
  /** ArkWeb event sink installed by the Index page so EntryAbility can forward native effects. */
  static webEventSink: ((name: string, payloadJson: string) => void) | null = null;

  static setWebEventSink(sink: ((name: string, payloadJson: string) => void) | null): void {
    HarmonyHost.webEventSink = sink;
  }

  static emitWebEvent(name: string, payloadJson: string): void {
    const sink = HarmonyHost.webEventSink;
    if (sink === null) {
      return;
    }
    try {
      sink(name, payloadJson);
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'emitWebEvent failed: %{public}s', JSON.stringify(err));
    }
  }

  /** Phone / tablet narrow -> mobile 5-tab shell; 2in1 or wide window -> desktop shell. */
  static chooseShell(deviceType: string, widthVp: number): string {
    if (deviceType === '2in1') {
      return SHELL_DESKTOP;
    }
    return widthVp >= WIDE_SCREEN_VP ? SHELL_DESKTOP : SHELL_MOBILE;
  }

  /**
   * Read (or create) the 32-byte credentials master key in Asset Store Kit.
   * Non-interactive: AUTH_TYPE.NONE + DEVICE_FIRST_UNLOCKED; query MUST pass
   * RETURN_TYPE = ReturnType.ALL (otherwise Asset returns attributes without SECRET).
   * Throws `[dm:asset_key_unavailable|...]` on any failure — callers must surface the error and
   * MUST NOT fall back to plaintext or a sandbox key file.
   */
  static ensureMasterKeyHex(): string {
    const aliasBytes: Uint8Array = new util.TextEncoder().encodeInto(MASTER_KEY_ALIAS);
    const query: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    query.set(asset.Tag.ALIAS, aliasBytes);
    query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);

    let secret: Uint8Array | null = null;
    try {
      const existing: Array<asset.AssetMap> = asset.querySync(query);
      if (existing.length > 0) {
        const value: asset.Value | undefined = existing[0].get(asset.Tag.SECRET);
        if (value !== undefined && value !== null && typeof value !== 'boolean' && typeof value !== 'number') {
          const bytes: Uint8Array = value as Uint8Array;
          if (bytes.length === MASTER_KEY_LEN) {
            secret = bytes;
            hilog.info(DOMAIN, TAG, 'Asset master key loaded from Asset Store Kit');
          }
        }
      }
    } catch (err) {
      hilog.info(DOMAIN, TAG, 'Asset master key not found yet: %{public}s', errorMessage(err));
    }

    if (secret === null) {
      try {
        const random: cryptoFramework.Random = cryptoFramework.createRandom();
        const key: Uint8Array = random.generateRandomSync(MASTER_KEY_LEN).data;
        const attrs: asset.AssetMap = new Map<asset.Tag, asset.Value>();
        attrs.set(asset.Tag.ALIAS, aliasBytes);
        attrs.set(asset.Tag.SECRET, key);
        attrs.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
        attrs.set(asset.Tag.AUTH_TYPE, asset.AuthType.NONE);
        try {
          asset.removeSync(query);
        } catch (removeErr) {
          // no stale entry
        }
        asset.addSync(attrs);
        const readBack: Array<asset.AssetMap> = asset.querySync(query);
        if (readBack.length === 0) {
          throw new Error('read-back returned no entry');
        }
        const value: asset.Value | undefined = readBack[0].get(asset.Tag.SECRET);
        if (value === undefined || value === null || typeof value === 'boolean' || typeof value === 'number') {
          throw new Error('read-back missing SECRET tag');
        }
        const bytes: Uint8Array = value as Uint8Array;
        if (bytes.length !== MASTER_KEY_LEN) {
          throw new Error(`read-back key length ${bytes.length} != ${MASTER_KEY_LEN}`);
        }
        secret = bytes;
        hilog.info(DOMAIN, TAG, 'Asset master key created and verified (32 bytes)');
      } catch (err) {
        throw new Error(`[dm:asset_key_unavailable|${errorMessage(err)}] HarmonyOS Asset Store Kit master key unavailable; refusing to store credentials without hardware-backed key`);
      }
    }
    return bytesToHex(secret);
  }

  /** Hidden debug probe: isolated Asset round-trip using a SEPARATE alias (never touches the real key). */
  static probeAssetRoundTrip(): string {
    const aliasBytes: Uint8Array = new util.TextEncoder().encodeInto(PROBE_ASSET_ALIAS);
    const query: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    query.set(asset.Tag.ALIAS, aliasBytes);
    query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    let reused: boolean = false;
    let errorText: string = '';
    try {
      let key: Uint8Array | null = null;
      try {
        const existing: Array<asset.AssetMap> = asset.querySync(query);
        if (existing.length > 0) {
          const v: asset.Value | undefined = existing[0].get(asset.Tag.SECRET);
          if (v !== undefined && v !== null && typeof v !== 'boolean' && typeof v !== 'number') {
            const bytes: Uint8Array = v as Uint8Array;
            if (bytes.length === MASTER_KEY_LEN) {
              key = bytes;
              reused = true;
            }
          }
        }
      } catch (missErr) {
        hilog.info(DOMAIN, TAG, 'probe asset not found yet');
      }
      if (key === null) {
        const random: cryptoFramework.Random = cryptoFramework.createRandom();
        const fresh: Uint8Array = random.generateRandomSync(MASTER_KEY_LEN).data;
        try {
          asset.removeSync(query);
        } catch (ignoredErr) {
          // ignore
        }
        const attrs: asset.AssetMap = new Map<asset.Tag, asset.Value>();
        attrs.set(asset.Tag.ALIAS, aliasBytes);
        attrs.set(asset.Tag.SECRET, fresh);
        attrs.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
        attrs.set(asset.Tag.AUTH_TYPE, asset.AuthType.NONE);
        asset.addSync(attrs);
        key = fresh;
      }
      const readBack: Array<asset.AssetMap> = asset.querySync(query);
      let equal: boolean = false;
      let len: number = 0;
      if (readBack.length > 0) {
        const v: asset.Value | undefined = readBack[0].get(asset.Tag.SECRET);
        if (v !== undefined && v !== null && typeof v !== 'boolean' && typeof v !== 'number') {
          const bytes: Uint8Array = v as Uint8Array;
          len = bytes.length;
          if (bytes.length === key.length) {
            equal = true;
            for (let i = 0; i < bytes.length; i++) {
              if (bytes[i] !== key[i]) {
                equal = false;
                break;
              }
            }
          }
        }
      }
      const result: AssetProbeResult = {
        ok: equal,
        equal: equal,
        keyLength: len,
        reusedExisting: reused,
        fingerprint: fnvFingerprint(key),
        alias: PROBE_ASSET_ALIAS,
        accessibility: 'DEVICE_FIRST_UNLOCKED',
        authType: 'NONE',
        error: ''
      };
      hilog.info(DOMAIN, TAG, 'probeAsset equal=%{public}s len=%{public}d reused=%{public}s %{public}s',
        String(equal), len, String(reused), result.fingerprint);
      return JSON.stringify(result);
    } catch (err) {
      errorText = errorMessage(err);
      hilog.error(DOMAIN, TAG, 'probeAsset failed: %{public}s', errorText);
      const failed: AssetProbeResult = {
        ok: false, equal: false, keyLength: 0, reusedExisting: reused, fingerprint: '',
        alias: PROBE_ASSET_ALIAS, accessibility: 'DEVICE_FIRST_UNLOCKED', authType: 'NONE', error: errorText
      };
      return JSON.stringify(failed);
    }
  }

  static getRawFileContent(rm: resourceManager.ResourceManager, path: string): Uint8Array {
    return rm.getRawFileContentSync(path);
  }

  /**
   * Copy bundled `resources/rawfile/web/**` (mobile + desktop + probe shells) into the app sandbox
   * so the Rust `DiskAssets` can serve them through the loopback gateway.
   */
  static async copyRawWebAssetsToSandbox(context: common.UIAbilityContext): Promise<string> {
    const destRoot: string = context.filesDir + '/web-assets';
    const rm = context.resourceManager;
    const topLevel: string[] = rm.getRawFileListSync('web');
    hilog.info(DOMAIN, TAG, 'copying raw web assets (%{public}d entries) to %{public}s', topLevel.length, destRoot);
    for (const name of topLevel) {
      await HarmonyHost.copyRawEntry(rm, 'web/' + name, destRoot + '/' + name);
    }
    return destRoot;
  }

  private static async copyRawEntry(rm: resourceManager.ResourceManager, rawPath: string, destPath: string): Promise<void> {
    let content: Uint8Array | null = null;
    try {
      content = rm.getRawFileContentSync(rawPath);
    } catch (fileErr) {
      content = null;
    }
    if (content !== null) {
      const parent = destPath.substring(0, destPath.lastIndexOf('/'));
      if (parent.length > 0) {
        try {
          fileIo.mkdirSync(parent, true);
        } catch (mkdirErr) {
          // already exists
        }
      }
      const file = fileIo.openSync(destPath, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      try {
        const copy: Uint8Array = new Uint8Array(content.length);
        copy.set(content);
        fileIo.writeSync(file.fd, copy.buffer);
      } finally {
        fileIo.closeSync(file);
      }
      return;
    }
    // Directory: recurse.
    await Promise.resolve();
    const children: string[] = rm.getRawFileListSync(rawPath);
    for (const child of children) {
      await HarmonyHost.copyRawEntry(rm, rawPath + '/' + child, destPath + '/' + child);
    }
  }

  /** Compute the top safe-area inset (vp) from the window's system avoid area. */
  static readTopInsetVp(windowClass: window.Window): number {
    try {
      const avoid: window.AvoidArea = windowClass.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const density: number = HarmonyHost.density();
      return Math.round((avoid.topRect.height / density) * 10) / 10;
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'getWindowAvoidArea failed: %{public}s', errorMessage(err));
      return 0;
    }
  }

  static density(): number {
    try {
      const d: display.Display = display.getDefaultDisplaySync();
      return d.densityPixels > 0 ? d.densityPixels : 3.5;
    } catch (err) {
      return 3.5;
    }
  }
}
