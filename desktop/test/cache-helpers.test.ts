import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clearNonAuthQueries,
  handleDesktopUnauthorizedSession,
  isUnauthorizedCleanupInProgress,
  isUnauthorizedError,
  subscribeDesktopUnauthorized,
} from '../src/cache-helpers.ts';

describe('clearNonAuthQueries', () => {
  it('cancels in-flight queries and removes all non-auth queries while preserving auth key', async () => {
    const events: string[] = [];
    const remaining: Array<{ queryKey: readonly unknown[] }> = [
      { queryKey: ['auth'] },
      { queryKey: ['threads', 'overview', 'inbox'] },
      { queryKey: ['accounts'] },
      { queryKey: ['stats'] },
      { queryKey: ['drafts', 'pending'] },
    ];

    await clearNonAuthQueries({
      cancelQueries: async () => {
        events.push('cancel');
      },
      removeQueries: ({ predicate }) => {
        events.push('remove');
        for (let i = remaining.length - 1; i >= 0; i--) {
          if (predicate(remaining[i]!)) {
            remaining.splice(i, 1);
          }
        }
      },
    });

    assert.deepEqual(events, ['cancel', 'remove']);
    assert.deepEqual(
      remaining.map((q) => q.queryKey),
      [['auth']],
    );
  });
});

describe('isUnauthorizedError', () => {
  it('recognizes HTTP 401 errors and ignores non-401 or transport errors', () => {
    assert.equal(isUnauthorizedError(Object.assign(new Error('Unauthorized'), { status: 401 })), true);
    assert.equal(isUnauthorizedError({ status: 401 }), true);
    assert.equal(isUnauthorizedError({ status: 403 }), false);
    assert.equal(isUnauthorizedError({ status: 502 }), false);
    assert.equal(isUnauthorizedError(new TypeError('Failed to fetch')), false);
    assert.equal(isUnauthorizedError(null), false);
    assert.equal(isUnauthorizedError(undefined), false);
  });
});

describe('handleDesktopUnauthorizedSession (s-9)', () => {
  it('skips when requireAuthenticated is true and user is already signed out', async () => {
    let nativeCleared = 0;
    const qc = {
      getQueryData: () => ({ needsSetup: false, user: null }) as never,
      setQueryData: () => {},
      invalidateQueries: async () => {},
      cancelQueries: async () => {},
      removeQueries: () => {},
    };
    const ran = await handleDesktopUnauthorizedSession(qc, {
      requireAuthenticated: true,
      clearNativeSession: async () => {
        nativeCleared += 1;
      },
    });
    assert.equal(ran, false);
    assert.equal(nativeCleared, 0);
  });

  it('deduplicates concurrent 401 cleanups and notifies subscribers once', async () => {
    let nativeCleared = 0;
    let notified = 0;
    let invalidated = 0;
    let authState: unknown = { needsSetup: false, user: { id: 1, username: 'admin' } };

    const unsubscribe = subscribeDesktopUnauthorized(() => {
      notified += 1;
    });
    try {
      const qc = {
        getQueryData: () => authState as never,
        setQueryData: (_key: readonly unknown[], next: unknown) => {
          authState = next;
        },
        invalidateQueries: async () => {
          invalidated += 1;
        },
        cancelQueries: async () => {
          assert.equal(isUnauthorizedCleanupInProgress(), true);
        },
        removeQueries: () => {},
      };

      const clearNativeSession = async () => {
        nativeCleared += 1;
        await new Promise((r) => setTimeout(r, 15));
      };

      const [r1, r2] = await Promise.all([
        handleDesktopUnauthorizedSession(qc, { requireAuthenticated: true, clearNativeSession }),
        handleDesktopUnauthorizedSession(qc, { requireAuthenticated: true, clearNativeSession }),
      ]);

      assert.equal(r1, true);
      assert.equal(r2, true);
      assert.equal(nativeCleared, 1);
      assert.equal(notified, 1);
      assert.equal(invalidated, 1);
      assert.deepEqual(authState, { needsSetup: false, user: null });
      assert.equal(isUnauthorizedCleanupInProgress(), false);
    } finally {
      unsubscribe();
    }
  });
});
