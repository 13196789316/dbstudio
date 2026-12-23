/**
 * 表设计器（spec §13）：可视化编辑列/主键 → diff 生成方言 DDL → 风险确认 → 事务执行。
 */
import { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2, Save, Loader2, AlertTriangle, KeyRound, RefreshCw } from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import { typeCatalog, type ColumnDef, type TableDef, type Dialect, type TypeEntry } from '@dbstudio/sql-intel';
import { rpc, errorMessage } from '@/lib/rpc';
import type { TableRef } from '@/stores/workspace';
import { useSchemaVersion } from '@/stores/schema';
import { DdlPreviewDialog } from './DdlPreviewDialog';

interface Props {
  connId: string;
  table: TableRef;
  /** 新建表模式 */
  isNew?: boolean;
}

export function TableDesigner({ connId, table, isNew }: Props) {
  const [dialect, setDialect] = useState<Dialect>('mssql');
  const [before, setBefore] = useState<TableDef | null>(null);
  const [after, setAfter] = useState<TableDef | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const invalidate = useSchemaVersion((s) => s.invalidate);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (isNew) {
        const empty: TableDef = {
          columns: [
            { name: 'id', type: 'int', nullable: false, autoIncrement: true },
            { name: 'created_at', type: 'datetime', nullable: true, defaultValue: 'GETDATE()' },
          ],
          primaryKey: ['id'],
        };
        setBefore({ columns: [], primaryKey: [] });
        setAfter(empty);
        const info = await rpc('table.getDef', { connId, table }).catch(() => null);
        setDialect((info?.dialect as Dialect) ?? 'mssql');
      } else {
        const res = await rpc('table.getDef', { connId, table });
        const def = res.def as unknown as TableDef;
        setDialect(res.dialect);
        setBefore(structuredClone(def));
        setAfter(structuredClone(def));
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [connId, table, isNew]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = before && after && JSON.stringify(normalize(before)) !== JSON.stringify(normalize(after));

  /* ---------------- 列编辑 ---------------- */

  const updateCol = (idx: number, patch: Partial<ColumnDef>) => {
    setAfter((d) => {
      if (!d) return d;
      const columns = d.columns.map((c, i) => {
        if (i !== idx) return c;
        const next = { ...c, ...patch };
        // 改名记录来源
        if (patch.name && patch.name !== c.name && !c.renamedFrom) {
          next.renamedFrom = c.name;
        }
        return next;
      });
      return { ...d, columns };
    });
  };

  const addCol = () => {
    setAfter((d) =>
      d
        ? {
            ...d,
            columns: [
              ...d.columns,
              {
                name: `new_column_${d.columns.length + 1}`,
                type: dialect === 'mssql' ? 'nvarchar' : 'varchar',
                length: 100,
                nullable: true,
              },
            ],
          }
        : d
    );
  };

  const removeCol = (idx: number) => {
    setAfter((d) => (d ? { ...d, columns: d.columns.filter((_, i) => i !== idx) } : d));
  };

  const togglePk = (name: string) => {
    setAfter((d) => {
      if (!d) return d;
      const has = d.primaryKey.includes(name);
      return {
        ...d,
        primaryKey: has ? d.primaryKey.filter((c) => c !== name) : [...d.primaryKey, name],
      };
    });
  };

  const catalog: TypeEntry[] = typeCatalog(dialect);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 工具栏 */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
        <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} /> 刷新
        </Button>
        <Button variant="ghost" size="sm" onClick={addCol} disabled={!after}>
          <Plus size={12} /> 添加列
        </Button>
        <Button
          size="sm"
          onClick={() => setShowPreview(true)}
          disabled={!dirty || !after}
        >
          <Save size={12} /> 保存
          {dirty ? ' (有改动)' : ''}
        </Button>

        <div className="ml-auto flex items-center gap-2 text-2xs text-fg-muted">
          {notice && (
            <span className={notice.kind === 'ok' ? 'text-success' : 'text-danger'}>{notice.text}</span>
          )}
          <span>
            {isNew ? '新建表' : `${table.schema ? `${table.schema}.` : ''}${table.table}`}
            {after ? ` · ${after.columns.length} 列` : ''}
          </span>
        </div>
      </div>

      {notice?.kind === 'err' && (
        <div className="border-b border-danger/30 bg-danger/5 px-3 py-1.5 text-2xs text-danger">{notice.text}</div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {error ? (
          <div className="flex h-full items-center justify-center text-xs text-danger">{error}</div>
        ) : loading || !after ? (
          <div className="flex h-full items-center justify-center text-fg-subtle">
            <Loader2 size={16} className="animate-spin" />
          </div>
        ) : (
          <table className="w-full text-xs">
            <thead className="sticky top-0 z-10 bg-surface-2 text-2xs text-fg-muted">
              <tr className="border-b border-border">
                <th className="w-8 px-2 py-1.5 text-left">#</th>
                <th className="px-2 py-1.5 text-left">列名</th>
                <th className="w-[150px] px-2 py-1.5 text-left">类型</th>
                <th className="w-[90px] px-2 py-1.5 text-left">长度/精度</th>
                <th className="w-[70px] px-2 py-1.5 text-center">非空</th>
                <th className="w-[70px] px-2 py-1.5 text-center">自增</th>
                <th className="w-[70px] px-2 py-1.5 text-center">主键</th>
                <th className="w-[150px] px-2 py-1.5 text-left">默认值</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody>
              {after.columns.map((c, i) => {
                const entry = catalog.find((t) => t.name === c.type.toLowerCase());
                const isPk = after.primaryKey.includes(c.name);
                return (
                  <tr key={i} className="border-b border-border/50 hover:bg-surface-2/40">
                    <td className="px-2 py-1 font-mono text-2xs text-fg-subtle">{i + 1}</td>
                    <td className="px-2 py-1">
                      <input
                        className={cn(
                          'input h-6 px-1.5 text-xs',
                          c.renamedFrom && 'border-warning/60 bg-warning/5'
                        )}
                        value={c.name}
                        title={c.renamedFrom ? `原名 ${c.renamedFrom}` : undefined}
                        onChange={(e) => updateCol(i, { name: e.target.value })}
                      />
                    </td>
                    <td className="px-2 py-1">
                      <select
                        className="input h-6 px-1 text-xs"
                        value={c.type}
                        onChange={(e) => updateCol(i, { type: e.target.value })}
                      >
                        {['int', 'decimal', 'string', 'date', 'binary', 'other'].map((g) => (
                          <optgroup key={g} label={g}>
                            {catalog
                              .filter((t) => t.group === g)
                              .map((t) => (
                                <option key={t.name} value={t.name}>
                                  {t.name}
                                </option>
                              ))}
                          </optgroup>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-1">
                      {entry?.hasPrecision ? (
                        <div className="flex gap-1">
                          <input
                            className="input h-6 w-10 px-1 text-2xs"
                            type="number"
                            value={c.precision ?? 18}
                            onChange={(e) => updateCol(i, { precision: Number(e.target.value) })}
                          />
                          <input
                            className="input h-6 w-10 px-1 text-2xs"
                            type="number"
                            value={c.scale ?? 0}
                            onChange={(e) => updateCol(i, { scale: Number(e.target.value) })}
                          />
                        </div>
                      ) : entry?.hasLength ? (
                        <input
                          className="input h-6 px-1.5 text-xs"
                          value={String(c.length ?? 255)}
                          onChange={(e) =>
                            updateCol(i, {
                              length: e.target.value === 'max' ? 'max' : Number(e.target.value),
                            })
                          }
                        />
                      ) : (
                        <span className="text-2xs text-fg-subtle">—</span>
                      )}
                    </td>
                    <td className="px-2 py-1 text-center">
                      <input
                        type="checkbox"
                        className="accent-accent"
                        checked={!c.nullable}
                        onChange={(e) => updateCol(i, { nullable: !e.target.checked })}
                      />
                    </td>
                    <td className="px-2 py-1 text-center">
                      <input
                        type="checkbox"
                        className="accent-accent"
                        disabled={!(entry?.canIdentity ?? false)}
                        checked={!!c.autoIncrement}
                        onChange={(e) => updateCol(i, { autoIncrement: e.target.checked })}
                      />
                    </td>
                    <td className="px-2 py-1 text-center">
                      <button
                        className={cn(
                          'rounded p-1 hover:bg-surface-3',
                          isPk ? 'text-warning' : 'text-fg-subtle hover:text-fg'
                        )}
                        title="切换主键"
                        onClick={() => togglePk(c.name)}
                      >
                        <KeyRound size={12} />
                      </button>
                    </td>
                    <td className="px-2 py-1">
                      <input
                        className="input h-6 px-1.5 text-xs"
                        value={c.defaultValue ?? ''}
                        placeholder={c.autoIncrement ? '自增' : '无'}
                        onChange={(e) => updateCol(i, { defaultValue: e.target.value || null })}
                      />
                    </td>
                    <td className="px-1 text-center">
                      <button
                        className="rounded p-1 text-danger hover:bg-danger/10"
                        onClick={() => removeCol(i)}
                        title="删除列"
                      >
                        <Trash2 size={11} />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* 当前结构摘要 */}
      {after && (
        <div className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-surface-2 px-3 text-2xs text-fg-subtle">
          <span>
            主键：{after.primaryKey.length > 0 ? after.primaryKey.join(', ') : '无（表数据将只读）'}
          </span>
          <span className="flex items-center gap-1">
            <AlertTriangle size={10} /> 删除列 / 缩小类型 / 加非空无默认值列会被标记为危险操作
          </span>
        </div>
      )}

      <DdlPreviewDialog
        open={showPreview}
        onClose={() => setShowPreview(false)}
        connId={connId}
        table={table}
        before={before!}
        after={after!}
        isNew={!!isNew}
        dialect={dialect}
        onApplied={(msg) => {
          setShowPreview(false);
          setNotice({ kind: 'ok', text: msg });
          invalidate();
          void load();
        }}
        onError={(msg) => {
          setShowPreview(false);
          setNotice({ kind: 'err', text: msg });
        }}
      />
    </div>
  );
}

/** 归一化用于脏检查（忽略 undefined 差异） */
function normalize(d: TableDef): TableDef {
  return {
    columns: d.columns.map(({ renamedFrom: _r, ...c }) => ({
      ...c,
      length: c.length ?? undefined,
      precision: c.precision ?? undefined,
      scale: c.scale ?? undefined,
      defaultValue: c.defaultValue ?? null,
    })),
    primaryKey: [...d.primaryKey].sort(),
  };
}
