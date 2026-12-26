import { useCallback, useEffect, useMemo, useRef, useState, memo } from 'react';
import {
  Play,
  Square,
  X,
  Loader2,
  CheckCircle2,
  XCircle,
  Info,
  FileDown,
  Table2,
  History,
  Wand2,
  Scissors,
  Copy,
  Database,
  Plus,
  GitBranch,
} from 'lucide-react';
import { Button, cn, ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut } from '@dbstudio/ui-kit';
import type { CellValue, ConnConfig } from '@dbstudio/shared';
import { displayDbType } from '@dbstudio/shared';
import { useWorkspace, type TableRef, type EditorTab } from '@/stores/workspace';
import { useQueryResult } from '@/lib/useQueryResult';
import { rpc, errorMessage } from '@/lib/rpc';
import { readTreeDragPayload, defaultSelectSql, TREE_DRAG_MIME } from '@/lib/dragdrop';
import { isUnconditionalWrite, detectSingleTable } from '@dbstudio/sql-intel';
import { SqlEditor, type EditorCatalog, type SqlEditorHandle } from './SqlEditor';
import { HSplitter } from '@/components/HSplitter';
import { ResultGrid, type CellState } from '@/features/grid/ResultGrid';
import { PlanView } from '@/features/plan/PlanView';
import type { PlanNode } from '@dbstudio/shared';
import { ExportDialog } from '@/features/export/ExportDialog';
import { TableDataTab } from '@/features/table-data/TableDataTab';
import { HistoryDialog } from '@/features/history/HistoryDialog';
import { ChangePreviewDialog } from '@/features/table-data/ChangePreviewDialog';
import { TableDesigner } from '@/features/table-designer/TableDesigner';
import { DefinitionDesigner } from '@/features/table-designer/DefinitionDesigner';
import { RoutineDesigner } from '@/features/table-designer/RoutineDesigner';
import { ErDiagram } from '@/features/er/ErDiagram';

type ResultTab = 'result' | 'message' | 'plan';

const PAGE_SIZE = 500;

