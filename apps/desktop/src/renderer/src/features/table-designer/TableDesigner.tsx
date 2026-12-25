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
  const [tab, setTab] = useState<'columns' | 'indexes'>('columns');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  /** 新建表：表名在 Tab 里输入（表 ref 是入参，不能直接改） */
  const [newName, setNewName] = useState('');
  const invalidate = useSchemaVersion((s) => s.invalidate);

  const nameOk = !isNew || (/^\S+$/.test(newName) && newName.length <= 128);
  const effTable: TableRef = isNew ? { ...table, table: newName.trim() } : table;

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
        // 探测方言：新建表尚无名字，用占位名调 getDef（只取 dialect，表不存在也返回）
        const info = await rpc('table.getDef', {
          connId,
          table: { ...table, table: table.table || '__dbstudio_new__' },
        }).catch(() => null);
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
    // effTable 仅新建时随 newName 变；此处只在挂载/切换时加载
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  /* ---------------- 索引编辑 ---------------- */
  const visibleIndexes = (after?.indexes ?? []).filter((ix) => !ix.primary);
  const updateIdx = (ix: { name: string }, patch: Partial<{ name: string; columns: string[]; unique: boolean }>) => {
    setAfter((d) =>
      d
        ? {
            ...d,
            indexes: (d.indexes ?? []).map((x) => (x.name === ix.name ? { ...x, ...patch } : x)),
          }
        : d
    );
  };
  const addIdx = () => {
    setAfter((d) => {
      if (!d) return d;
      const n = (d.indexes ?? []).filter((i) => !i.primary).length + 1;
      return {
        ...d,
        indexes: [
          ...(d.indexes ?? []),
          {
            name: `ix_${d.columns[0]?.name ?? 'col'}_${n}`,
            columns: d.columns[0] ? [d.columns[0].name] : [],
            unique: false,
            primary: false,
          },
        ],
      };
    });
  };
  const removeIdx = (name: string) => {
    setAfter((d) =>
      d ? { ...d, indexes: (d.indexes ?? []).filter((x) => x.name !== name) } : d
    );
  };

  const catalog: TypeEntry[] = typeCatalog(dialect);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 工具栏 */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
        <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} /> 刷新
        </Button>
        {isNew && (
          <label className="flex items-center gap-1.5 text-2xs text-fg-muted">
            表名
            <input
              className="input h-7 w-48 px-2 text-xs"
              placeholder="如 users（不能含空格）"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </label>
        )}
        <Button variant="ghost" size="sm" onClick={addCol} disabled={!after}>
          <Plus size={12} /> 添加列
        </Button>
        <Button
          size="sm"
          onClick={() => setShowPreview(true)}
          disabled={!dirty || !after || !nameOk}
          title={!nameOk ? '请先输入合法表名' : undefined}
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
            {after
              ? ` · ${after.columns.length} 列 · ${(after.indexes ?? []).filter((i) => !i.primary).length} 索引`
              : ''}
          </span>
        </div>
      </div>

      {notice?.kind === 'err' && (
        <div className="border-b border-danger/30 bg-danger/5 px-3 py-1.5 text-2xs text-danger">{notice.text}</div>
      )}

      {/* 表注释 */}
      {after && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5">
          <span className="shrink-0 text-2xs text-fg-muted">表注释</span>
          <input
            className="input h-7 min-w-0 flex-1 px-2 text-xs"
            placeholder="表的说明（可选，存入 MS_Description / table_comment）"
            value={after.comment ?? ''}
            onChange={(e) => setAfter({ ...after, comment: e.target.value || undefined })}
          />
        </div>
      )}

      {/* 页签：列 / 索引 */}
      {after && (
        <div className="flex shrink-0 items-center gap-1 border-b border-border px-3 pt-1.5">
          {(
            [
              ['columns', '列'],
              ['indexes', '索引'],
            ] as [('columns' | 'indexes'), string][]
          ).map(([k, label]) => (
            <button
              key={k}
              className={cn(
                'rounded-t-md border border-b-0 px-3 py-1 text-xs transition-colors',
                tab === k
                  ? 'border-border bg-surface font-medium text-fg'
                  : 'border-transparent text-fg-muted hover:text-fg'
              )}
              onClick={() => setTab(k)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {error ? (
          <div className="flex h-full items-center justify-center text-xs text-danger">{error}</div>
        ) : loading || !after ? (
          <div className="flex h-full items-center justify-center text-fg-subtle">
            <Loader2 size={16} className="animate-spin" />
          </div>
        ) : tab === 'indexes' ? (
          <div className="px-3 py-2">
            <div className="mb-1 flex items-center gap-2">
              <span className="text-xs font-medium text-fg">索引</span>
              <button
                className="flex items-center gap-1 rounded border border-dashed border-border px-2 py-0.5 text-2xs text-accent hover:bg-surface-2"
                onClick={addIdx}
              >
                <Plus size={11} /> 添加索引
              </button>
              <span className="text-2xs text-fg-subtle">主键索引由「主键」列管理，此处仅维护普通索引</span>
            </div>
            <table className="w-full text-xs">
              <thead className="text-2xs text-fg-muted">
                <tr className="border-b border-border">
                  <th className="w-[220px] px-2 py-1 text-left">索引名</th>
                  <th className="w-[70px] px-2 py-1 text-center">唯一</th>
                  <th className="px-2 py-1 text-left">列（逗号分隔，按序）</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {visibleIndexes.map((ix) => (
                  <tr key={ix.name} className="border-b border-border/50 hover:bg-surface-2/40">
                    <td className="px-2 py-1">
                      <input
                        className="input h-6 px-1.5 text-xs"
                        value={ix.name}
                        onChange={(e) => updateIdx(ix, { name: e.target.value })}
                      />
                    </td>
                    <td className="px-2 py-1 text-center">
                      <input
                        type="checkbox"
                        className="accent-accent"
                        checked={ix.unique}
                        onChange={(e) => updateIdx(ix, { unique: e.target.checked })}
                      />
                    </td>
                    <td className="px-2 py-1">
                      <input
                        className="input h-6 px-1.5 text-xs"
                        value={ix.columns.join(', ')}
                        placeholder="col1, col2"
                        onChange={(e) =>
                          updateIdx(ix, {
                            columns: e.target.value
                              .split(',')
                              .map((c) => c.trim())
                              .filter(Boolean),
                          })
                        }
                      />
                    </td>
                    <td className="px-1 text-center">
                      <button
                        className="rounded p-1 text-danger hover:bg-danger/10"
                        title="删除索引"
                        onClick={() => removeIdx(ix.name)}
                      >
                        <Trash2 size={11} />
                      </button>
                    </td>
                  </tr>
                ))}
                {visibleIndexes.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-2 py-3 text-center text-2xs text-fg-subtle">
                      暂无普通索引，点「添加索引」新建
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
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
                <th className="w-[160px] px-2 py-1.5 text-left">注释</th>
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
                    <td className="px-2 py-1">
                      <input
                        className="input h-6 px-1.5 text-xs"
                        value={c.comment ?? ''}
                        placeholder="字段说明（可选）"
                        onChange={(e) => updateCol(i, { comment: e.target.value || undefined })}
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
        table={effTable}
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

/** 归一化用于脏检查（忽略 undefined 差异；comment 必须参与，否则只改注释不脏） */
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
    comment: d.comment,
    indexes: [...(d.indexes ?? [])]
      .map((ix) => ({ ...ix, columns: [...ix.columns] }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}
