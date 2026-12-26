import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultSenderId, moveAccount, sortAccountsByName } from '../src/lib/accountOrder.ts';

test('拖到首尾和逐行移动均保留其他邮箱的相对顺序，不修改原列表', () => {
  const list = [4, 8, 1, 3];
  assert.deepEqual(moveAccount(list, 0, 3), [8, 1, 3, 4]);
  assert.deepEqual(moveAccount(list, 3, 0), [3, 4, 8, 1]);
  assert.deepEqual(moveAccount(list, 1, 2), [4, 1, 8, 3]);
  assert.deepEqual(moveAccount(list, 1, 0), [8, 4, 1, 3]);
  assert.deepEqual(list, [4, 8, 1, 3]);
});

test('原位和越界移动不改变顺序', () => {
  const list = [4, 8];
  assert.equal(moveAccount(list, 1, 1), list);
  assert.equal(moveAccount(list, 0, -1), list);
  assert.equal(moveAccount(list, 1, 2), list);
});

test('调整显示顺序不改变默认发件人', () => {
  const list = [{ id: 3 }, { id: 5 }, { id: 8 }];
  assert.equal(defaultSenderId(moveAccount(list, 0, 2)), 3);
  assert.equal(defaultSenderId([]), undefined);
  assert.equal(defaultSenderId(undefined), undefined);
});

test('按名称排序支持数字序，重名时按邮箱地址和 id 稳定兜底且不修改原列表', () => {
  const list = [
    { id: 10, name: 'Work 10', email: 'w10@example.com' },
    { id: 5, name: 'Work 2', email: 'b@example.com' },
    { id: 8, name: 'Work 2', email: 'a@example.com' },
    { id: 3, name: 'Work 2', email: 'a@example.com' },
  ];
  assert.deepEqual(
    sortAccountsByName(list, 'en-US').map((a) => a.id),
    [3, 8, 5, 10],
  );
  assert.deepEqual(
    list.map((a) => a.id),
    [10, 5, 8, 3],
  );
});
