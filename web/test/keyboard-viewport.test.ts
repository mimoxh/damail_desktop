/**
 * 软键盘可见区域计算测试（web/src/hooks/keyboardViewport.ts）
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { keyboardViewport } from '../src/hooks/keyboardViewport.ts';

describe('keyboardViewport', () => {
  test('键盘弹出时返回上方的可见区域', () => {
    assert.deepEqual(keyboardViewport(714, { height: 418.4, offsetTop: 0, scale: 1 }), { top: 0, height: 418 });
    assert.deepEqual(keyboardViewport(714, { height: 418, offsetTop: 62.6, scale: 1 }), { top: 63, height: 418 });
  });

  test('没有键盘、只是地址栏伸缩或工具条时不处理', () => {
    assert.equal(keyboardViewport(714, { height: 714, offsetTop: 0, scale: 1 }), null);
    assert.equal(keyboardViewport(714, { height: 640, offsetTop: 0, scale: 1 }), null);
  });

  test('双指放大时可见区域变小不当成键盘', () => {
    assert.equal(keyboardViewport(714, { height: 357, offsetTop: 100, scale: 2 }), null);
  });
});
