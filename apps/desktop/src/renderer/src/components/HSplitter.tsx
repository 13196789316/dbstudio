/**
 * 水平分栏拖拽条：灰色半透明短横条，按住上下拖动按增量调整上下区块高度。
 */
import type { ReactNode } from 'react';
import { cn } from '@dbstudio/ui-kit';

export function HSplitter({
  onDelta,
  onDragEnd,
  className,
  children,
}: {
  /** dy 为鼠标移动的像素增量 */
  onDelta: (dy: number) => void;
  /** 拖拽结束（供持久化） */
  onDragEnd?: () => void;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        'group flex h-2 shrink-0 cursor-row-resize items-center justify-center hover:bg-surface-2/60',
        className
      )}
      title="拖动调整高度"
      onMouseDown={(e) => {
        e.preventDefault();
        let lastY = e.clientY;
        const onMove = (ev: MouseEvent) => {
          const dy = ev.clientY - lastY;
          lastY = ev.clientY;
          if (dy !== 0) onDelta(dy);
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          window.removeEventListener('blur', onUp);
          document.body.style.cursor = '';
          onDragEnd?.();
        };
        document.body.style.cursor = 'row-resize';
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        // 窗口失焦（鼠标拖出窗口外松开）时兜底清理，避免监听器卡死
        window.addEventListener('blur', onUp);
      }}
    >
      {children ?? (
        <div className="h-1 w-10 rounded-full bg-fg-subtle/30 transition-colors group-hover:bg-accent/60" />
      )}
    </div>
  );
}
