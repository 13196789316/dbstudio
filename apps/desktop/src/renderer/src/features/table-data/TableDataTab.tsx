/**
 * 表数据浏览 + 内联编辑（spec §12）
 * 双击树节点打开；分页拉取；改动进变更集；「应用」→ SQL 预览 → 事务提交。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  RefreshCw,
  Plus,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Loader2,
  Undo2,
  Filter as FilterIcon,
  ArrowUpDown,
  RotateCcw,
} from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import { Collapse } from '@/components/Collapse';
import type { CellValue, ColumnInfo, ResultSetMeta, RowBatch } from '@dbstudio/shared';
import { rpc, errorMessage } from '@/lib/rpc';
import { ResultGrid, type CellState, type RowState } from '@/features/grid/ResultGrid';
import { useWorkspace, type TableRef } from '@/stores/workspace';
import { ChangePreviewDialog } from './ChangePreviewDialog';
import { FilterBar } from './FilterBar';
import { SortBar, type SortCondition } from './SortBar';
import type { FilterCondition } from '@dbstudio/sql-intel';

interface Props {
  connId: string;
  table: TableRef;
  dialect: 'mssql' | 'mysql' | 'pg';
}

type RowKey = string;

interface TrackedRow {
  /** 原始行值（PK + 全列），用于乐观锁 */
  original: Record<string, CellValue>;
  values: Record<string, CellValue>;
  changed: Set<string>;
  kind: 'existing' | 'inserted';
}

const PAGE_SIZE = 200;

