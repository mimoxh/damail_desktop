/**
 * 会话内邮件的正序/倒序（web/src/lib/threadOrder.ts）
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { orderMessages } from '../src/lib/threadOrder.ts';

describe('orderMessages', () => {
  test('倒序反转副本，不改动原数组', () => {
    const msgs = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const out = orderMessages(msgs, 'desc');
    assert.deepEqual(out.map((m) => m.id), [3, 2, 1]);
    assert.deepEqual(msgs.map((m) => m.id), [1, 2, 3]);
    assert.notEqual(out, msgs);
  });

  test('正序保持接口顺序', () => {
    const msgs = [{ id: 1 }, { id: 2 }];
    assert.deepEqual(orderMessages(msgs, 'asc').map((m) => m.id), [1, 2]);
  });

  test('空会话和单封会话都原样返回', () => {
    assert.deepEqual(orderMessages([], 'desc'), []);
    assert.deepEqual(orderMessages([{ id: 9 }], 'desc'), [{ id: 9 }]);
  });
});
