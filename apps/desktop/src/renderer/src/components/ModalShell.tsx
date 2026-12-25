/**
 * 模态弹窗壳：遮罩 fade + 面板 pop-in / 下滑进出场（usePresence 驱动）。
 * 各弹窗只负责内容，不再重复 fixed 遮罩样板。
 */
import type { ReactNode } from 'react';
import { cn } from '@dbstudio/ui-kit';
import { usePresence } from '@/lib/usePresence';

type EnterStyle = 'pop' | 'down' | 'fade';

interface Props {
  open: boolean;
  onClose: () => void;
  /** 面板进出场风格：pop=居中缩放（默认），down=顶部下滑（命令面板），fade=仅淡入 */
  enter?: EnterStyle;
  /** 外层容器定位覆盖（默认居中；命令面板用 items-start pt-[12vh] 等） */
  containerClass?: string;
  /** 面板样式（宽高/布局） */
  panelClass?: string;
  children: ReactNode;
}

const ENTER_CLASS: Record<EnterStyle, { in: string; out: string }> = {
  pop: { in: 'anim-pop-in', out: 'anim-leave-pop' },
  down: { in: 'anim-slide-in-down', out: 'anim-leave-down' },
  fade: { in: 'anim-fade-in', out: 'anim-leave' },
};

export function ModalShell({
  open,
  onClose,
  enter = 'pop',
  containerClass,
  panelClass,
  children,
}: Props) {
  const { mounted, visible } = usePresence(open);
  if (!mounted) return null;
  const style = ENTER_CLASS[enter];

  return (
    <div
      className={cn(
        'fixed inset-0 z-50 flex items-center justify-center bg-black/40',
        visible ? 'anim-fade-in' : 'anim-leave',
        containerClass
      )}
      onClick={onClose}
    >
      <div
        className={cn(
          'overflow-hidden rounded-lg border border-border bg-surface shadow-2xl',
          visible ? style.in : style.out,
          panelClass
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
