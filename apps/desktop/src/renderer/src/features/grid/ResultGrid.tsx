import { useMemo, useRef, useState, useCallback, memo } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Copy, ChevronDown, AlertTriangle, Trash2, FileDown, ArrowUp, ArrowDown } from 'lucide-react';
import {
  cn,
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuLabel,
} from '@dbstudio/ui-kit';
import type { ColumnMeta, RowBatch, CellValue } from '@dbstudio/shared';

const ROW_H = 26;
const ROW_NUM_W = 56;

export type CellState = 'normal' | 'updated' | 'inserted';
export type RowState = 'normal' | 'deleted' | 'inserted';

interface Props {
  columns: ColumnMeta[];
  batches: RowBatch[];
  unstableOrder?: boolean;
  /** 内联编辑（表数据浏览） */
  editable?: boolean;
  /** 当前已应用的排序（列头指示 ▲/▼） */
  sorts?: { field: string; dir: 'asc' | 'desc' }[];
  /** 列头点击：降序 → 升序 → 取消（整组覆盖） */
  onHeaderSort?: (field: string) => void;
  /** 表注释（信息行灰字展示） */
  tableComment?: string;
  /** 列注释（列头下方灰字展示） */
  columnComments?: Record<string, string>;
  /** 单元格显示覆盖（查询结果就地编辑：`${rowIdx}:${col}` → 新值） */
  cellOverrides?: Record<string, CellValue>;
  getCellState?: (rowIdx: number, col: string) => CellState;
  getRowState?: (rowIdx: number) => RowState;
  onCommitCell?: (rowIdx: number, col: string, value: string) => void;
  onDeleteRow?: (rowIdx: number) => void;
  /** 右键菜单里「导出」的回调 */
  onExport?: () => void;
}

function displayCell(v: CellValue | undefined): { text: string; isNull: boolean; risk?: boolean } {
  if (v === null || v === undefined) return { text: 'NULL', isNull: true };
  if (typeof v === 'object' && '$ref' in v) {
    return { text: `⟨blob ${v.size}B⟩`, isNull: false };
  }
  return { text: String(v), isNull: false };
}

/* ---------------- 列头（memo：流式期间不随 chunk 重渲） ---------------- */

interface HeaderProps {
  columns: ColumnMeta[];
  colWidths: Record<string, number>;
  sorts?: { field: string; dir: 'asc' | 'desc' }[];
  onHeaderSort?: (field: string) => void;
  columnComments?: Record<string, string>;
  totalWidth: number;
  colStart: number;
  colEnd: number;
  leftPad: number;
  rightPad: number;
  onResizeStart: (name: string, e: React.MouseEvent) => void;
}

