import { Moon, Sun, Command, Settings } from 'lucide-react';
import { Button } from '@dbstudio/ui-kit';
import { useTheme } from '@/stores/theme';
import logo from '../../assets/logo.png';

export function TitleBar({
  onOpenPalette,
  onOpenSettings,
}: {
  onOpenPalette: () => void;
  onOpenSettings: () => void;
}) {
  const { mode, resolved, setMode } = useTheme();

  return (
    <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-surface px-3">
      {/* 品牌 */}
      <div className="flex items-center gap-2">
        <img
          src={logo}
          alt="dbstudio"
          className="h-7 w-7 object-contain"
          draggable={false}
        />
        <span className="text-[13px] font-semibold tracking-tight text-fg">dbstudio</span>
        <span className="rounded bg-surface-2 px-1.5 py-0.5 text-2xs font-medium text-fg-subtle">
          M5
        </span>
      </div>

      {/* 命令面板入口 */}
      <button
        className="mx-auto flex h-7 w-[320px] items-center gap-2 rounded-md border border-border bg-surface-2 px-2.5 text-fg-subtle transition-colors hover:border-accent/40 hover:text-fg-muted"
        onClick={onOpenPalette}
        title="命令面板"
      >
        <Command size={13} />
        <span className="text-xs">命令面板</span>
        <kbd className="ml-auto rounded border border-border bg-surface px-1 text-2xs text-fg-subtle">
          ⌘K
        </kbd>
      </button>

      {/* 设置 */}
      <Button variant="ghost" size="icon" title="设置" onClick={onOpenSettings}>
        <Settings size={15} />
      </Button>

      {/* 主题切换 */}
      <Button
        variant="ghost"
        size="icon"
        title={`主题：${mode === 'system' ? '跟随系统' : mode === 'dark' ? '深色' : '浅色'}`}
        onClick={() => {
          // light → dark → system → light
          const next = mode === 'light' ? 'dark' : mode === 'dark' ? 'system' : 'light';
          setMode(next);
        }}
      >
        {resolved === 'dark' ? <Moon size={15} /> : <Sun size={15} />}
      </Button>
    </header>
  );
}
