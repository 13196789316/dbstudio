/**
 * 启动入场动画（品牌 splash）：
 * 图标弹入 + 光泽扫过 + "dbstudio" 文字浮现，短暂停留后淡出。
 * 可点击/按键跳过；E2E、动效关闭、系统「减弱动态效果」时直接跳过。
 */
import { useEffect } from 'react';
import { cn } from '@dbstudio/ui-kit';
import { usePresence } from '@/lib/usePresence';
import { useSettings } from '@/stores/settings';
import logo from '../assets/logo.png';

interface Props {
  open: boolean;
  onDone: () => void;
}

export function AppSplash({ open, onDone }: Props) {
  const { settings, loaded } = useSettings();
  const { mounted, visible } = usePresence(open, 350);

  useEffect(() => {
    if (!open) return;
    if (new URLSearchParams(window.location.search).has('e2e')) {
      onDone();
      return;
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onDone();
      return;
    }
    if (loaded && !settings.animations) {
      onDone();
      return;
    }
    const timer = setTimeout(onDone, 2400);
    const skip = () => onDone();
    window.addEventListener('pointerdown', skip, { once: true });
    window.addEventListener('keydown', skip, { once: true });
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', skip);
      window.removeEventListener('keydown', skip);
    };
  }, [open, loaded, settings.animations, onDone]);

  if (!mounted) return null;

  return (
    <div
      className={cn(
        'fixed inset-0 z-[999] flex select-none flex-col items-center justify-center bg-white',
        visible ? 'anim-fade-in' : 'anim-leave'
      )}
      onClick={onDone}
      title="点击跳过"
    >
      {/* 图标 + 底光 */}
      <div className="relative">
        <div className="splash-glow absolute -inset-16 rounded-full bg-[radial-gradient(circle,rgba(59,130,246,0.35),transparent_70%)]" />
        <div className="splash-icon relative overflow-hidden rounded-[22%]">
          <img src={logo} alt="" className="h-28 w-28" draggable={false} />
          <div className="splash-sheen pointer-events-none absolute inset-0" />
        </div>
      </div>
      {/* 文字 */}
      <div className="splash-text mt-6 text-[30px] font-semibold tracking-tight text-slate-900">
        dbstudio
      </div>
    </div>
  );
}
