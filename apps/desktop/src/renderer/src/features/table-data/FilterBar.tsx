/**
 * 内联筛选条件条（对标 Navicat 的 WHERE 栏）
 * 不开弹窗、不挡数据行 —— 方便从下方数据里复制值粘到条件里。
 * 每行：[✓] 字段 ▾ | 运算符 ▾ | 值 | 连接符 ▾ | ×
 */
import { Plus, X, Play, RotateCcw, FileCode2 } from 'lucide-react';
import { Button } from '@dbstudio/ui-kit';
import {
  FILTER_OPS,
  buildWhere,
  type FilterCondition,
  type FilterOp,
} from '@dbstudio/sql-intel';

interface Props {
  columns: { name: string; rawType?: string }[];
  dialect: 'mssql' | 'mysql' | 'pg';
  conds: FilterCondition[];
  extra: string;
  onChange: (conds: FilterCondition[], extra: string) => void;
  onApply: (where: string) => void;
  onClear: () => void;
}

const newCond = (field: string): FilterCondition => ({
  connector: 'AND',
  enabled: true,
  field,
  op: '=',
  value: '',
});

export function FilterBar({ columns, dialect, conds, extra, onChange, onApply, onClear }: Props) {
  const update = (i: number, patch: Partial<FilterCondition>) => {
    onChange(
      conds.map((c, k) => (k === i ? { ...c, ...patch } : c)),
      extra
    );
  };

  const preview = buildWhere(conds, dialect);
  const fullWhere = extra.trim()
    ? preview
      ? `(${preview}) AND (${extra.trim()})`
      : extra.trim()
    : preview;

  return (
    <div className="shrink-0 border-b border-border bg-surface-2/60 px-3 py-1.5">
      {/* 条件行（紧凑、可换行、不遮挡数据） */}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        {conds.map((c, i) => {
          const meta = FILTER_OPS.find((o) => o.key === c.op);
          return (
            <div key={i} className="flex items-center gap-1 rounded border border-border/70 bg-surface px-1.5 py-0.5">
              {/* 启用开关 */}
              <input
                type="checkbox"
                className="h-3 w-3 accent-accent"
                title="启用/禁用该条件"
                checked={c.enabled !== false}
                onChange={(e) => update(i, { enabled: e.target.checked })}
              />

              {/* 字段 */}
              <select
                className="h-6 max-w-[140px] cursor-pointer border-0 bg-transparent text-xs text-fg outline-none hover:bg-surface-2"
                value={c.field}
                title={c.field}
                onChange={(e) => update(i, { field: e.target.value })}
              >
                {columns.map((col) => (
                  <option key={col.name} value={col.name}>
                    {col.name}
                  </option>
                ))}
              </select>

              {/* 运算符 */}
              <select
                className="h-6 cursor-pointer border-0 bg-transparent text-xs text-accent outline-none hover:bg-surface-2"
                value={c.op}
                onChange={(e) => update(i, { op: e.target.value as FilterOp })}
              >
                {FILTER_OPS.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </select>

              {/* 值 */}
              {meta?.needsValue === 0 ? (
                <span className="px-1 text-2xs text-fg-subtle">—</span>
              ) : meta?.needsValue === 2 ? (
                <span className="flex items-center gap-1">
                  <input
                    className="h-6 w-[86px] rounded border border-transparent bg-transparent px-1 text-xs text-fg outline-none focus:border-accent focus:bg-surface"
                    placeholder="起始"
                    value={c.value}
                    onChange={(e) => update(i, { value: e.target.value })}
                    onKeyDown={(e) => e.key === 'Enter' && onApply(buildWhere(conds, dialect))}
                  />
                  <span className="text-2xs text-fg-subtle">~</span>
                  <input
                    className="h-6 w-[86px] rounded border border-transparent bg-transparent px-1 text-xs text-fg outline-none focus:border-accent focus:bg-surface"
                    placeholder="结束"
                    value={c.value2 ?? ''}
                    onChange={(e) => update(i, { value2: e.target.value })}
                    onKeyDown={(e) => e.key === 'Enter' && onApply(buildWhere(conds, dialect))}
                  />
                </span>
              ) : (
                <input
                  className="h-6 min-w-[92px] max-w-[220px] flex-1 rounded border border-transparent bg-transparent px-1 text-xs text-fg outline-none focus:border-accent focus:bg-surface"
                  placeholder={meta?.needsValue === 'list' ? 'a, b, c' : '值'}
                  value={c.value}
                  onChange={(e) => update(i, { value: e.target.value })}
                  onKeyDown={(e) => e.key === 'Enter' && onApply(buildWhere(conds, dialect))}
                />
              )}

              {/* 连接符 */}
              <select
                className="h-6 cursor-pointer border-0 bg-transparent text-2xs text-fg-subtle outline-none hover:bg-surface-2"
                value={c.connector ?? 'AND'}
                onChange={(e) => update(i, { connector: e.target.value as 'AND' | 'OR' })}
                title="与上一条件的连接"
              >
                <option value="AND">and</option>
                <option value="OR">or</option>
              </select>

              <button
                className="rounded p-0.5 text-fg-subtle hover:bg-surface-3 hover:text-danger"
                title="删除条件"
                onClick={() => onChange(conds.filter((_, k) => k !== i), extra)}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}

        {/* 追加 */}
        <button
          className="flex items-center gap-1 rounded border border-dashed border-border px-2 py-1 text-2xs text-accent hover:bg-surface-2"
          onClick={() => onChange([...conds, newCond(columns[0]?.name ?? '')], extra)}
        >
          <Plus size={11} /> 添加条件
        </button>
      </div>

      {/* 附加片段 + 操作 */}
      <div className="mt-1 flex items-center gap-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 rounded border border-border/70 bg-surface px-1.5">
          <FileCode2 size={11} className="shrink-0 text-fg-subtle" />
          <input
            className="h-6 min-w-0 flex-1 border-0 bg-transparent text-2xs text-fg outline-none"
            placeholder="附加 SQL 片段（可选，与上述条件 AND 连接）"
            value={extra}
            onChange={(e) => onChange(conds, e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && onApply(fullWhere)}
          />
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-2xs"
          title="预览生成的 WHERE"
          onClick={() => onApply(fullWhere)}
        >
          <Play size={10} /> 应用
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-2xs"
          onClick={onClear}
        >
          <RotateCcw size={10} /> 清除
        </Button>
      </div>

      {/* 预览 */}
      {fullWhere && (
        <div className="selectable mt-1 truncate font-mono text-2xs text-fg-subtle" title={fullWhere}>
          WHERE {fullWhere}
        </div>
      )}
    </div>
  );
}
