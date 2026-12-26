import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createThreadLongPress } from '../src/lib/threadLongPress.ts';

const point = { clientX: 100, clientY: 50 };

function click(press: ReturnType<typeof createThreadLongPress>, detail = 1) {
  const event = Object.assign(new Event('click', { cancelable: true }), { detail });
  press.captureClick(event);
  assert.equal(event.cancelBubble, event.defaultPrevented);
  return event.defaultPrevented;
}

test('长按到 600ms 或 1100ms 才松手都只选中一次，并拦截松手时的合成点击', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const duration of [600, 1100]) {
    const press = createThreadLongPress();
    let selected = 0;
    press.start(point, () => selected++);
    t.mock.timers.tick(499);
    assert.equal(selected, 0);
    t.mock.timers.tick(1);
    assert.equal(selected, 1);
    t.mock.timers.tick(duration - 500);
    press.cancel();
    assert.equal(click(press), true);
    assert.equal(click(press), false);
    assert.equal(selected, 1);
  }
});

test('长按后没有合成点击时，不拦截键盘操作或下一次点按', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const press = createThreadLongPress();
  press.start(point, () => {});
  t.mock.timers.tick(1100);
  press.cancel();
  assert.equal(click(press, 0), false);
  press.reset();
  assert.equal(click(press), false);
});

test('短按松手、滑动或切换列表都取消待触发的长按', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const press = createThreadLongPress();
  for (const cancel of [press.cancel, () => press.move({ ...point, clientY: 59 }), press.reset]) {
    press.start(point, () => assert.fail('不应触发长按'));
    t.mock.timers.tick(200);
    cancel();
    t.mock.timers.tick(500);
    assert.equal(click(press), false);
  }
});

test('区分触屏长按和鼠标右键，兼容没有 pointerType 的菜单事件', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const press = createThreadLongPress();
  const menu = new Event('contextmenu') as MouseEvent;
  assert.equal(press.isTouchMenu(menu), false);
  press.start(point, () => {});
  assert.equal(press.isTouchMenu(menu), true);
  t.mock.timers.tick(500);
  assert.equal(press.isTouchMenu(menu), true);
  assert.equal(press.isTouchMenu(Object.assign(menu, { pointerType: 'mouse' })), false);
  press.reset();
  assert.equal(press.isTouchMenu(Object.assign(menu, { pointerType: 'touch' })), true);
});
