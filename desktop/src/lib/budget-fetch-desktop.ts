/**
 * Desktop-scoped replacement for `@web/lib/budgetFetch`.
 * Upstream asks through `window.confirm`, which returns false without showing anything in macOS and iOS
 * webviews, so an exhausted AI budget could never be overridden. The app registers its own dialog instead.
 */
type Upstream = typeof import('@web/lib/budgetFetch');

let ask: (() => Promise<boolean>) | null = null;

export function setBudgetConfirm(next: (() => Promise<boolean>) | null) {
  ask = next;
}

/** Resends only requests the server refused before doing any work, and confirms just this one action. */
export const budgetFetch: Upstream['budgetFetch'] = async (input, init, confirm) => {
  const response = await fetch(input, init);
  if (response.status !== 409 || response.headers.get('X-DaMail-AI-Budget') !== 'exhausted' || init.signal?.aborted) {
    return response;
  }
  if (!(await (ask ?? confirm)()) || init.signal?.aborted) return response;
  const headers = new Headers(init.headers);
  headers.set('X-DaMail-AI-Budget', 'confirm');
  return fetch(input, { ...init, headers });
};
