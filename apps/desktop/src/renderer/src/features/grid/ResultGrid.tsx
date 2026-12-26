import { useMemo, useRef, useState, useCallback } from 'react';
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
  const [selectedRow, setSelectedRow] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState<{ rowIdx: number; col: string } | null>(null);
  const [editValue, setEditValue] = useState('');
  const [ctx, setCtx] = useState<{ rowIdx: number; col: string } | null>(null);

  // 列式合并：所有批次按列拼接，行号 O(1) 取值
  const store = useMemo(() => {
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
    return { data, rows };
  }, [columns, batches]);

  const rowVirtualizer = useVirtualizer({
    count: store.rows,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_H,
    overscan: 12,
  });

  const totalWidth =
    56 + columns.reduce((sum, c) => sum + (colWidths[c.name] ?? 140), 0);

  /** 单元格取值：编辑覆盖优先，否则原始批次数据 */
  const cellRaw = (rowIdx: number, col: string): CellValue | undefined =>
    cellOverrides?.[`${rowIdx}:${col}`] ?? store.data[col]?.[rowIdx];

  /** 任一列有注释 → 表头加高一行放灰字注释 */
  const showColComments = columns.some((c) => !!columnComments?.[c.name]);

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
    [columns, store.data]
  );

  const copyAll = useCallback(() => {
    const lines: string[] = [columns.map((c) => c.name).join('\t')];
    for (let i = 0; i < store.rows; i++) {
      lines.push(columns.map((c) => displayCell(cellRaw(i, c.name)).text).join('\t'));
    }
    void navigator.clipboard.writeText(lines.join('\n'));
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, [columns, store.data, store.rows]);

  const copyCell = useCallback(
    (rowIdx: number, col: string) => {
      const v = store.data[col]?.[rowIdx];
      void navigator.clipboard.writeText(displayCell(v).text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    },
    [store.data]
  );

  const onResizeStart = (name: string, e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = colWidths[name] ?? 140;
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
  };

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
          {/* 表头 */}
          <div
            className="sticky top-0 z-10 flex border-b border-border bg-surface-2"
            style={{ height: showColComments ? 42 : 28 }}
          >
            <div
              className="sticky left-0 z-10 flex w-[56px] shrink-0 items-center justify-end border-r border-border bg-surface-2 px-2 text-2xs text-fg-subtle"
            >
              #
            </div>
            {columns.map((c) => {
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
          </div>

          {/* 虚拟行 */}
          <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
            {rowVirtualizer.getVirtualItems().map((vi) => {
              const i = vi.index;
              const rowState = getRowState?.(i) ?? 'normal';
              return (
                <div
                  key={i}
                  className={cn(
                    'absolute left-0 flex border-b border-border/50 text-xs',
                    i % 2 === 1 && 'bg-surface-2/40',
                    selectedRow === i && 'bg-accent/10',
                    rowState === 'deleted' && 'bg-danger/10 line-through opacity-60',
                    rowState === 'inserted' && 'bg-success/8'
                  )}
                  style={{ height: ROW_H, top: vi.start, width: totalWidth }}
                  onClick={() => setSelectedRow(i)}
                >
                  <div
                    className="sticky left-0 flex w-[56px] shrink-0 items-center justify-end gap-1 border-r border-border bg-surface px-1.5 font-mono text-2xs text-fg-subtle"
                    style={rowState === 'deleted' ? { textDecoration: 'line-through' } : undefined}
                  >
                    {i + 1}
                    {editable && onDeleteRow && rowState !== 'deleted' && (
                      <button
                        className="rounded p-0.5 text-danger opacity-0 hover:bg-danger/10 group-hover/row:opacity-100"
                        style={{ opacity: selectedRow === i ? 1 : undefined }}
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
                  {columns.map((c) => {
                    const raw = cellRaw(i, c.name);
                    const cell = displayCell(raw);
                    const cellState = getCellState?.(i, c.name) ?? 'normal';
                    const isEditing = editing?.rowIdx === i && editing.col === c.name;
                    return (
                      <div
                        key={c.name}
                        className={cn(
                          'relative flex shrink-0 items-center truncate border-r border-border/40 px-2 selectable',
                          cell.isNull && !isEditing ? 'italic text-fg-subtle' : 'text-fg',
                          (c.type === 'int' || c.type === 'bigint' || c.type === 'decimal' || c.type === 'float') &&
                            'justify-end font-mono',
                          cellState === 'updated' && 'bg-warning/10',
                          cellState === 'inserted' && 'bg-success/10',
                          editable && 'cursor-text'
                        )}
                        style={{ width: colWidths[c.name] ?? 140 }}
                        title={cell.text}
                        onContextMenu={() => {
                          setCtx({ rowIdx: i, col: c.name });
                          setSelectedRow(i);
                        }}
                        onDoubleClick={() => {
                          if (!editable || rowState === 'deleted') return;
                          setEditing({ rowIdx: i, col: c.name });
                          setEditValue(cell.isNull ? '' : cell.text);
                        }}
                      >
                        {isEditing ? (
                          <input
                            autoFocus
                            className="absolute inset-0 z-10 w-full border-0 bg-surface px-1.5 text-xs text-fg outline-none ring-2 ring-accent"
                            value={editValue}
                            onChange={(e) => setEditValue(e.target.value)}
                            onBlur={() => {
                              onCommitCell?.(i, c.name, editValue);
                              setEditing(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                onCommitCell?.(i, c.name, editValue);
                                setEditing(null);
                              } else if (e.key === 'Escape') {
                                setEditing(null);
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
                </div>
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
