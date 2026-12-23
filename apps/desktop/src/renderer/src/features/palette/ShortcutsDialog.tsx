import { X } from 'lucide-react';
import { Button } from '@dbstudio/ui-kit';

interface Props {
  open: boolean;
  onClose: () => void;
}

const GROUPS: { title: string; items: [string, string][] }[] = [
  {
    title: '全局',
    items: [
      ['⌘K', '命令面板'],
      ['⌘N', '新建查询'],
      ['⌘/', '快捷键帮助'],
      ['⌘B', '显示 / 隐藏侧栏'],
    ],
  },
  {
    title: 'SQL 编辑器',
    items: [
      ['⌘⏎', '执行当前语句（有选区则执行选区）'],
      ['⌘⇧⏎', '执行全部'],
      ['⌘E', '预估执行计划（不执行查询）'],
      ['⌘⇧F', '格式化 SQL'],
      ['⌘S', '收藏当前 SQL'],
    ],
  },
  {
    title: '表数据',
    items: [
      ['双击单元格', '进入编辑'],
      ['⏎', '确认编辑'],
      ['ESC', '取消编辑'],
      ['双击树节点', '打开数据表'],
    ],
  },
];

export function ShortcutsDialog({ open, onClose }: Props) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="w-[520px] rounded-lg border border-border bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-fg">键盘快捷键</h2>
          <Button variant="ghost" size="icon" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>
        <div className="max-h-[60vh] space-y-4 overflow-y-auto px-4 py-4">
          {GROUPS.map((g) => (
            <div key={g.title}>
              <div className="mb-1.5 text-2xs font-medium uppercase tracking-wide text-fg-subtle">
                {g.title}
              </div>
              <div className="space-y-1">
                {g.items.map(([key, desc]) => (
                  <div key={key} className="flex items-center gap-3 text-xs">
                    <kbd className="min-w-[72px] rounded border border-border bg-surface-2 px-1.5 py-0.5 text-center font-mono text-2xs text-fg-muted">
                      {key}
                    </kbd>
                    <span className="text-fg-muted">{desc}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
