export interface QueryClientCacheLike {
  cancelQueries: () => Promise<void>;
  removeQueries: (filters: { predicate: (query: { queryKey: readonly unknown[] }) => boolean }) => void;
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
