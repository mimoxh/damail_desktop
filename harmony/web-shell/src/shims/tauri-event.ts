/**
 * HarmonyOS shim for `@tauri-apps/api/event`.
 *
 * ArkTS emits native-side events by evaluating `window.__dmEmit(event, payloadJson)` (e.g.
 * `mobile:state-changed`, `mobile:pending-action`, `desktop:state-changed`); listeners registered
 * here receive `{ event, id, payload }` exactly like Tauri's `listen()`.
 */

type EventCallback<T> = (event: { event: string; id: number; payload: T }) => void;

interface ListenerRecord {
  event: string;
  handler: EventCallback<unknown>;
}

const listeners = new Set<ListenerRecord>();
let eventSeq = 0;

export async function listen<T>(
  event: string,
  handler: EventCallback<T>,
): Promise<() => void> {
  const record: ListenerRecord = {
    event,
    handler: handler as EventCallback<unknown>,
  };
  listeners.add(record);
  return () => {
    listeners.delete(record);
  };
}

export async function once<T>(
  event: string,
  handler: EventCallback<T>,
): Promise<() => void> {
  let unlisten: (() => void) | null = null;
  const dispose = await listen<T>(event, (ev) => {
    unlisten?.();
    handler(ev);
  });
  unlisten = dispose;
  return dispose;
}

export async function emit(event: string, payload?: unknown): Promise<void> {
  emitLocal(event, payload);
}

export async function emitTo(_target: string, event: string, payload?: unknown): Promise<void> {
  emitLocal(event, payload);
}

function emitLocal(event: string, payload: unknown): void {
  for (const record of Array.from(listeners)) {
    if (record.event === event) {
      try {
        record.handler({ event, id: ++eventSeq, payload });
      } catch (err) {
        console.error('[harmony event handler]', event, err);
      }
    }
  }
}

if (typeof window !== 'undefined') {
  window.__dmEmit = (event: string, payloadJson: string) => {
    let payload: unknown = null;
    try {
      payload = payloadJson ? JSON.parse(payloadJson) : null;
    } catch {
      payload = payloadJson;
    }
    emitLocal(event, payload);
  };
}

export type UnlistenFn = () => void;
