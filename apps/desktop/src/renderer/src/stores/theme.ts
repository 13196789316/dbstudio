import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark' | 'system';

interface ThemeState {
  mode: ThemeMode;
  resolved: 'light' | 'dark';
  setMode: (mode: ThemeMode) => void;
  init: () => Promise<void>;
}

function resolve(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'system') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return mode;
}

function apply(theme: 'light' | 'dark'): void {
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.style.colorScheme = theme;
}

export const useTheme = create<ThemeState>((set, get) => ({
  mode: 'system',
  resolved: 'dark',

  // 持久化统一由 settings.store 的 themeMode 承担（App 内双向同步），
  // 这里只负责应用到 DOM，避免两处读写启动时互相覆盖。
  setMode(mode) {
    const resolved = resolve(mode);
    apply(resolved);
    set({ mode, resolved });
  },

  async init() {
    // 应用当前 mode（初始 system，settings.load 完成后经同步 effect 覆盖）
    apply(resolve(get().mode));

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (get().mode === 'system') {
        const r = resolve('system');
        apply(r);
        set({ resolved: r });
      }
    });
  },
}));
