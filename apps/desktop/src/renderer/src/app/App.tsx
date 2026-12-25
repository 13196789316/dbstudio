import { useCallback, useEffect, useState } from 'react';
import { useTheme } from '@/stores/theme';
import { TitleBar } from './layout/TitleBar';
import { StatusBar } from './layout/StatusBar';
import { ConnectionTree } from '@/features/explorer/ConnectionTree';
import { EditorWorkspace } from '@/features/editor/EditorWorkspace';
import { CommandPalette } from '@/features/palette/CommandPalette';
import { ShortcutsDialog } from '@/features/palette/ShortcutsDialog';
import { TransferDialog } from '@/features/transfer/TransferDialog';
import { DdlDrawer } from '@/features/ddl/DdlDrawer';
import { useWorkspace } from '@/stores/workspace';
import { useTransfer } from '@/stores/transfer';
import { useSettings, applyUiScale, applySqlFontSize } from '@/stores/settings';
import { SettingsDialog } from '@/features/settings/SettingsDialog';
import { AppSplash } from '@/components/AppSplash';

export function App() {
  const initTheme = useTheme((s) => s.init);
  const { sidebarWidth, setSidebarWidth, openTab } = useWorkspace();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [splashOpen, setSplashOpen] = useState(true);
  const settings = useSettings((s) => s.settings);
  const loadSettings = useSettings((s) => s.load);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const transferOpen = useTransfer((s) => s.open);
  const transferClose = useTransfer((s) => s.close);
  const transferSrcConn = useTransfer((s) => s.sourceConnId);
  const closeSplash = useCallback(() => setSplashOpen(false), []);
  const transferSrcDb = useTransfer((s) => s.sourceDb);

  useEffect(() => {
    void initTheme();
    void loadSettings();
  }, [initTheme, loadSettings]);

  // 设置实时生效
  useEffect(() => {
    applyUiScale(settings.uiScale);
    applySqlFontSize(settings.sqlFontSize);
    // 动效开关：off 时 CSS 全局降级为即时切换（见 globals.css）
    document.documentElement.dataset.animations = settings.animations ? 'on' : 'off';
  }, [settings.uiScale, settings.sqlFontSize, settings.animations]);

  // 主题同步：settings.themeMode ↔ theme store（设置弹窗改 themeMode 即生效；
  // 标题栏切换主题则回写 settings，两边始终一致）
  useEffect(() => {
    if (useTheme.getState().mode !== settings.themeMode) {
      useTheme.getState().setMode(settings.themeMode);
    }
  }, [settings.themeMode]);

  useEffect(
    () =>
      useTheme.subscribe((s, prev) => {
        if (s.mode !== prev.mode && useSettings.getState().settings.themeMode !== s.mode) {
          useSettings.getState().set({ themeMode: s.mode });
        }
      }),
    []
  );

  // macOS 应用菜单 → 渲染进程（主进程 send，这里订阅）
  const openNewQuery = useCallback(() => {
    openTab({
      title: `查询 ${useWorkspace.getState().tabs.length + 1}`,
      kind: 'query',
      sql: 'SELECT 1;\n',
    });
  }, [openTab]);

  useEffect(() => {
    const offSettings = window.dbapi.onOpenSettings(() => setSettingsOpen(true));
    const offNewQuery = window.dbapi.onNewQuery(openNewQuery);
    return () => {
      offSettings();
      offNewQuery();
    };
  }, [openNewQuery]);

  // 全局快捷键
  const onGlobalKey = useCallback(
    (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        openNewQuery();
      } else if (mod && e.key === '/') {
        e.preventDefault();
        setShortcutsOpen(true);
      } else if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarVisible((v) => !v);
      } else if (mod && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        const st = useWorkspace.getState();
        if (st.activeTabId) st.closeTab(st.activeTabId);
      } else if (e.key === 'Escape') {
        setPaletteOpen(false);
        setShortcutsOpen(false);
      }
    },
    [openTab, openNewQuery]
  );

  useEffect(() => {
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [onGlobalKey]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg">
      <AppSplash open={splashOpen} onDone={closeSplash} />
      <TitleBar onOpenPalette={() => setPaletteOpen(true)} onOpenSettings={() => setSettingsOpen(true)} />
      <div className="flex min-h-0 flex-1">
        {/* 侧栏：连接树 */}
        {sidebarVisible && (
          <div
            className="relative flex shrink-0 flex-col border-r border-border bg-surface"
            style={{ width: sidebarWidth }}
          >
            <ConnectionTree />
            {/* 拖拽调整宽度 */}
            <div
              className="absolute right-0 top-0 h-full w-1 cursor-col-resize hover:bg-accent/40"
              onMouseDown={(e) => {
                e.preventDefault();
                const startX = e.clientX;
                const startW = sidebarWidth;
                const onMove = (ev: MouseEvent) => setSidebarWidth(startW + ev.clientX - startX);
                const onUp = () => {
                  window.removeEventListener('mousemove', onMove);
                  window.removeEventListener('mouseup', onUp);
                  window.removeEventListener('blur', onUp);
                };
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
                window.addEventListener('blur', onUp);
              }}
            />
          </div>
        )}
        {/* 主区：Tab + 编辑器 + 结果 */}
        <EditorWorkspace />
        {/* 右侧 DDL 抽屉 */}
        <DdlDrawer />
      </div>
      <StatusBar />

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onShowShortcuts={() => setShortcutsOpen(true)}
      />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <TransferDialog
        open={transferOpen}
        onClose={transferClose}
        initialSourceConnId={transferSrcConn}
        initialSourceDb={transferSrcDb}
      />
    </div>
  );
}