export function TableDataTab({ connId, table, dialect }: Props) {
  const [columns, setColumns] = useState<ColumnInfo[]>([]);
  const [meta, setMeta] = useState<ResultSetMeta | null>(null);
  const [rows, setRows] = useState<CellValue[][]>([]); // 行主序，便于编辑
  const [colNames, setColNames] = useState<string[]>([]);
  const [tableComment, setTableComment] = useState<string | undefined>(undefined);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showFilterBar, setShowFilterBar] = useState(false);
  const [filterConds, setFilterConds] = useState<FilterCondition[]>([]);
  const [filterExtra, setFilterExtra] = useState('');
  const [appliedFilter, setAppliedFilter] = useState('');
  const [showSortBar, setShowSortBar] = useState(false);
  const [sortDraft, setSortDraft] = useState<SortCondition[]>([]);
  const [appliedSorts, setAppliedSorts] = useState<SortCondition[]>([]);

  /** 条件行数（按钮角标） */
  const activeCondCount = filterConds.filter((c) => c.field && c.enabled !== false).length;
  const [changes, setChanges] = useState<Map<RowKey, TrackedRow>>(new Map());
  const [deleted, setDeleted] = useState<Map<RowKey, { original: Record<string, CellValue> }>>(new Map());
  const [showPreview, setShowPreview] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err' | 'warn'; text: string } | null>(null);
  const updateSql = useWorkspace((s) => s.updateSql);
  const activeTabId = useWorkspace((s) => s.activeTabId);

  const pkCols = useMemo(
    () => columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
    [columns]
  );
  const editable = pkCols.length > 0;

  const load = useCallback(
    async (p: number, where: string = appliedFilter, sorts: SortCondition[] = appliedSorts) => {
      setLoading(true);
      setError(null);
      try {
        const res = await rpc('table.fetchRows', {
          connId,
          table,
          page: p,
          pageSize: PAGE_SIZE,
          filter: where.trim() || undefined,
          sorts: sorts.length > 0 ? sorts : undefined,
        });
        setColumns(res.columns);
        setMeta(res.meta);
        setColNames(res.batch.columns);
        setTableComment(res.tableComment);
        // 列式 batch → 行主序
        const rowArr: CellValue[][] = [];
        for (let i = 0; i < res.batch.rowCount; i++) {
          rowArr.push(res.batch.columns.map((c) => res.batch.data[c]?.[i] ?? null));
        }
        setRows(rowArr);
        setPage(p);
        setChanges(new Map());
        setDeleted(new Map());
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setLoading(false);
      }
    },
    [connId, table, appliedFilter, appliedSorts]
  );

  useEffect(() => {
    void load(1);
  }, [load]);

  /**
   * 列头快捷排序：降序 → 升序 → 取消。
   * 无论顶部排序条里有几条条件，一律整组覆盖。
   * 只改状态，由 load 依赖变化触发刷新（与筛选同一机制）。
   */
  const onHeaderSort = useCallback((field: string) => {
    const cur =
      appliedSorts.length === 1 && appliedSorts[0].field === field ? appliedSorts[0].dir : null;
    const next: SortCondition[] =
      cur === null
        ? [{ field, dir: 'desc' }]
        : cur === 'desc'
          ? [{ field, dir: 'asc' }]
          : [];
    setSortDraft(next);
    setAppliedSorts(next);
  }, [appliedSorts]);

  /* ---------------- 变更追踪 ---------------- */

  const rowKeyAt = useCallback(
    (rowIdx: number): RowKey | null => {
      if (pkCols.length === 0) return null;
      const row = rows[rowIdx];
      if (!row) return null;
      return pkCols.map((c) => String(row[colNames.indexOf(c)])).join('|');
    },
    [rows, colNames, pkCols]
  );

  const commitCell = useCallback(
    (rowIdx: number, col: string, value: string) => {
      const key = rowKeyAt(rowIdx);
      const colIdx = colNames.indexOf(col);
      if (colIdx < 0) return;

      const prev = rows[rowIdx];
      const prevVal = prev[colIdx];
      // NULL 表示：输入 NULL 字面量即置空
      const newVal: CellValue =
        value === 'NULL' || value === '' ? null : value;

      // 无实际改动 → 不进变更集（双击打开编辑又原样确认的情况）
      const unchanged =
        (prevVal === null && newVal === null) ||
        (prevVal !== null && newVal !== null && String(prevVal) === String(newVal));
      if (unchanged) {
        // 若此前该列有改动而现在改回原值 → 从变更集里撤掉该列
        setChanges((m) => {
          const existing = key !== null ? m.get(key) : undefined;
          if (!existing || existing.kind === 'inserted' || !existing.changed.has(col)) return m;
          const next = new Map(m);
          const changed = new Set(existing.changed);
          changed.delete(col);
          if (changed.size === 0) next.delete(key!);
          else next.set(key!, { ...existing, changed });
          return next;
        });
        return;
      }

      // inserted 行：直接改 values
      if (key !== null && changes.get(key)?.kind === 'inserted') {
        setChanges((m) => {
          const next = new Map(m);
          const t = next.get(key)!;
          next.set(key, { ...t, values: { ...t.values, [col]: newVal } });
          return next;
        });
        return;
      }

      if (key === null) return;
      const original: Record<string, CellValue> = {};
      const values: Record<string, CellValue> = {};
      colNames.forEach((c, k) => {
        original[c] = prev[k];
        values[c] = prev[k];
      });
      values[col] = newVal;

      setChanges((m) => {
        const next = new Map(m);
        const existing = next.get(key);
        const changed = existing ? new Set(existing.changed) : new Set<string>();
        changed.add(col);
        next.set(key, {
          original: existing?.original ?? original,
          values,
          changed,
          kind: 'existing',
        });
        return next;
      });
      // 本地行同步显示
      setRows((rs) => {
        const copy = [...rs];
        const r = [...copy[rowIdx]];
        r[colIdx] = newVal;
        copy[rowIdx] = r;
        return copy;
      });
      if (activeTabId) updateSql(activeTabId, ''); // 标记 tab dirty
    },
    [rowKeyAt, rows, colNames, changes, activeTabId, updateSql]
  );

  const markDelete = useCallback(
    (rowIdx: number) => {
      const key = rowKeyAt(rowIdx);
      if (key === null) return;
      const row = rows[rowIdx];
      const original: Record<string, CellValue> = {};
      colNames.forEach((c, k) => (original[c] = row[k]));
      setDeleted((m) => new Map(m).set(key, { original }));
      // 撤销该行的改动
      setChanges((m) => {
        const next = new Map(m);
        next.delete(key);
        return next;
      });
    },
    [rowKeyAt, rows, colNames]
  );

  const addRow = useCallback(() => {
    const key = `__new__${Date.now().toString(36)}`;
    const values: Record<string, CellValue> = {};
    for (const c of colNames) values[c] = null;
    setChanges((m) => {
      const next = new Map(m);
      next.set(key, { original: {}, values, changed: new Set(), kind: 'inserted' });
      return next;
    });
  }, [colNames]);

  const discardAll = useCallback(() => {
    setChanges(new Map());
    setDeleted(new Map());
    void load(page);
  }, [load, page]);

  /* ---------------- 状态查询（给网格） ---------------- */

  const keyList = useMemo(() => rows.map((_, i) => rowKeyAt(i)), [rows, rowKeyAt]);

  const getCellState = useCallback(
    (rowIdx: number, col: string): CellState => {
      const key = keyList[rowIdx];
      if (!key) return 'normal';
      const t = changes.get(key);
      if (!t) return 'normal';
      return t.kind === 'inserted' ? 'inserted' : t.changed.has(col) ? 'updated' : 'normal';
    },
    [keyList, changes]
  );

  const getRowState = useCallback(
    (rowIdx: number): RowState => {
      const key = keyList[rowIdx];
      if (!key) return 'normal';
      if (deleted.has(key)) return 'deleted';
      const t = changes.get(key);
      return t?.kind === 'inserted' ? 'inserted' : 'normal';
    },
    [keyList, deleted, changes]
  );

  /* ---------------- 合并行（含新增行） ---------------- */

  const allRows: RowBatch = useMemo(() => {
    const inserted = [...changes.values()].filter((c) => c.kind === 'inserted');
    const data: Record<string, CellValue[]> = {};
    for (const c of colNames) data[c] = rows.map((r) => r[colNames.indexOf(c)]);
    for (const ins of inserted) {
      for (const c of colNames) data[c].push(ins.values[c] ?? null);
    }
    return {
      columns: colNames,
      data,
      offset: 0,
      rowCount: rows.length + inserted.length,
    };
  }, [rows, colNames, changes]);

  const insertedCount = useMemo(
    () => [...changes.values()].filter((c) => c.kind === 'inserted').length,
    [changes]
  );
  const updatedCount = useMemo(
    () => [...changes.values()].filter((c) => c.kind === 'existing').length,
    [changes]
  );

  /** 列注释（列头下方灰字） */
  const columnComments = useMemo(() => {
    const m: Record<string, string> = {};
    for (const c of columns) if (c.comment) m[c.name] = c.comment;
    return m;
  }, [columns]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 工具栏 */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
        <Button variant="secondary" size="sm" onClick={() => void load(page)} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} /> 刷新
        </Button>

        {/* 筛选条件条：开关 */}
        <Button
          variant={showFilterBar ? 'secondary' : 'ghost'}
          size="sm"
          title="显示/隐藏筛选条件条"
          onClick={() => setShowFilterBar((v) => !v)}
        >
          <FilterIcon size={12} /> 筛选{activeCondCount > 0 ? ` (${activeCondCount})` : ''}
        </Button>
        {appliedFilter && (
          <Button
            variant="ghost"
            size="sm"
            title="清除筛选"
            onClick={() => {
              setFilterConds([]);
              setFilterExtra('');
              setAppliedFilter('');
              void load(1, '');
            }}
          >
            <RotateCcw size={11} /> 清除
          </Button>
        )}

        {/* 排序条件条：开关 */}
        <Button
          variant={showSortBar ? 'secondary' : 'ghost'}
          size="sm"
          title="显示/隐藏排序条件条"
          onClick={() => setShowSortBar((v) => !v)}
        >
          <ArrowUpDown size={12} /> 排序
          {appliedSorts.length > 0 ? ` (${appliedSorts.length})` : ''}
        </Button>
        {editable ? (
          <>
            <Button variant="ghost" size="sm" onClick={addRow}>
              <Plus size={12} /> 添加行
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                const key = [...deleted.keys()][0];
                if (key) {
                  setDeleted((m) => {
                    const n = new Map(m);
                    n.delete(key);
                    return n;
                  });
                }
              }}
              disabled={deleted.size === 0}
            >
              <Undo2 size={12} /> 撤销删除
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={discardAll}
              disabled={changes.size === 0 && deleted.size === 0}
            >
              <Undo2 size={12} /> 放弃全部
            </Button>
            <Button
              size="sm"
              onClick={() => setShowPreview(true)}
              disabled={changes.size === 0 && deleted.size === 0}
            >
              <CheckCircle2 size={12} /> 应用
              {(updatedCount > 0 || insertedCount > 0 || deleted.size > 0) &&
                ` (${updatedCount + insertedCount + deleted.size})`}
            </Button>
          </>
        ) : (
          <span className="flex items-center gap-1 text-2xs text-warning">
            <AlertTriangle size={11} /> 该表无主键，只读（无法安全定位行）
          </span>
        )}

        <div className="ml-auto flex items-center gap-2 text-2xs text-fg-muted">
          {notice && (
            <span
              className={cn(
                notice.kind === 'ok' && 'text-success',
                notice.kind === 'err' && 'text-danger',
                notice.kind === 'warn' && 'text-warning'
              )}
            >
              {notice.text}
            </span>
          )}
          {loading ? (
            <Loader2 size={11} className="animate-spin" />
          ) : (
            <>
              <span>第 {page} 页 · {rows.length} 行</span>
              <Button
                variant="outline"
                size="sm"
                className="h-6 px-2 text-2xs"
                disabled={page <= 1}
                onClick={() => void load(page - 1)}
              >
                上一页
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-6 px-2 text-2xs"
                disabled={rows.length < PAGE_SIZE}
                onClick={() => void load(page + 1)}
              >
                下一页
              </Button>
            </>
          )}
        </div>
      </div>

      {/* 内联筛选条件条（不遮挡数据，方便从网格复制值粘入） */}
      <Collapse open={showFilterBar}>
        <FilterBar
          columns={columns.map((c) => ({ name: c.name, rawType: c.rawType }))}
          dialect={dialect}
          conds={filterConds}
          extra={filterExtra}
          onChange={(conds, extra) => {
            setFilterConds(conds);
            setFilterExtra(extra);
          }}
          onApply={(where) => {
            setAppliedFilter(where);
            void load(1, where);
          }}
          onClear={() => {
            setFilterConds([]);
            setFilterExtra('');
            setAppliedFilter('');
            void load(1, '');
          }}
        />
      </Collapse>

      {/* 内联排序条件条（列头快捷排序会覆盖这里） */}
      <Collapse open={showSortBar}>
        <SortBar
          columns={columns.map((c) => ({ name: c.name }))}
          sorts={sortDraft}
          onChange={setSortDraft}
          onApply={() => {
            setAppliedSorts(sortDraft);
            void load(1, appliedFilter, sortDraft);
          }}
          onClear={() => {
            setSortDraft([]);
            setAppliedSorts([]);
            void load(1, appliedFilter, []);
          }}
        />
      </Collapse>

      {/* 提示 */}
      {notice?.kind === 'err' && (
        <div className="anim-slide-in-down border-b border-danger/30 bg-danger/5 px-3 py-1.5 text-2xs text-danger">
          {notice.text}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        {error ? (
          <div className="flex h-full items-center justify-center">
            <div className="flex items-center gap-1.5 text-xs text-danger">
              <XCircle size={13} /> {error}
            </div>
          </div>
        ) : loading && rows.length === 0 ? (
          <div className="flex h-full items-center justify-center text-fg-subtle">
            <Loader2 size={16} className="animate-spin" />
          </div>
        ) : (
          <ResultGrid
            columns={meta?.columns ?? []}
            batches={[allRows]}
            unstableOrder={meta?.unstableOrder}
            editable={editable}
            sorts={appliedSorts}
            onHeaderSort={onHeaderSort}
            tableComment={tableComment}
            columnComments={columnComments}
            getCellState={getCellState}
            getRowState={getRowState}
            onCommitCell={commitCell}
            onDeleteRow={markDelete}
          />
        )}
      </div>

      <ChangePreviewDialog
        open={showPreview}
        onClose={() => setShowPreview(false)}
        connId={connId}
        table={table}
        changes={[...changes.values()]}
        deleted={[...deleted.values()]}
        pkCols={pkCols}
        colNames={colNames}
        onApplied={(msg) => {
          setShowPreview(false);
          setNotice({ kind: 'ok', text: msg });
          void load(page);
        }}
        onError={(msg) => {
          setShowPreview(false);
          setNotice({ kind: 'err', text: msg });
        }}
      />
    </div>
  );
}
