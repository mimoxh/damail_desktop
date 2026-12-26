import type { MenuProps } from 'antd';

/**
 * 子菜单的弹出位置。antd 默认只会翻转方向，屏幕窄到左右都放不下时会停在屏幕外；
 * 这里允许翻转后再平移，保证整个子菜单都在可见范围内（会盖住一部分上级菜单）。
 */
export const SUBMENU_PLACEMENTS: NonNullable<MenuProps['builtinPlacements']> = {
  rightTop: { points: ['tl', 'tr'], overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true } },
};
