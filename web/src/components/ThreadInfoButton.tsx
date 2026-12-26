import type { ReactNode } from 'react';
import { Tooltip } from './Tooltip';

/** 鼠标悬浮或触屏点按都能查看完整内容，避免触发整行的打开和拖选。 */
export function ThreadInfoButton({ className, details, children }: { className: string; details: string; children: ReactNode }) {
  return (
    <Tooltip trigger={['hover', 'click']} title={<span style={{ whiteSpace: 'pre-line' }}>{details}</span>}>
      <button
        type="button"
        className={`thread-info ${className}`}
        aria-label={details}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </button>
    </Tooltip>
  );
}