export function EditorWorkspace() {
  const { tabs, activeTabId, updateSql } = useWorkspace();
  const active = tabs.find((t) => t.id === activeTabId);

  const { result, meta, batches, rowCount, run, cancel, setActiveSet } = useQueryResult();

  /* ---------------- 结果集就地编辑（单表查询 + 结果含主键） ---------------- */
  const [editCtx, setEditCtx] = useState<{
    connId: string;
    table: TableRef;
    tableCols: Set<string>;
    pkCols: string[];
  } | null>(null);
  const [cellChanges, setCellChanges] = useState<
    Map<string, { original: Record<string, CellValue>; values: Record<string, CellValue>; changed: Set<string> }>
  >(new Map());
  const [showChangePreview, setShowChangePreview] = useState(false);

  /** 流式期间 result/cellChanges 高频变化；回调走 ref 取最新值，保持引用稳定（结果网格 memo 依赖） */
  const resultRef = useRef(result);
  resultRef.current = result;
  const editCtxRef = useRef(editCtx);
  editCtxRef.current = editCtx;
  const cellChangesRef = useRef(cellChanges);
  cellChangesRef.current = cellChanges;

  /** 当前结果集第 rowIdx 行 col 列的原始值（跨批次定位） */
  const cellAt = useCallback((rowIdx: number, col: string): CellValue => {
    const r = resultRef.current;
    const set = r.resultSets[r.activeSet];
    let i = rowIdx;
    for (const b of set?.batches ?? []) {
      if (i < b.rowCount) return (b.data[col] ?? [])[i] ?? null;
      i -= b.rowCount;
    }
    return null;
  }, []);

  // 查询完成 → 尝试识别单表 + 校验主键在结果中 → 开启编辑
  useEffect(() => {
    if (result.status === 'running' || result.status === 'streaming') {
      setEditCtx(null);
      // 流式期间每次 result 变化都会进这里：空 Map 时保持原引用，
      // 否则 cellOverrides 每 chunk 换新对象 → 结果网格 memo 全失效
      setCellChanges((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    if (result.status !== 'done') return;
    const set = result.resultSets[result.activeSet];
    const cols = set?.meta?.columns.map((c) => c.name) ?? [];
    if (result.resultSets.length !== 1 || cols.length === 0 || !active?.connId) {
      setEditCtx(null);
      return;
    }
    const ref = detectSingleTable(active.sql, dialect);
    if (!ref) {
      setEditCtx(null);
      return;
    }
    const table: TableRef = {
      database: ref.database ?? active.database ?? '',
      schema: ref.schema,
      table: ref.table,
    };
    if (!table.database) {
      setEditCtx(null);
      return;
    }
    let alive = true;
    rpc('table.getDef', { connId: active.connId, table })
      .then((res) => {
        if (!alive) return;
        const def = res.def as unknown as { primaryKey?: string[]; columns?: { name: string }[] };
        const pk = def.primaryKey ?? [];
        // 主键必须全部出现在结果列里，否则无法定位行
        if (pk.length === 0 || !pk.every((c) => cols.includes(c))) {
          setEditCtx(null);
          return;
        }
        setEditCtx({
          connId: active.connId!,
          table,
          tableCols: new Set((def.columns ?? []).map((c) => c.name)),
          pkCols: pk,
        });
      })
      .catch(() => {
        if (alive) setEditCtx(null);
      });
    return () => {
      alive = false;
    };
    // 仅在查询结果变化时重新检测（输入 SQL 不重置编辑状态）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  /** 单元格提交 → 变更集（原值做乐观锁）；引用稳定，内部读 ref */
  const commitCell = useCallback(
    (rowIdx: number, col: string, value: string) => {
      const editCtx = editCtxRef.current;
      if (!editCtx || !editCtx.tableCols.has(col)) return; // 计算列等非表列不可写
      const r = resultRef.current;
      const set = r.resultSets[r.activeSet];
      const colNames = set?.meta?.columns.map((c) => c.name) ?? [];
      const pkVals = editCtx.pkCols.map((c) => cellAt(rowIdx, c));
      if (pkVals.some((v) => v === null || v === undefined)) return;
      // 以行号为键：结果固定（新查询会清空变更），显示覆盖按行号回写
      const key = String(rowIdx);
      const original: Record<string, CellValue> = {};
      for (const c of colNames) original[c] = cellAt(rowIdx, c);
      const newVal: CellValue = value === 'NULL' || value === '' ? null : value;
      const prevVal = original[col];
      const unchanged =
        (prevVal === null && newVal === null) ||
        (prevVal !== null && newVal !== null && String(prevVal) === String(newVal));
      setCellChanges((prev) => {
        const next = new Map(prev);
        const ex = next.get(key);
        if (unchanged) {
          if (ex) {
            const changed = new Set(ex.changed);
            changed.delete(col);
            if (changed.size === 0) next.delete(key);
            else next.set(key, { ...ex, changed });
          }
          return next;
        }
        const changed = new Set(ex?.changed ?? []);
        changed.add(col);
        next.set(key, {
          original: ex?.original ?? original,
          values: { ...(ex?.values ?? original), [col]: newVal },
          changed,
        });
        return next;
      });
    },
    [cellAt]
  );

  const getCellState = useCallback(
    (rowIdx: number, col: string): CellState => {
      const editCtx = editCtxRef.current;
      if (!editCtx) return 'normal';
      const pkVals = editCtx.pkCols.map((c) => cellAt(rowIdx, c));
      if (pkVals.some((v) => v === null || v === undefined)) return 'normal';
      return cellChangesRef.current.get(String(rowIdx))?.changed.has(col)
        ? 'updated'
        : 'normal';
    },
    [cellAt]
  );

  /** 已改动单元格的显示覆盖：rowIdx:col → 新值（失焦后不回跳） */
  const cellOverrides = useMemo(() => {
    const map: Record<string, CellValue> = {};
    for (const [rowKey, ch] of cellChanges) {
      for (const col of ch.changed) map[`${rowKey}:${col}`] = ch.values[col];
    }
    return map;
  }, [cellChanges]);

  const editorRef = useRef<SqlEditorHandle>(null);
  // SQL 编辑器高度（拖拽调整与结果区的占比；持久化）
  const [editorH, setEditorH] = useState(() =>
    Math.max(160, Math.round((window.innerHeight - 240) * 0.5))
  );
  const editorHRef = useRef(editorH);
  useEffect(() => {
    void window.dbapi
      ?.uiStateGet<{ h?: number }>('editorSplit')
      .then((v) => {
        if (v?.h) {
          setEditorH(v.h);
          editorHRef.current = v.h;
        }
      })
      .catch(() => undefined);
  }, []);
  const dragEditor = useCallback((dy: number) => {
    const n = Math.min(Math.max(editorHRef.current + dy, 120), window.innerHeight - 280);
    editorHRef.current = n;
    setEditorH(n);
  }, []);
  const persistEditor = useCallback(() => {
    void window.dbapi?.uiStateSet('editorSplit', { h: editorHRef.current });
  }, []);
  const [plan, setPlan] = useState<{ nodes: PlanNode[]; dialect: 'mssql' | 'mysql' | 'pg'; durationMs: number } | null>(null);
  const [explaining, setExplaining] = useState(false);
  const [resultTab, setResultTab] = useState<ResultTab>('message');
  const [messages, setMessages] = useState<{ kind: 'info' | 'ok' | 'err'; text: string }[]>([]);
  const [page, setPage] = useState(1);
  const [showExport, setShowExport] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  // 当前连接（供方言与补全用）。
  // 依赖 active.connId：应用启动后新建的连接也要能被找到，
  // 否则 dialect 兜底成 mysql，给 MSSQL 连接生成错误方言的 SQL。
  const [connections, setConnections] = useState<ConnConfig[]>([]);
  const [catalog, setCatalog] = useState<EditorCatalog | undefined>();
  useEffect(() => {
    void rpc('conn.list', undefined).then(setConnections).catch(() => undefined);
  }, [active?.connId]);

  const conn = useMemo(
    () => connections.find((c) => c.id === active?.connId),
    [connections, active?.connId]
  );
  const dialect: 'mysql' | 'mssql' | 'pg' =
    conn?.type === 'mssql' ? 'mssql' : conn?.type === 'pg' ? 'pg' : 'mysql';
  const setTabDatabase = useWorkspace((s) => s.setTabDatabase);
  const setTabConn = useWorkspace((s) => s.setTabConn);
  const [dbList, setDbList] = useState<string[]>([]);

  // 库下拉：拉当前连接的库列表
  useEffect(() => {
    if (!active?.connId) {
      setDbList([]);
      return;
    }
    let alive = true;
    rpc('meta.databases', { connId: active.connId })
      .then((dbs) => {
        if (alive) setDbList(dbs.map((d) => d.name));
      })
      .catch(() => {
        if (alive) setDbList([]);
      });
    return () => {
      alive = false;
    };
  }, [active?.connId]);

  // 补全目录：跟随当前 Tab 选中的库（不是字母序第一个库）
  useEffect(() => {
    if (!active?.connId) return;
    let alive = true;
    (async () => {
      try {
        let db = active.database;
        if (!db) {
          const dbs = await rpc('meta.databases', { connId: active.connId! });
          db = dbs[0]?.name;
        }
        if (!db) return;
        const objs = await rpc('meta.objects', {
          connId: active.connId!,
          schema: db,
          kind: 'table',
        });
        // 批量取列（最多 200 张表），让 table. 后面能补全字段
        const names = objs.slice(0, 200).map((o) => o.name);
        const tables: Record<string, string[]> = {};
        for (const n of names) tables[n] = [];
        if (names.length > 0) {
          try {
            const cols = await rpc('meta.tableColumns', {
              connId: active.connId!,
              database: db,
              tables: names,
            });
            for (const entry of cols) {
              tables[entry.table] = entry.columns.map((c) => c.name);
            }
          } catch {
            /* 取列失败只影响字段补全，表名补全仍可用 */
          }
        }
        if (alive) setCatalog({ tables, defaultSchema: db });
      } catch {
        /* 补全目录失败不影响编辑 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [active?.connId, active?.database]);

  // 查询状态变化 → 切到结果/消息标签
  useEffect(() => {
    if (result.status === 'streaming' || result.status === 'done') {
      setResultTab('result');
    } else if (result.status === 'error') {
      setResultTab('message');
    }
  }, [result.status]);

  const execute = useCallback(
    (text: string, kind: 'selection' | 'statement' | 'all', pageNum = 1) => {
      if (!active?.connId) {
        setMessages([{ kind: 'err', text: '当前 Tab 未绑定连接，请先在左侧连接树新建连接' }]);
        setResultTab('message');
        return;
      }
      if (!text.trim()) {
        setMessages([{ kind: 'err', text: 'SQL 为空' }]);
        setResultTab('message');
        return;
      }
      // M3：无 WHERE 的 UPDATE/DELETE 二次确认（防全表误更新）
      if (isUnconditionalWrite(text)) {
        const ok = window.confirm(
          '该语句包含没有 WHERE 子句的 UPDATE / DELETE，可能影响整张表的数据。\n\n确定要执行吗？'
        );
        if (!ok) return;
      }
      setPage(pageNum);
      setMessages([
        { kind: 'info', text: `执行${kind === 'selection' ? '选区' : kind === 'statement' ? '当前语句' : '全部'}…` },
      ]);
      void run(
        active.connId,
        { sql: text, database: active.database, prefetch: PAGE_SIZE },
        { pageSize: PAGE_SIZE, page: pageNum }
      ).then(() => undefined);
    },
    [active?.connId, active?.database, run]
  );

  // 结果落定后写历史
  useEffect(() => {
    if (result.status === 'done' && active?.connId) {
      void window.dbapi.historyAdd({
        connectionId: active.connId,
        sql: active.sql.slice(0, 4000),
        durationMs: result.durationMs ?? undefined,
        rowCount: rowCount,
        success: true,
      });
    }
    if (result.status === 'error' && active?.connId && result.error) {
      void window.dbapi.historyAdd({
        connectionId: active.connId,
        sql: active.sql.slice(0, 4000),
        success: false,
        errorMessage: result.error.message,
      });
    }
  }, [result.status, result.durationMs, rowCount, result.error, active?.connId, active?.sql]);

  const running = result.status === 'running' || result.status === 'streaming';

  /**
   * 树对象拖入右侧（编辑器外）：
   *  - 有查询窗 → 激活并在光标处插入表名
   *  - 没有查询窗 → 新建并带默认查询（绑定连接与库）
   */
  const onWorkspaceDrop = useCallback(
    (e: React.DragEvent) => {
      const payload = readTreeDragPayload(e.dataTransfer);
      if (!payload) return;
      e.preventDefault();

      const st = useWorkspace.getState();
      const queryTab =
        st.tabs.find((t) => t.id === st.activeTabId && t.kind === 'query') ??
        st.tabs.find((t) => t.kind === 'query');

      if (queryTab) {
        if (st.activeTabId !== queryTab.id) st.setActive(queryTab.id);
        // 等 Tab 切换与文档同步完成后再插入
        setTimeout(() => editorRef.current?.insert(payload.name), 60);
        return;
      }

      const targetConn = connections.find((c) => c.id === payload.connId);
      const dialect = targetConn?.type === 'mssql' ? 'mssql' : targetConn?.type === 'pg' ? 'pg' : 'mysql';
      st.openTab({
        title: `查询 ${st.tabs.length + 1}`,
        kind: 'query',
        connId: payload.connId,
        database: payload.database,
        sql: defaultSelectSql(payload, dialect),
      });
    },
    [connections]
  );

  /** 预估执行计划（不执行查询） */
  const explain = useCallback(async () => {
    if (!active?.connId) {
      setMessages([{ kind: 'err', text: '当前 Tab 未绑定连接' }]);
      setResultTab('message');
      return;
    }
    const text = (editorRef.current?.getSelection() || active.sql).trim();
    if (!text) return;
    setExplaining(true);
    setResultTab('plan');
    try {
      const res = await rpc('db.explain', {
        connId: active.connId,
        sql: text,
        database: active.database,
      });
      setPlan(res);
    } catch (e) {
      setPlan(null);
      setMessages([{ kind: 'err', text: errorMessage(e) }]);
      setResultTab('message');
    } finally {
      setExplaining(false);
    }
  }, [active?.connId, active?.database, active?.sql]);

  // SqlEditor 已 memo：这三个回调必须保持引用稳定，否则流式期间 memo 失效
  const onEditorChange = useCallback(
    (v: string) => {
      if (active) updateSql(active.id, v);
    },
    [active?.id, updateSql]
  );
  const onEditorExecute = useCallback(
    (text: string, kind: 'selection' | 'statement' | 'all') => execute(text, kind, 1),
    [execute]
  );
  const onEditorExplain = useCallback(() => void explain(), [explain]);

  return (
    <div
      className="flex min-w-0 flex-1 flex-col"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(TREE_DRAG_MIME)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={onWorkspaceDrop}
    >
      {/* Tab 栏（TabItem memo：流式期间结果状态高频变化不重渲整个 tab 栏） */}
      <div className="flex h-9 shrink-0 items-end gap-0 border-b border-border bg-surface-2 px-1">
        {tabs.map((t) => (
          <TabItem key={t.id} t={t} active={t.id === activeTabId} />
        ))}
      </div>

      {active && active.kind === 'er' && active.database && active.connId ? (
        <ErDiagram
          connId={active.connId}
          database={active.database}
          tables={active.erTables}
        />
      ) : active && active.kind === 'designer' && active.table && active.connId ? (
        active.objectKind === 'function' || active.objectKind === 'procedure' ? (
          <RoutineDesigner
            connId={active.connId}
            table={active.table}
            objectKind={active.objectKind}
            isNew={active.isNew}
            dialect={dialect}
          />
        ) : active.objectKind === 'view' ? (
          <DefinitionDesigner
            connId={active.connId}
            table={active.table}
            objectKind="view"
            dialect={dialect}
          />
        ) : (
          <TableDesigner connId={active.connId} table={active.table} isNew={active.isNew} />
        )
      ) : active && active.kind === 'table' && active.table && active.connId ? (
        <TableDataTab connId={active.connId} table={active.table} dialect={dialect} />
      ) : active ? (
        <>
          {/* 工具栏 */}
          <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
            {/* 连接 / 数据库下拉（SQL 里不需要写 USE） */}
            {active.connId ? (
              <select
                className="h-7 max-w-[200px] rounded-md border border-border bg-surface-2 px-2 text-xs text-fg outline-none hover:border-accent/40"
                title="当前数据库（执行 SQL 时切换会话库）"
                value={active.database ?? ''}
                onChange={(e) => setTabDatabase(active.id, e.target.value || undefined)}
              >
                <option value="">{conn ? `${conn.name} · 默认库` : '默认库'}</option>
                {dbList.map((db) => (
                  <option key={db} value={db}>
                    {db}
                  </option>
                ))}
              </select>
            ) : (
              <select
                className="h-7 max-w-[200px] rounded-md border border-warning/50 bg-warning/5 px-2 text-xs text-warning outline-none"
                title="先选择连接，再执行 SQL"
                value=""
                onChange={(e) => {
                  if (e.target.value) setTabConn(active.id, e.target.value);
                }}
              >
                <option value="">选择连接…</option>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}（{displayDbType(c.type)}）
                  </option>
                ))}
              </select>
            )}

            <Button
              size="sm"
              disabled={running}
              onClick={() => {
                // 工具栏执行 = 全部 SQL；编辑器内 ⌘⏎ 走语句定位
                execute(active.sql, 'all', 1);
              }}
            >
              {running ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
              执行
            </Button>
            {running && (
              <Button variant="secondary" size="sm" onClick={cancel}>
                <Square size={12} /> 取消
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              disabled={!batches.length}
              onClick={() => setShowExport(true)}
            >
              <FileDown size={13} /> 导出
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void explain()}
              disabled={explaining}
              title="预估执行计划（不执行查询）"
            >
              {explaining ? <Loader2 size={13} className="animate-spin" /> : <GitBranch size={13} />}
              解释
            </Button>
            <Button
              variant="ghost"
              size="sm"
              title="查询历史（当前连接）"
              onClick={() => setShowHistory(true)}
            >
              <History size={13} /> 历史
            </Button>

            <kbd className="rounded border border-border bg-surface-2 px-1.5 py-0.5 text-2xs text-fg-subtle">
              ⌘⏎ 当前语句 · ⌘⇧⏎ 全部
            </kbd>
            <span className="text-2xs text-fg-subtle" title="慢查询超过 3 分钟会自动取消，也可随时点「取消」中断">
              慢查询 3 分钟自动取消
            </span>

            <div className="ml-auto flex items-center gap-3 text-2xs text-fg-muted">
              {result.durationMs !== null && <span>{result.durationMs} ms</span>}
              {rowCount > 0 && (
                <span className="flex items-center gap-1">
                  <Table2 size={11} /> {rowCount.toLocaleString()} 行
                </span>
              )}
              {result.status === 'done' && (
                <span className="flex items-center gap-1 text-success">
                  <CheckCircle2 size={11} /> 完成
                </span>
              )}
              {result.status === 'canceled' && (
                <span className="text-warning">已取消</span>
              )}
            </div>
          </div>

          {/* 编辑器（右键菜单） */}
          <div className="flex shrink-0 flex-col overflow-hidden" style={{ height: editorH }}>
            <ContextMenu>
              <ContextMenuTrigger asChild>
                <div className="min-h-0 flex-1">
                  <SqlEditor
                    ref={editorRef}
                    value={active.sql}
                    onChange={onEditorChange}
                    dialect={dialect}
                    catalog={catalog}
                    errorLine={result.error?.position?.line ?? null}
                    onExecute={onEditorExecute}
                    onExplain={onEditorExplain}
                  />
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem
                  onSelect={() => {
                    const sel = editorRef.current?.getSelection() ?? '';
                    execute(sel || active.sql, sel ? 'selection' : 'all', 1);
                  }}
                >
                  <Play size={12} /> 执行{editorRef.current?.getSelection() ? '选区' : '全部'}
                  <ContextMenuShortcut>⌘⏎</ContextMenuShortcut>
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => execute(active.sql, 'all', 1)}>
                  <Play size={12} /> 执行整个脚本
                  <ContextMenuShortcut>⌘⇧⏎</ContextMenuShortcut>
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => editorRef.current?.format()}>
                  <Wand2 size={12} /> 格式化 SQL
                  <ContextMenuShortcut>⌘⇧F</ContextMenuShortcut>
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => editorRef.current?.selectAll()}>
                  <Scissors size={12} /> 全选
                  <ContextMenuShortcut>⌘A</ContextMenuShortcut>
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => {
                    const sel = editorRef.current?.getSelection() ?? '';
                    if (sel) void navigator.clipboard.writeText(sel);
                  }}
                >
                  <Copy size={12} /> 复制选区
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => setShowHistory(true)}>
                  <History size={12} /> 查看历史
                  <ContextMenuShortcut>当前连接</ContextMenuShortcut>
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          </div>

          <HSplitter onDelta={dragEditor} onDragEnd={persistEditor} />

          {/* 结果区 */}
          <div className="flex min-h-0 flex-1 flex-col border-t border-border bg-surface">
            {/* 多结果集子标签 */}
            {result.resultSets.length > 1 && (
              <div className="flex h-7 shrink-0 items-center gap-1 border-b border-border bg-surface-2/50 px-2">
                {result.resultSets.map((rs, i) => (
                  <button
                    key={i}
                    className={cn(
                      'rounded px-2 py-0.5 text-2xs',
                      result.activeSet === i
                        ? 'bg-accent/10 text-accent'
                        : 'text-fg-muted hover:bg-surface-2'
                    )}
                    onClick={() => setActiveSet(i)}
                  >
                    结果集 {i + 1}
                    <span className="ml-1 opacity-60">{rs.rowCount.toLocaleString()} 行</span>
                  </button>
                ))}
              </div>
            )}
            <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2">
              {(
                [
                  ['result', `结果集${rowCount ? ` (${rowCount.toLocaleString()})` : ''}`],
                  ['message', '消息'],
                  ['plan', '执行计划'],
                ] as [ResultTab, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  className={cn(
                    'rounded px-2.5 py-1 text-xs',
                    resultTab === key
                      ? 'bg-accent/10 text-accent'
                      : 'text-fg-muted hover:bg-surface-2'
                  )}
                  onClick={() => setResultTab(key)}
                >
                  {label}
                </button>
              ))}

              {/* 分页控件 */}
              {result.page !== null && result.status === 'done' && (
                <div className="ml-3 flex items-center gap-1 text-2xs">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-2xs"
                    disabled={page <= 1}
                    onClick={() => {
                      const p = page - 1;
                      setPage(p);
                      execute(active.sql, 'all', p);
                    }}
                  >
                    上一页
                  </Button>
                  <span className="px-1 text-fg-muted">第 {page} 页</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-2xs"
                    disabled={rowCount < PAGE_SIZE}
                    onClick={() => {
                      const p = page + 1;
                      setPage(p);
                      execute(active.sql, 'all', p);
                    }}
                  >
                    下一页
                  </Button>
                  {editCtx && cellChanges.size > 0 && (
                    <Button
                      size="sm"
                      className="h-6 px-2 text-2xs"
                      title="预览并写回结果集中的修改"
                      onClick={() => setShowChangePreview(true)}
                    >
                      应用 ({cellChanges.size})
                    </Button>
                  )}
                </div>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              {resultTab === 'message' ? (
                <div className="h-full space-y-1.5 overflow-auto p-3">
                  {result.status === 'error' && result.error && (
                    <div className="mb-2 rounded border border-danger/30 bg-danger/5 p-2.5">
                      <div className="flex items-start gap-1.5 text-xs text-danger">
                        <XCircle size={12} className="mt-0.5 shrink-0" />
                        <div>
                          <div className="font-medium">{result.error.code}</div>
                          <div className="selectable mt-0.5">{result.error.message}</div>
                          {result.error.detail && (
                            <div className="selectable mt-0.5 text-2xs opacity-80">{result.error.detail}</div>
                          )}
                          {result.error.hint && (
                            <div className="mt-1 text-2xs opacity-80">提示：{result.error.hint}</div>
                          )}
                          {result.error.position && (
                            <div className="mt-1 text-2xs opacity-80">
                              行 {result.error.position.line}，列 {result.error.position.column}
                              （已定位到编辑器）
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                  {messages.length === 0 && result.status === 'idle' ? (
                    <div className="flex items-center gap-1.5 text-xs text-fg-subtle">
                      <Info size={12} /> 点击「执行」或按 ⌘⏎ 运行 SQL
                    </div>
                  ) : (
                    messages.map((m, i) => (
                      <div
                        key={i}
                        className={cn(
                          'flex items-start gap-1.5 text-xs',
                          m.kind === 'ok' && 'text-success',
                          m.kind === 'err' && 'text-danger',
                          m.kind === 'info' && 'text-fg-muted'
                        )}
                      >
                        {m.kind === 'ok' && <CheckCircle2 size={12} className="mt-0.5 shrink-0" />}
                        {m.kind === 'err' && <XCircle size={12} className="mt-0.5 shrink-0" />}
                        {m.kind === 'info' && <Info size={12} className="mt-0.5 shrink-0" />}
                        <span>{m.text}</span>
                      </div>
                    ))
                  )}
                  {result.status === 'done' && (
                    <div className="text-2xs text-fg-subtle">
                      分页策略：{meta?.pagingStrategy ?? 'stream-all'}
                      {result.unstableOrder ? ' · 顺序不稳定（无 ORDER BY）' : ''}
                    </div>
                  )}
                </div>
              ) : resultTab === 'plan' ? (
                explaining ? (
                  <div className="flex h-full items-center justify-center gap-2 text-xs text-fg-subtle">
                    <Loader2 size={14} className="animate-spin" /> 正在解析执行计划…
                  </div>
                ) : (
                  <PlanView
                    nodes={plan?.nodes ?? []}
                    dialect={plan?.dialect ?? dialect}
                    durationMs={plan?.durationMs}
                  />
                )
              ) : meta || batches.length > 0 ? (
                <ResultGrid
                  columns={meta?.columns ?? []}
                  batches={batches}
                  unstableOrder={result.unstableOrder}
                  editable={!!editCtx}
                  cellOverrides={cellOverrides}
                  getCellState={getCellState}
                  onCommitCell={commitCell}
                  onExport={() => setShowExport(true)}
                />
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-fg-subtle">
                  {running ? '查询中…' : '执行查询后结果会显示在这里'}
                </div>
              )}
            </div>
          </div>

          {editCtx && (
            <ChangePreviewDialog
              open={showChangePreview}
              onClose={() => setShowChangePreview(false)}
              connId={editCtx.connId}
              table={editCtx.table}
              changes={[...cellChanges.values()].map((c) => ({ ...c, kind: 'existing' as const }))}
              deleted={[]}
              pkCols={editCtx.pkCols}
              colNames={meta?.columns.map((c) => c.name) ?? []}
              onApplied={(msg) => {
                setShowChangePreview(false);
                setCellChanges(new Map());
                setMessages((m) => [...m, { kind: 'ok', text: msg }]);
                // 写回后重跑当前页，刷新结果
                execute(active?.sql ?? '', 'all', result.page ?? 1);
              }}
              onError={(msg) => {
                setShowChangePreview(false);
                setMessages((m) => [...m, { kind: 'err', text: msg }]);
              }}
            />
          )}

          <HistoryDialog
            open={showHistory}
            onClose={() => setShowHistory(false)}
            connId={active.connId}
            onOpenSql={(sql) => updateSql(active.id, sql)}
          />
          <ExportDialog
            open={showExport}
            onClose={() => setShowExport(false)}
            columns={meta?.columns ?? []}
            batches={batches}
          />
        </>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-5 text-fg-muted">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-2">
            <Database size={26} className="text-fg-subtle" />
          </div>
          <div className="text-center">
            <p className="text-sm font-medium text-fg">开始使用 dbstudio</p>
            <p className="mt-1 text-xs text-fg-subtle">
              还没有打开任何查询窗口
            </p>
          </div>

          <div className="grid grid-cols-2 gap-x-8 gap-y-2 text-xs">
            <div className="flex items-start gap-2">
              <kbd className="mt-0.5 rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-2xs text-fg-subtle">1</kbd>
              <span>
                左侧<span className="text-fg">新建连接</span>
                <span className="block text-2xs text-fg-subtle">连接 SQL Server / MySQL</span>
              </span>
            </div>
            <div className="flex items-start gap-2">
              <kbd className="mt-0.5 rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-2xs text-fg-subtle">2</kbd>
              <span>
                右键库 → <span className="text-fg">新建查询</span>
                <span className="block text-2xs text-fg-subtle">或双击表直接看数据</span>
              </span>
            </div>
            <div className="flex items-start gap-2">
              <kbd className="mt-0.5 rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-2xs text-fg-subtle">⌘K</kbd>
              <span>
                命令面板
                <span className="block text-2xs text-fg-subtle">搜索命令 / 历史 / 收藏</span>
              </span>
            </div>
            <div className="flex items-start gap-2">
              <kbd className="mt-0.5 rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-2xs text-fg-subtle">⌘⏎</kbd>
              <span>
                执行 SQL
                <span className="block text-2xs text-fg-subtle">工具栏左侧选择数据库</span>
              </span>
            </div>
          </div>

          <Button
            size="sm"
            onClick={() =>
              useWorkspace.getState().openTab({
                title: `查询 ${tabs.length + 1}`,
                kind: 'query',
                sql: 'SELECT 1;\n',
              })
            }
          >
            <Plus size={13} /> 新建查询
          </Button>
        </div>
      )}
    </div>
  );
}

/** Tab 栏单个页签（memo：t 引用不变且 active 不变则跳过重渲） */
const TabItem = memo(function TabItem({ t, active }: { t: EditorTab; active: boolean }) {
  // 回调内走 getState()，不依赖外部渲染作用域 → 引用恒定，memo 才有效
  const select = () => useWorkspace.getState().setActive(t.id);
  const close = (e: React.MouseEvent) => {
    e.stopPropagation();
    useWorkspace.getState().closeTab(t.id);
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          className={cn(
            'anim-pop-in group flex h-8 max-w-[200px] cursor-default items-center gap-1.5 rounded-t-md border border-b-0 px-3 text-xs',
            active
              ? 'border-border bg-surface text-fg'
              : 'border-transparent text-fg-muted hover:text-fg'
          )}
          onClick={select}
        >
          <span className="truncate">
            {t.title}
            {t.dirty && <span className="ml-1 text-accent">•</span>}
          </span>
          <button
            className="ml-1 rounded p-0.5 opacity-0 transition-opacity hover:bg-surface-3 group-hover:opacity-100"
            onClick={close}
          >
            <X size={11} />
          </button>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem
          onSelect={() => useWorkspace.getState().closeTab(t.id)}
        >
          <X size={12} /> 关闭
          <ContextMenuShortcut>⌘W</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            const st = useWorkspace.getState();
            st.tabs.filter((o) => o.id !== t.id).forEach((o) => st.closeTab(o.id));
          }}
        >
          关闭其他
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            const st = useWorkspace.getState();
            st.tabs.forEach((o) => st.closeTab(o.id));
          }}
        >
          关闭全部
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() => {
            void navigator.clipboard.writeText(t.sql);
          }}
        >
          <Copy size={12} /> 复制 SQL
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
});
