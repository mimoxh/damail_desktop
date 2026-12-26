import { Button, Select, Switch, Tooltip as AntTooltip, type TooltipProps } from 'antd';
import { isValidElement, type ReactNode } from 'react';
import { useIsCoarsePointer } from '../hooks/viewport';

const CONTROLS: unknown[] = ['a', 'button', Button, Select, Switch];

/** 点了就有动作的元素：按钮、链接、开关等 */
function isControl(children: ReactNode): boolean {
  if (!isValidElement<{ onClick?: unknown; disabled?: boolean }>(children) || children.props.disabled) return false;
  return CONTROLS.includes(children.type) || typeof children.props.onClick === 'function';
}

/**
 * 触屏没有悬停：iOS 会把第一次点按当成悬停，弹出气泡后就不再触发点击，按钮要点两次才生效。
 * 因此触屏上按钮类元素不弹气泡（都有 aria-label 或文字），其余说明性的气泡改为点按显示。
 * 包着的内容在菜单行、列表行等可点区域里时传 inControl，同样按按钮处理。明确传了 trigger 的以传入为准。
 */
export function Tooltip({ trigger, inControl = false, ...props }: TooltipProps & { inControl?: boolean }) {
  const isCoarsePointer = useIsCoarsePointer();
  const touchTrigger = inControl || isControl(props.children as ReactNode) ? [] : 'click';
  return <AntTooltip {...props} trigger={trigger ?? (isCoarsePointer ? touchTrigger : undefined)} />;
}
