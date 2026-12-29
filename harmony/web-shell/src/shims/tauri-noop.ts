/** Fallback stub for any other `@tauri-apps/*` import that the HarmonyOS host does not provide. */
export function isTauri(): boolean {
  return false;
}
export function invoke(): Promise<never> {
  return Promise.reject(new Error('Unsupported Tauri API on HarmonyOS'));
}
export async function listen(): Promise<() => void> {
  return () => {};
}
export async function emit(): Promise<void> {}
export async function once(): Promise<() => void> {
  return () => {};
}
export default {};
