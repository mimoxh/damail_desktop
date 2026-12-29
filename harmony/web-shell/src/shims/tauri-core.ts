/**
 * HarmonyOS shim for `@tauri-apps/api/core`.
 *
 * `mobile/src/mobile-api.ts` and `desktop/src/desktop-api.ts` import `{ invoke, isTauri }` from
 * this module. We forward every command to the ArkWeb `dmNative.invoke(cmd, argsJson, requestId)`
 * synchronous JavaScriptProxy method (sync `methodList` — ArkWeb `asyncMethodList` cannot return
 * values), which hands off to ArkTS + the `libdamail_bridge.so` N-API layer. The result envelope is
 * delivered back through `window.__dmResolve(requestId, envelopeJson)`.
 */

export function isTauri(): boolean {
  return (
    typeof window !== 'undefined' &&
    !!window.dmNative &&
    typeof window.dmNative.invoke === 'function'
  );
}

type Pending = { resolve: (value: unknown) => void; reject: (reason: unknown) => void };
const pending = new Map<string, Pending>();
let seq = 0;

function settle(id: string, envelopeJson: string): void {
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  try {
    const envelope = JSON.parse(envelopeJson) as {
      ok: boolean;
      value?: unknown;
      error?: string;
    };
    if (envelope.ok) {
      entry.resolve(envelope.value === undefined ? null : envelope.value);
    } else {
      entry.reject(new Error(envelope.error ?? 'Native command failed'));
    }
  } catch (err) {
    entry.reject(new Error(err instanceof Error ? err.message : String(err)));
  }
}

if (typeof window !== 'undefined') {
  window.__dmResolve = settle;
  // Drain any responses that arrived before this module evaluated.
  const queued = window.__dmPending;
  if (queued && queued.length) {
    window.__dmPending = [];
    for (const [id, json] of queued) settle(id, json);
  }
}

export function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    return Promise.reject(new Error('DaMail HarmonyOS native bridge is unavailable'));
  }
  const id = `req-${Date.now().toString(36)}-${++seq}`;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, {
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    try {
      window.dmNative!.invoke!(cmd, JSON.stringify(args ?? {}), id);
    } catch (err) {
      pending.delete(id);
      reject(new Error(err instanceof Error ? err.message : String(err)));
    }
  });
}

/** Kept for API parity; HarmonyOS assets are served by the loopback gateway itself. */
export function convertFileSrc(filePath: string, _protocol = 'asset'): string {
  return filePath;
}

export function transformCallback<T>(callback?: (arg: T) => void): number {
  const id = ++seq;
  (window as unknown as Record<string, unknown>)[`_${id}`] = callback;
  return id;
}

export function addPluginListener<T>(
  plugin: string,
  event: string,
  cb: (payload: T) => void,
): Promise<{ unregister: () => Promise<void> }> {
  void plugin;
  void event;
  void cb;
  return Promise.resolve({ unregister: async () => {} });
}
