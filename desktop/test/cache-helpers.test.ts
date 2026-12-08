import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clearNonAuthQueries, isUnauthorizedError } from '../src/cache-helpers.ts';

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
