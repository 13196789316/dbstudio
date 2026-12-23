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

  setMode(mode) {
    const resolved = resolve(mode);
    apply(resolved);
    set({ mode, resolved });
    void window.dbapi?.uiStateSet('theme', mode);
  },

  async init() {
    const saved = (await window.dbapi?.uiStateGet<ThemeMode>('theme')) ?? 'system';
    const resolved = resolve(saved);
    apply(resolved);
    set({ mode: saved, resolved });

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (get().mode === 'system') {
        const r = resolve('system');
        apply(r);
        set({ resolved: r });
      }
    });
  },
}));
