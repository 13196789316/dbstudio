/**
 * 应用设置（持久化到本地 uiState）
 * 外观 / 历史记录 / 关于
 */
import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ScaleOption = 'small' | 'medium' | 'large';

export interface AppSettings {
  /* 外观 */
  themeMode: ThemeMode;
  /** UI 字号比例（影响整个界面） */
  uiScale: ScaleOption;
  /** SQL 编辑器字号 */
  sqlFontSize: ScaleOption;
  /* 动效 */
  /** 界面过渡动画开关（关闭后所有动画/过渡立即完成） */
  animations: boolean;
  /* 历史记录 */
  /** 历史保留天数 */
  historyDays: number;
  /** 每连接最大历史条数 */
  historyMaxPerConn: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  themeMode: 'system',
  uiScale: 'small',
  animations: true,
  sqlFontSize: 'small',
  historyDays: 90,
  historyMaxPerConn: 1000,
};

export const SCALE_FACTOR: Record<ScaleOption, number> = {
  small: 1,
  medium: 1.12,
  large: 1.28,
};

export const SQL_FONT_SIZE: Record<ScaleOption, number> = {
  small: 12.5,
  medium: 14,
  large: 16.5,
};

interface SettingsState {
  settings: AppSettings;
  loaded: boolean;
  set: (patch: Partial<AppSettings>) => void;
  load: () => Promise<void>;
}

export const useSettings = create<SettingsState>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  loaded: false,

  async load() {
    try {
      const saved = await window.dbapi?.uiStateGet<AppSettings>('settings');
      if (saved) {
        let merged: AppSettings = { ...DEFAULT_SETTINGS, ...saved };
        if (!('themeMode' in saved)) {
          // 旧版本主题存在独立的 uiState 'theme' 键，一次性迁移
          const legacy = await window.dbapi?.uiStateGet<ThemeMode>('theme');
          if (legacy) merged = { ...merged, themeMode: legacy };
        }
        set({ settings: merged, loaded: true });
        return;
      }
      // 从未保存过设置：也尝试迁移旧主题键
      const legacy = await window.dbapi?.uiStateGet<ThemeMode>('theme');
      if (legacy) {
        set({ settings: { ...DEFAULT_SETTINGS, themeMode: legacy }, loaded: true });
        return;
      }
    } catch {
      /* 首次运行无设置 */
    }
    set({ loaded: true });
  },

  set(patch) {
    const next = { ...get().settings, ...patch };
    set({ settings: next });
    void window.dbapi?.uiStateSet('settings', next);
  },
}));

/** 应用 UI 字号（整体缩放）到 document */
export function applyUiScale(scale: ScaleOption): void {
  const root = document.documentElement;
  root.style.setProperty('--ui-zoom', String(SCALE_FACTOR[scale]));
}

/** 应用 SQL 字号到 CSS 变量（SqlEditor 主题读取） */
export function applySqlFontSize(scale: ScaleOption): void {
  document.documentElement.style.setProperty('--sql-font-size', `${SQL_FONT_SIZE[scale]}px`);
}
