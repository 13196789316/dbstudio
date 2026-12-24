/**
 * 内联排序条件条（对标 Navicat 的 ORDER BY 栏）
 * 每行：字段 ▾ | 升序/降序 ▾ | ×；支持多级排序。
 * 列头快捷排序会整组覆盖这里的条件（见 TableDataTab.onHeaderSort）。
 */
import { Plus, X, Play, RotateCcw } from 'lucide-react';
import { Button } from '@dbstudio/ui-kit';

export interface SortCondition {
  field: string;
  dir: 'asc' | 'desc';
}

interface Props {
  columns: { name: string }[];
  sorts: SortCondition[];
  onChange: (sorts: SortCondition[]) => void;
  onApply: () => void;
  onClear: () => void;
}

export function buildOrderBy(sorts: SortCondition[]): string {
  return sorts.map((s) => `${s.field} ${s.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ');
}

export function SortBar({ columns, sorts, onChange, onApply, onClear }: Props) {
  const update = (i: number, patch: Partial<SortCondition>) =>
    onChange(sorts.map((s, k) => (k === i ? { ...s, ...patch } : s)));

  const preview = buildOrderBy(sorts);

  return (
    <div className="shrink-0 border-b border-border bg-surface-2/60 px-3 py-1.5">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        {sorts.map((s, i) => (
          <div key={i} className="flex items-center gap-1 rounded border border-border/70 bg-surface px-1.5 py-0.5">
            {/* 字段 */}
            <select
              className="h-6 max-w-[160px] cursor-pointer border-0 bg-transparent text-xs text-fg outline-none hover:bg-surface-2"
              value={s.field}
              title={s.field}
              onChange={(e) => update(i, { field: e.target.value })}
            >
              {columns.map((col) => (
                <option key={col.name} value={col.name}>
                  {col.name}
                </option>
              ))}
            </select>

            {/* 方向 */}
            <select
              className="h-6 cursor-pointer border-0 bg-transparent text-xs text-accent outline-none hover:bg-surface-2"
              value={s.dir}
              onChange={(e) => update(i, { dir: e.target.value as 'asc' | 'desc' })}
            >
              <option value="asc">升序</option>
              <option value="desc">降序</option>
            </select>

            <button
              className="rounded p-0.5 text-fg-subtle hover:bg-surface-3 hover:text-danger"
              title="删除排序条件"
              onClick={() => onChange(sorts.filter((_, k) => k !== i))}
            >
              <X size={11} />
            </button>
          </div>
        ))}

        {/* 追加 */}
        <button
          className="flex items-center gap-1 rounded border border-dashed border-border px-2 py-1 text-2xs text-accent hover:bg-surface-2"
          onClick={() => onChange([...sorts, { field: columns[0]?.name ?? '', dir: 'asc' }])}
        >
          <Plus size={11} /> 添加排序
        </button>

        <div className="ml-auto flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-2xs"
            title="应用排序"
            onClick={onApply}
          >
            <Play size={10} /> 应用
          </Button>
          <Button variant="ghost" size="sm" className="h-6 px-2 text-2xs" onClick={onClear}>
            <RotateCcw size={10} /> 清除
          </Button>
        </div>
      </div>

      {/* 预览 */}
      {preview && (
        <div className="selectable mt-1 truncate font-mono text-2xs text-fg-subtle" title={preview}>
          ORDER BY {preview}
        </div>
      )}
    </div>
  );
}
