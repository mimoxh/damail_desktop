export interface QueryClientCacheLike {
  cancelQueries: () => Promise<void>;
  removeQueries: (filters: { predicate: (query: { queryKey: readonly unknown[] }) => boolean }) => void;
}

export interface DesktopAuthQueryClientLike extends QueryClientCacheLike {
  getQueryData: <T = unknown>(queryKey: readonly unknown[]) => T | undefined;
  setQueryData: (queryKey: readonly unknown[], updater: unknown) => unknown;
  invalidateQueries: (filters?: { queryKey?: readonly unknown[] }) => Promise<void>;
}

/**
 * Cancel all in-flight queries and evict every non-auth cache entry so switching
 * servers, disconnecting, or expiring sessions can NEVER leak Server A's mail
 * data into Server B's UI.
 */
export async function clearNonAuthQueries(qc: QueryClientCacheLike): Promise<void> {
  await qc.cancelQueries();
  qc.removeQueries({
    predicate: (q) => q.queryKey[0] !== 'auth',
  });
}

/**
 * Detect HTTP 401 Unauthorized errors thrown by `@web/api` (`ApiError`) or fetch helpers.
 */
export function isUnauthorizedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { status?: unknown }).status === 401;
}

const unauthorizedListeners = new Set<() => void>();
let unauthorizedCleanupPromise: Promise<boolean> | null = null;

/** Subscribe to converged 401 session-expiry cleanup events across main/sync/app layers. */
export function subscribeDesktopUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

/** Returns true while a deduplicated 401 session cleanup pipeline is currently running. */
export function isUnauthorizedCleanupInProgress(): boolean {
  return unauthorizedCleanupPromise !== null;
}

/**
 * Converged, deduplicated 401 Unauthorized session-expiry handler shared by React Query caches
 * (`main.tsx`) and desktop background polling (`useDesktopSync.ts`).
 */
export function handleDesktopUnauthorizedSession(
  qc: DesktopAuthQueryClientLike,
  opts?: {
    requireAuthenticated?: boolean;
    clearNativeSession?: () => Promise<void>;
  },
): Promise<boolean> {
  if (unauthorizedCleanupPromise) {
    return unauthorizedCleanupPromise;
  }
  if (opts?.requireAuthenticated) {
    const authData = qc.getQueryData<{ user?: unknown | null }>(['auth']);
    // Only fall back when currently inside an authenticated session (never interfere with login form 401)
    if (!authData?.user) {
      return Promise.resolve(false);
    }
  }

  unauthorizedCleanupPromise = (async () => {
    for (const listener of unauthorizedListeners) {
      try {
        listener();
      } catch {
        // Never allow a listener error to block session cleanup
      }
    }
    try {
      if (opts?.clearNativeSession) {
        await opts.clearNativeSession().catch(() => {});
      }
      await clearNonAuthQueries(qc);
      qc.setQueryData(['auth'], { needsSetup: false, user: null });
      await qc.invalidateQueries({ queryKey: ['auth'] });
      return true;
    } finally {
      unauthorizedCleanupPromise = null;
    }
  })();

  return unauthorizedCleanupPromise;
}
