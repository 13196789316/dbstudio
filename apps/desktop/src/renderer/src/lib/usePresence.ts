import { useEffect, useState } from 'react';

/**
 * 进出场挂载管理：open 时挂载并播进场；close 时播退场（transition），
 * 到时长后卸载。不引入动画库的前提下做出场动画。
 */
export function usePresence(open: boolean, ms = 140): { mounted: boolean; visible: boolean } {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      // 下一帧再置 visible，让进场动画有起始态
      const raf = requestAnimationFrame(() => setVisible(true));
      return () => cancelAnimationFrame(raf);
    }
    setVisible(false);
    const t = setTimeout(() => setMounted(false), ms);
    return () => clearTimeout(t);
  }, [open, ms]);

  return { mounted, visible };
}