const GridHeader = memo(function GridHeader({
  columns,
  colWidths,
  sorts,
  onHeaderSort,
  columnComments,
  totalWidth,
  colStart,
  colEnd,
  leftPad,
  rightPad,
  onResizeStart,
}: HeaderProps) {
  /** 任一列有注释 → 表头加高一行放灰字注释 */
  const showColComments = columns.some((c) => !!columnComments?.[c.name]);
  const start = Math.max(0, colStart);
  const end = Math.min(columns.length - 1, colEnd);

  return (
    <div
      className="sticky top-0 z-10 flex border-b border-border bg-surface-2"
      style={{ height: showColComments ? 42 : 28, width: totalWidth }}
    >
      <div
        className="sticky left-0 z-10 flex shrink-0 items-center justify-end border-r border-border bg-surface-2 px-2 text-2xs text-fg-subtle"
        style={{ width: ROW_NUM_W }}
      >
        #
      </div>
      {leftPad > 0 && <div className="shrink-0" style={{ width: leftPad }} />}
      {start <= end &&
        columns.slice(start, end + 1).map((c) => {
          const sortDir = sorts?.find((s) => s.field === c.name)?.dir;
          const colComment = columnComments?.[c.name];
          return (
            <div
              key={c.name}
              className={cn(
                'group relative flex shrink-0 flex-col justify-center gap-0.5 border-r border-border px-2 text-xs font-medium text-fg-muted',
                onHeaderSort && 'cursor-pointer hover:bg-surface-3/60'
              )}
              style={{ width: colWidths[c.name] ?? 140 }}
              title={`${c.name} · ${c.rawType ?? c.type}${c.precisionRisk ? ' · 精度可能丢失' : ''}${
                colComment ? ` · ${colComment}` : ''
              }${onHeaderSort ? ' · 点击排序：降序 → 升序 → 取消' : ''}`}
              onClick={(e) => {
                // 拖拽列宽的把手不触发排序
                if ((e.target as HTMLElement).closest('[data-col-resize]')) return;
                onHeaderSort?.(c.name);
              }}
            >
              <div className="flex w-full items-center gap-1">
                <span className="truncate">{c.name}</span>
                {c.primaryKey && <span className="shrink-0 text-2xs text-warning">PK</span>}
                {c.precisionRisk && (
                  <AlertTriangle size={10} className="shrink-0 text-warning" />
                )}
                {sortDir ? (
                  sortDir === 'desc' ? (
                    <ArrowDown size={11} className="ml-auto shrink-0 text-accent" />
                  ) : (
                    <ArrowUp size={11} className="ml-auto shrink-0 text-accent" />
                  )
                ) : (
                  <ChevronDown
                    size={10}
                    className="ml-auto shrink-0 opacity-0 group-hover:opacity-60"
                  />
                )}
              </div>
              {colComment && (
                <span
                  className="w-full truncate text-2xs font-normal text-fg-subtle"
                  title={colComment}
                >
                  {colComment}
                </span>
              )}
              {/* 列宽拖拽 */}
              <div
                data-col-resize=""
                className="absolute right-0 top-0 h-full w-1 cursor-col-resize hover:bg-accent/50"
                onMouseDown={(e) => onResizeStart(c.name, e)}
              />
            </div>
          );
        })}
      {rightPad > 0 && <div className="shrink-0" style={{ width: rightPad }} />}
    </div>
  );
});

/* ---------------- 数据行（memo：流式/滚动/选中只重渲受影响的行） ---------------- */

interface RowProps {
  i: number;
  top: number;
  totalWidth: number;
  columns: ColumnMeta[];
  colWidths: Record<string, number>;
  data: Record<string, CellValue[]>;
  cellOverrides?: Record<string, CellValue>;
  selected: boolean;
  rowState: RowState;
  editable: boolean;
  isEditing: boolean;
  editingCol: string | null;
  editValue: string;
  colStart: number;
  colEnd: number;
  leftPad: number;
  rightPad: number;
  getCellState?: (rowIdx: number, col: string) => CellState;
  onSelect: (i: number) => void;
  onStartEdit: (i: number, col: string, text: string) => void;
  onCommit: (i: number, col: string, value: string) => void;
  onCancelEdit: () => void;
  onCellContextMenu: (i: number, col: string) => void;
  onDeleteRow?: (rowIdx: number) => void;
}

