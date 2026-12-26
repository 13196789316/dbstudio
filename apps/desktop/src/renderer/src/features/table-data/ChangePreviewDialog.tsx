/**
 * 变更预览：展示将要执行的 SQL → 确认 → 事务提交 → 冲突检测
 */
import { useEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { X, Loader2, CheckCircle2, AlertTriangle } from 'lucide-react';
import { Button } from '@dbstudio/ui-kit';
import type { CellValue } from '@dbstudio/shared';
import { rpc, errorMessage } from '@/lib/rpc';
import type { TableRef } from '@/stores/workspace';
import { ModalShell } from '@/components/ModalShell';

export interface TrackedRow {
  original: Record<string, CellValue>;
  values: Record<string, CellValue>;
  changed: Set<string>;
  kind: 'existing' | 'inserted';
}

interface Props {
  open: boolean;
  onClose: () => void;
  connId: string;
  table: TableRef;
  changes: TrackedRow[];
  deleted: { original: Record<string, CellValue> }[];
  pkCols: string[];
  colNames: string[];
  onApplied: (message: string) => void;
  onError: (message: string) => void;
}

export function ChangePreviewDialog({
  open,
  onClose,
  connId,
  table,
  changes,
  deleted,
  pkCols,
  onApplied,
  onError,
}: Props) {
  const [statements, setStatements] = useState<{ sql: string; label: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);

  /* 语句 > 200 条时虚拟化（批量 DML 可达数千条，全量 DOM 打开即卡）；行高不定走 measureElement */
  const listRef = useRef<HTMLDivElement>(null);
  const virtualize = statements.length > 200;
  const listVirtualizer = useVirtualizer({
    count: virtualize ? statements.length : 0,
    getScrollElement: () => listRef.current,
    estimateSize: () => 72,
    overscan: 6,
  });

  // 打开时生成预览 SQL（dryRun）
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setConflicts([]);
    setConfirmed(false);
    (async () => {
      try {
        const payload = buildPayload(changes, deleted, pkCols);
        const res = await rpc('table.applyChanges', {
          connId,
          table,
          changes: payload,
          dryRun: true,
        });
        if (alive) setStatements(res.statements);
      } catch (e) {
        if (alive) {
          onError(errorMessage(e));
          onClose();
        }
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, connId, table, changes, deleted, pkCols, onError, onClose]);

  const apply = async () => {
    setApplying(true);
    setConflicts([]);
    try {
      const payload = buildPayload(changes, deleted, pkCols);
      const res = await rpc('table.applyChanges', {
        connId,
        table,
        changes: payload,
      });
      // 冲突检测：影响行数为 0 的 update/delete
      const hit: string[] = [];
      res.statements.forEach((s, i) => {
        const c = res.counts?.[i];
        if ((s.label.startsWith('UPDATE') || s.label.startsWith('DELETE')) && c === 0) {
          hit.push(s.label);
        }
      });
      setConflicts(hit);
      if (hit.length === 0) {
        onApplied(`已提交 ${res.statements.length} 条语句`);
      } else {
        onApplied(`已提交，但 ${hit.length} 条未命中（数据已被他人修改）`);
      }
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setApplying(false);
    }
  };


  return (
    <ModalShell open={open} onClose={onClose} enter="pop" panelClass="flex max-h-[80vh] w-[680px] flex-col border-">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-fg">
            SQL 预览 · {statements.length} 条语句
          </h2>
          <Button variant="ghost" size="icon" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-auto p-4">
          {loading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-fg-muted">
              <Loader2 size={13} className="animate-spin" /> 生成 SQL…
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-start gap-1.5 rounded bg-warning/10 px-2.5 py-2 text-2xs text-warning">
                <AlertTriangle size={11} className="mt-0.5 shrink-0" />
                <span>
                  以下语句将在<strong>单个事务</strong>内执行，任一失败整体回滚。
                  UPDATE / DELETE 按<strong>主键</strong>定位，只更新明确修改的列；
                  影响行数为 0 表示该行已被删除或不存在。
                  <br />
                  <span className="text-warning">
                    ⚠ 若目标行在你编辑期间被他人修改，本次修改会直接覆盖（last-write-wins），
                    请确认 SQL 无误后再执行。
                  </span>
                </span>
              </div>
              {virtualize ? (
                /* 虚拟化路径：只挂视口内语句；space-y 间距由 margin 模拟（virtualizer 按连续块计算） */
                <div
                  style={{ height: listVirtualizer.getTotalSize(), position: 'relative' }}
                  className="space-y-0"
                >
                  {listVirtualizer.getVirtualItems().map((vi) => {
                    const s = statements[vi.index];
                    if (!s) return null;
                    return (
                      <div
                        key={vi.index}
                        data-index={vi.index}
                        ref={listVirtualizer.measureElement}
                        className="absolute left-0 right-0"
                        style={{ top: vi.start }}
                      >
                        <div className="mb-2 rounded border border-border">
                          <div className="border-b border-border bg-surface-2 px-2.5 py-1 text-2xs text-fg-muted">
                            {s.label}
                          </div>
                          <pre className="selectable overflow-x-auto px-2.5 py-2 font-mono text-2xs leading-relaxed text-fg">
                            {s.sql}
                          </pre>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                statements.map((s, i) => (
                  <div key={i} className="rounded border border-border">
                    <div className="border-b border-border bg-surface-2 px-2.5 py-1 text-2xs text-fg-muted">
                      {s.label}
                    </div>
                    <pre className="selectable overflow-x-auto px-2.5 py-2 font-mono text-2xs leading-relaxed text-fg">
                      {s.sql}
                    </pre>
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        {conflicts.length > 0 && (
          <div className="border-t border-warning/30 bg-warning/5 px-4 py-2 text-2xs text-warning">
            <div className="flex items-center gap-1">
              <AlertTriangle size={11} /> {conflicts.length} 条语句影响行数为 0（目标行可能已被删除）：
            </div>
            <ul className="mt-1 list-inside list-disc opacity-80">
              {conflicts.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex items-center gap-2 border-t border-border px-4 py-3">
          <label className="flex cursor-pointer items-center gap-1.5 text-2xs text-fg-muted">
            <input
              type="checkbox"
              className="accent-accent"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            我已核对上述 SQL，确认写入数据库
          </label>
          <span className="ml-auto text-2xs text-fg-subtle">
            {changes.length} 处修改 · {deleted.length} 行删除
          </span>
          <Button variant="outline" size="sm" onClick={onClose} disabled={applying}>
            取消
          </Button>
          <Button size="sm" onClick={() => void apply()} disabled={applying || loading || statements.length === 0 || !confirmed}>
            {applying ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
            确认执行
          </Button>
        </div>
    </ModalShell>
  );
}

/** 渲染层变更模型 → DbHost 的 RowChange[] */
function buildPayload(
  changes: TrackedRow[],
  deleted: { original: Record<string, CellValue> }[],
  pkCols: string[]
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const c of changes) {
    if (c.kind === 'inserted') {
      out.push({ type: 'insert', values: c.values });
    } else {
      const pk: Record<string, unknown> = {};
      for (const k of pkCols) pk[k] = c.original[k];
      out.push({
        type: 'update',
        pk,
        original: c.original,
        values: c.values,
        changed: [...c.changed],
      });
    }
  }
  for (const d of deleted) {
    const pk: Record<string, unknown> = {};
    for (const k of pkCols) pk[k] = d.original[k];
    out.push({ type: 'delete', pk, original: d.original });
  }
  return out;
}
