/**
 * DDL 预览与确认：展示将执行的语句 + 危险操作提示 → 确认后执行
 */
import { useEffect, useState } from 'react';
import { X, Loader2, CheckCircle2, AlertTriangle, ShieldAlert } from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import type { TableDef } from '@dbstudio/sql-intel';
import { rpc, errorMessage } from '@/lib/rpc';
import type { TableRef } from '@/stores/workspace';

interface Props {
  open: boolean;
  onClose: () => void;
  connId: string;
  table: TableRef;
  before: TableDef;
  after: TableDef;
  isNew?: boolean;
  dialect?: 'mssql' | 'mysql';
  onApplied: (message: string) => void;
  onError: (message: string) => void;
}

interface Stmt {
  sql: string;
  label: string;
  danger?: string;
}

export function DdlPreviewDialog({
  open,
  onClose,
  connId,
  table,
  before,
  after,
  isNew,
  dialect,
  onApplied,
  onError,
}: Props) {
  const [statements, setStatements] = useState<Stmt[]>([]);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [confirmDanger, setConfirmDanger] = useState(false);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setConfirmDanger(false);
    (async () => {
      try {
        const res = isNew
          ? await rpc('table.create', { connId, table, def: after as never, dryRun: true })
          : await rpc('table.applyDdl', {
              connId,
              table,
              before: before as never,
              after: after as never,
              dryRun: true,
            });
        if (alive) setStatements(res.statements as Stmt[]);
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
  }, [open, connId, table, before, after, isNew, onError, onClose]);

  const apply = async () => {
    setApplying(true);
    try {
      const res = isNew
        ? await rpc('table.create', { connId, table, def: after as never })
        : await rpc('table.applyDdl', { connId, table, before: before as never, after: after as never });
      if (res.ok) {
        onApplied(`已执行 ${res.statements.length} 条 DDL`);
      } else {
        onError('执行被拒绝：' + (res.statements[0]?.danger ?? '结构不合法'));
      }
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setApplying(false);
    }
  };

  if (!open) return null;

  const dangerCount = statements.filter((s) => s.danger).length;
  // H4：MySQL 的 DDL 会隐式提交，事务保护无效
  const isMysqlDdl =
    dialect === 'mysql' &&
    statements.some((s) => /\b(CREATE|ALTER|DROP|TRUNCATE)\b/i.test(s.sql));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="flex max-h-[80vh] w-[680px] flex-col rounded-lg border border-border bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-fg">
            <CheckCircle2 size={15} /> DDL 预览 · {statements.length} 条语句
            {dangerCount > 0 && (
              <span className="flex items-center gap-1 rounded bg-danger/10 px-1.5 py-0.5 text-2xs text-danger">
                <ShieldAlert size={11} /> {dangerCount} 项危险
              </span>
            )}
          </h2>
          <Button variant="ghost" size="icon" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto p-4">
          {loading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-fg-muted">
              <Loader2 size={13} className="animate-spin" /> 生成 DDL…
            </div>
          ) : statements.length === 0 ? (
            <div className="py-6 text-center text-xs text-fg-subtle">结构无变化，没有需要执行的语句</div>
          ) : (
            <div className="space-y-2">
              {isMysqlDdl && (
                <div className="flex items-start gap-1.5 rounded border border-warning/40 bg-warning/5 px-2.5 py-2 text-2xs text-warning">
                  <AlertTriangle size={11} className="mt-0.5 shrink-0" />
                  <span>
                    <strong>MySQL 的 DDL 不可回滚</strong>——隐式提交机制下，中途失败时已执行的语句不会撤销。
                    建议先备份结构，或逐条执行以便出错时手动处理。
                  </span>
                </div>
              )}
              {statements.map((s, i) => (
                <div
                  key={i}
                  className={cn('rounded border', s.danger ? 'border-danger/40' : 'border-border')}
                >
                  <div
                    className={cn(
                      'flex items-center gap-1.5 border-b px-2.5 py-1 text-2xs',
                      s.danger
                        ? 'border-danger/30 bg-danger/5 text-danger'
                        : 'border-border bg-surface-2 text-fg-muted'
                    )}
                  >
                    {s.danger && <AlertTriangle size={10} />}
                    <span>{s.label}</span>
                    {s.danger && <span className="ml-auto">⚠ {s.danger}</span>}
                  </div>
                  <pre className="selectable overflow-x-auto px-2.5 py-2 font-mono text-2xs leading-relaxed text-fg">
                    {s.sql}
                  </pre>
                </div>
              ))}
            </div>
          )}
        </div>

        {dangerCount > 0 && !confirmDanger && (
          <div className="flex items-center gap-2 border-t border-danger/30 bg-danger/5 px-4 py-2.5">
            <AlertTriangle size={13} className="shrink-0 text-danger" />
            <span className="flex-1 text-2xs text-danger">
              含 {dangerCount} 项危险操作，可能造成数据丢失或结构损坏
            </span>
            <Button variant="danger" size="sm" onClick={() => setConfirmDanger(true)}>
              我了解风险
            </Button>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          <span className="mr-auto text-2xs text-fg-subtle">
            {isNew ? '新建表' : `修改 ${table.table}`} · 语句按序执行
          </span>
          <Button variant="outline" size="sm" onClick={onClose} disabled={applying}>
            取消
          </Button>
          <Button
            size="sm"
            onClick={() => void apply()}
            disabled={applying || loading || statements.length === 0 || (dangerCount > 0 && !confirmDanger)}
          >
            {applying ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
            确认执行
          </Button>
        </div>
      </div>
    </div>
  );
}