const GridRow = memo(function GridRow({
  i,
  top,
  totalWidth,
  columns,
  colWidths,
  data,
  cellOverrides,
  selected,
  rowState,
  editable,
  isEditing,
  editingCol,
  editValue,
  colStart,
  colEnd,
  leftPad,
  rightPad,
  getCellState,
  onSelect,
  onStartEdit,
  onCommit,
  onCancelEdit,
  onCellContextMenu,
  onDeleteRow,
}: RowProps) {
  const start = Math.max(0, colStart);
  const end = Math.min(columns.length - 1, colEnd);

  return (
    <div
      className={cn(
        'absolute left-0 flex border-b border-border/50 text-xs',
        i % 2 === 1 && 'bg-surface-2/40',
        selected && 'bg-accent/10',
        rowState === 'deleted' && 'bg-danger/10 line-through opacity-60',
        rowState === 'inserted' && 'bg-success/8'
      )}
      style={{ height: ROW_H, top, width: totalWidth }}
      onClick={() => onSelect(i)}
    >
      <div
        className="sticky left-0 z-10 flex shrink-0 items-center justify-end gap-1 border-r border-border bg-surface px-1.5 font-mono text-2xs text-fg-subtle"
        style={{
          width: ROW_NUM_W,
          ...(rowState === 'deleted' ? { textDecoration: 'line-through' } : undefined),
        }}
      >
        {i + 1}
        {editable && onDeleteRow && rowState !== 'deleted' && (
          <button
            className="rounded p-0.5 text-danger opacity-0 hover:bg-danger/10 group-hover/row:opacity-100"
            style={{ opacity: selected ? 1 : undefined }}
            title="删除此行"
            onClick={(e) => {
              e.stopPropagation();
              onDeleteRow(i);
            }}
          >
            <Trash2 size={10} />
          </button>
        )}
      </div>
      {leftPad > 0 && <div className="shrink-0" style={{ width: leftPad }} />}
      {start <= end &&
        columns.slice(start, end + 1).map((c) => {
          const raw = cellOverrides?.[`${i}:${c.name}`] ?? data[c.name]?.[i];
          const cell = displayCell(raw);
          const cellState = getCellState?.(i, c.name) ?? 'normal';
          const cellEditing = isEditing && editingCol === c.name;
          return (
            <div
              key={c.name}
              className={cn(
                'relative flex shrink-0 items-center truncate border-r border-border/40 px-2 selectable',
                cell.isNull && !cellEditing ? 'italic text-fg-subtle' : 'text-fg',
                (c.type === 'int' ||
                  c.type === 'bigint' ||
                  c.type === 'decimal' ||
                  c.type === 'float') &&
                  'justify-end font-mono',
                cellState === 'updated' && 'bg-warning/10',
                cellState === 'inserted' && 'bg-success/10',
                editable && 'cursor-text'
              )}
              style={{ width: colWidths[c.name] ?? 140 }}
              title={cell.text}
              onContextMenu={() => onCellContextMenu(i, c.name)}
              onDoubleClick={() => {
                if (!editable || rowState === 'deleted') return;
                onStartEdit(i, c.name, cell.isNull ? '' : cell.text);
              }}
            >
              {cellEditing ? (
                <input
                  autoFocus
                  className="absolute inset-0 z-10 w-full border-0 bg-surface px-1.5 text-xs text-fg outline-none ring-2 ring-accent"
                  value={editValue}
                  onChange={(e) => {
                    /* editValue 由父级持有：只影响正在编辑的行（memo 比对 isEditing/editValue） */
                    onStartEdit(i, c.name, e.target.value);
                  }}
                  onBlur={() => onCommit(i, c.name, editValue)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      onCommit(i, c.name, editValue);
                    } else if (e.key === 'Escape') {
                      onCancelEdit();
                    }
                    e.stopPropagation();
                  }}
                />
              ) : (
                cell.text
              )}
            </div>
          );
        })}
      {rightPad > 0 && <div className="shrink-0" style={{ width: rightPad }} />}
    </div>
  );
});

/* ---------------- 网格 ---------------- */

