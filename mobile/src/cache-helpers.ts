export interface MobileQueryClientLike {
  cancelQueries(filters?: { predicate?: (q: { queryKey: readonly unknown[] }) => boolean }): Promise<void>;
  removeQueries(filters?: { predicate?: (q: { queryKey: readonly unknown[] }) => boolean }): void;
  getQueryData<T = unknown>(queryKey: readonly unknown[]): T | undefined;
  setQueryData<T = unknown>(queryKey: readonly unknown[], updater: T): unknown;
}

const unauthorizedListeners = new Set<() => void>();
let unauthorizedCleanupPromise: Promise<void> | null = null;

export function isUnauthorizedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { status?: unknown }).status === 401;
}

export function subscribeMobileUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function isUnauthorizedCleanupInProgress(): boolean {
  return unauthorizedCleanupPromise !== null;
}

export async function clearNonAuthQueries(qc: MobileQueryClientLike): Promise<void> {
  const nonAuth = (q: { queryKey: readonly unknown[] }) => q.queryKey[0] !== 'auth';
  await qc.cancelQueries({ predicate: nonAuth });
  qc.removeQueries({ predicate: nonAuth });
}

export async function handleMobileUnauthorizedSession(
  qc: MobileQueryClientLike,
  opts?: {
    requireAuthenticated?: boolean;
    clearNativeSession?: () => Promise<void>;
  },
): Promise<boolean> {
  if (opts?.requireAuthenticated) {
    const auth = qc.getQueryData<{ user?: unknown | null }>(['auth']);
    if (!auth?.user) return false;
  }

  if (unauthorizedCleanupPromise) {
    await unauthorizedCleanupPromise;
    return true;
  }

  unauthorizedCleanupPromise = (async () => {
    try {
      qc.setQueryData(['auth'], { needsSetup: false, user: null });
      await clearNonAuthQueries(qc);
      if (opts?.clearNativeSession) {
        await opts.clearNativeSession().catch(() => {});
      }
      for (const listener of unauthorizedListeners) {
        try {
          listener();
        } catch {
          // ignore
        }
      }
    } finally {
      unauthorizedCleanupPromise = null;
    }
  })();

  await unauthorizedCleanupPromise;
  return true;
}
