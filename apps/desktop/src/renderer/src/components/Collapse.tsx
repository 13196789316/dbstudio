/**
 * 展开/收起容器：grid-rows 0fr↔1fr 高度过渡 + 淡入淡出（无需测量高度）。
 * 退场动画结束后卸载（usePresence）。
 */
import type { ReactNode } from 'react';
import { cn } from '@dbstudio/ui-kit';
import { usePresence } from '@/lib/usePresence';

export function Collapse({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  const { mounted, visible } = usePresence(open);
  if (!mounted) return null;
  return (
    <div
      className={cn('anim-collapse shrink-0', visible ? 'opacity-100' : 'opacity-0', className)}
      style={{ gridTemplateRows: visible ? '1fr' : '0fr' }}
    >
      <div className="overflow-hidden">{children}</div>
    </div>
  );
}