export function ResultGrid({
  columns,
  batches,
  unstableOrder,
  editable,
  cellOverrides,
  sorts,
  onHeaderSort,
  tableComment,
  columnComments,
  getCellState,
  getRowState,
  onCommitCell,
  onDeleteRow,
  onExport,
}: Props) {
  const parentRef = useRef<HTMLDivElement>(null);
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const colWidthsRef = useRef(colWidths);
  colWidthsRef.current = colWidths;
  const [selectedRow, setSelectedRow] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState<{ rowIdx: number; col: string } | null>(null);
  const [editValue, setEditValue] = useState('');
  const [ctx, setCtx] = useState<{ rowIdx: number; col: string } | null>(null);

  // 列式合并：所有批次按列拼接，行号 O(1) 取值
  // 增量 append：列结构不变且旧批次仍是新数组前缀时，只合并新增批次——
  // 流式期间每次合帧不再 O(rows×cols) 全量重建（10 万行会卡顿）。
  // StrictMode 双跑安全：第二遍 batchRefs 已含全部批次，循环自然跳过。
  const builtRef = useRef<{
    columns: ColumnMeta[];
    data: Record<string, CellValue[]>;
    rows: number;
    batchRefs: RowBatch[];
  } | null>(null);

  const store = useMemo(() => {
    const built = builtRef.current;
    if (
      built &&
      built.columns === columns &&
      built.batchRefs.length <= batches.length &&
      built.batchRefs.every((b, i) => batches[i] === b)
    ) {
      for (let i = built.batchRefs.length; i < batches.length; i++) {
        const b = batches[i];
        for (const name of b.columns) {
          if (!built.data[name]) built.data[name] = [];
          built.data[name].push(...b.data[name]);
        }
        built.rows += b.rowCount;
        built.batchRefs.push(b);
      }
      return { data: built.data, rows: built.rows };
    }
    const data: Record<string, CellValue[]> = {};
    for (const c of columns) data[c.name] = [];
    let rows = 0;
    for (const b of batches) {
      for (const name of b.columns) {
        if (!data[name]) data[name] = [];
        data[name].push(...b.data[name]);
      }
      rows += b.rowCount;
    }
    builtRef.current = { columns, data, rows, batchRefs: [...batches] };
    return { data, rows };
  }, [columns, batches]);

  const rowVirtualizer = useVirtualizer({
    count: store.rows,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_H,
    overscan: 8,
  });

  /** 列宽前缀和：虚拟列的左右留白与总宽都从这里算 */
  const colOffsets = useMemo(() => {
    const offs = [0];
    for (const c of columns) offs.push(offs[offs.length - 1] + (colWidths[c.name] ?? 140));
    return offs;
  }, [columns, colWidths]);

  const totalWidth = ROW_NUM_W + (colOffsets[columns.length] ?? 0);

  /** 横向列虚拟化：宽表（100+ 列）只渲染视口内的列 ± overscan */
  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: columns.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (idx) => colWidths[columns[idx]?.name] ?? 140,
    overscan: 4,
    initialRect: { width: 1200, height: 800 },
  });

  const hItems = colVirtualizer.getVirtualItems();
  const colStart = hItems.length > 0 ? hItems[0].index : 0;
  const colEnd =
    hItems.length > 0
      ? hItems[hItems.length - 1].index
      : Math.min(columns.length - 1, 15);
  const leftPad = colOffsets[colStart] ?? 0;
  const rightPad =
    Math.max(0, (colOffsets[columns.length] ?? 0) - (colOffsets[colEnd + 1] ?? 0));

  /** 单元格取值：编辑覆盖优先，否则原始批次数据 */
  const cellRaw = (rowIdx: number, col: string): CellValue | undefined =>
    cellOverrides?.[`${rowIdx}:${col}`] ?? store.data[col]?.[rowIdx];

  const copyRow = useCallback(
    (rowIdx: number, withHeader: boolean) => {
      const lines: string[] = [];
      if (withHeader) lines.push(columns.map((c) => c.name).join('\t'));
      lines.push(
        columns.map((c) => displayCell(cellRaw(rowIdx, c.name)).text).join('\t')
      );
      void navigator.clipboard.writeText(lines.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    },
    [columns, store, cellOverrides]
  );

  const copyAll = useCallback(() => {
    const lines: string[] = [columns.map((c) => c.name).join('\t')];
    for (let i = 0; i < store.rows; i++) {
      lines.push(columns.map((c) => displayCell(cellRaw(i, c.name)).text).join('\t'));
    }
    void navigator.clipboard.writeText(lines.join('\n'));
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, [columns, store, cellOverrides]);

  const copyCell = useCallback(
    (rowIdx: number, col: string) => {
      const v = store.data[col]?.[rowIdx];
      void navigator.clipboard.writeText(displayCell(v).text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    },
    [store]
  );

  const onResizeStart = useCallback((name: string, e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = colWidthsRef.current[name] ?? 140;
    const onMove = (ev: MouseEvent) => {
      setColWidths((s) => ({ ...s, [name]: Math.max(60, startW + ev.clientX - startX) }));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  }, []);

  /* GridRow 稳定回调（memo 依赖引用相等） */
  const selectRow = useCallback((i: number) => setSelectedRow(i), []);
  const startEdit = useCallback((i: number, col: string, text: string) => {
    setEditing({ rowIdx: i, col });
    setEditValue(text);
  }, []);
  const commitEdit = useCallback(
    (i: number, col: string, value: string) => {
      onCommitCell?.(i, col, value);
      setEditing(null);
    },
    [onCommitCell]
  );
  const cancelEdit = useCallback(() => setEditing(null), []);
  const cellContextMenu = useCallback((i: number, col: string) => {
    setCtx({ rowIdx: i, col });
    setSelectedRow(i);
  }, []);

  if (columns.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-fg-subtle">
        无结果集
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* 工具条 */}
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border bg-surface-2 px-2 text-2xs text-fg-muted">
        <span>
          {store.rows.toLocaleString()} 行 × {columns.length} 列
        </span>
        {tableComment && (
          <span className="min-w-0 truncate text-fg-subtle" title={tableComment}>
            · {tableComment}
          </span>
        )}
        {unstableOrder && (
          <span className="flex items-center gap-1 text-warning">
            <AlertTriangle size={11} /> 无 ORDER BY，顺序不稳定
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {selectedRow !== null && (
            <button
              className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface-3"
              onClick={() => copyRow(selectedRow, false)}
            >
              <Copy size={10} /> 复制行
            </button>
          )}
          <button
            className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface-3"
            onClick={copyAll}
          >
            <Copy size={10} /> 复制全部 TSV
          </button>
          {copied && <span className="text-success">已复制</span>}
        </div>
      </div>

      {/* 网格（右键菜单） */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div ref={parentRef} className="min-h-0 flex-1 overflow-auto">
            <div style={{ width: totalWidth, minWidth: '100%' }}>
              <GridHeader
                columns={columns}
                colWidths={colWidths}
                sorts={sorts}
                onHeaderSort={onHeaderSort}
                columnComments={columnComments}
                totalWidth={totalWidth}
                colStart={colStart}
                colEnd={colEnd}
                leftPad={leftPad}
                rightPad={rightPad}
                onResizeStart={onResizeStart}
              />

              {/* 虚拟行 */}
              <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
                {rowVirtualizer.getVirtualItems().map((vi) => {
                  const i = vi.index;
                  const rowState = getRowState?.(i) ?? 'normal';
                  return (
                    <GridRow
                      key={i}
                      i={i}
                      top={vi.start}
                      totalWidth={totalWidth}
                      columns={columns}
                      colWidths={colWidths}
                      data={store.data}
                      cellOverrides={cellOverrides}
                      selected={selectedRow === i}
                      rowState={rowState}
                      editable={!!editable}
                      isEditing={editing?.rowIdx === i}
                      editingCol={editing?.rowIdx === i ? editing.col : null}
                      editValue={editing?.rowIdx === i ? editValue : ''}
                      colStart={colStart}
                      colEnd={colEnd}
                      leftPad={leftPad}
                      rightPad={rightPad}
                      getCellState={getCellState}
                      onSelect={selectRow}
                      onStartEdit={startEdit}
                      onCommit={commitEdit}
                      onCancelEdit={cancelEdit}
                      onCellContextMenu={cellContextMenu}
                      onDeleteRow={onDeleteRow}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuLabel>
            行 {ctx ? ctx.rowIdx + 1 : selectedRow !== null ? selectedRow + 1 : '—'} ·{' '}
            {ctx?.col ?? ''}
          </ContextMenuLabel>
          <ContextMenuItem
            disabled={!ctx}
            onSelect={() => ctx && copyCell(ctx.rowIdx, ctx.col)}
          >
            <Copy size={12} /> 复制单元格
          </ContextMenuItem>
          <ContextMenuItem
            disabled={ctx === null && selectedRow === null}
            onSelect={() => {
              const r = ctx?.rowIdx ?? selectedRow;
              if (r !== null && r !== undefined) copyRow(r, false);
            }}
          >
            <Copy size={12} /> 复制整行
            <span className="ml-auto text-2xs text-fg-subtle">TSV</span>
          </ContextMenuItem>
          <ContextMenuItem
            disabled={ctx === null && selectedRow === null}
            onSelect={() => {
              const r = ctx?.rowIdx ?? selectedRow;
              if (r !== null && r !== undefined) copyRow(r, true);
            }}
          >
            <Copy size={12} /> 复制行（带表头）
          </ContextMenuItem>
          <ContextMenuItem onSelect={copyAll}>
            <Copy size={12} /> 复制全部
          </ContextMenuItem>
          {onExport && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={onExport}>
                <FileDown size={12} /> 导出结果…
              </ContextMenuItem>
            </>
          )}
          {editable && onDeleteRow && ctx && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                danger
                onSelect={() => {
                  onDeleteRow(ctx.rowIdx);
                }}
              >
                <Trash2 size={12} /> 标记删除此行
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
    </div>
  );
}
