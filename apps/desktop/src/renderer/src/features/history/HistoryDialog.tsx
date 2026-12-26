/**
 * 查询历史面板：按连接过滤，显示执行时间/时长/SQL，支持复制
 * 超时与失败的记录也会保留（success=false + errorMessage）
 */
import { useEffect, useState } from 'react';
import { X, Copy, CheckCircle2, Clock, Loader2 } from 'lucide-react';
import { cn } from '@dbstudio/ui-kit';
import { useSettings } from '@/stores/settings';
import { ModalShell } from '@/components/ModalShell';

interface Props {
  open: boolean;
  onClose: () => void;
  /** 当前连接——只显示该连接的历史 */
  connId?: string;
  /** 点击条目时回填 SQL 到编辑器 */
  onOpenSql?: (sql: string) => void;
}

interface HistoryRow {
  id: number;
  connectionId: string;
  sql: string;
  executedAt: number;
  durationMs?: number;
  rowCount?: number;
  success: boolean;
  errorMessage?: string;
}

/** 渲染上限：历史可达 2000+ 条，全量 DOM 打开即卡；超出截断并提示 */
const RENDER_CAP = 500;

export function HistoryDialog({ open, onClose, connId, onOpenSql }: Props) {
  const [rows, setRows] = useState<HistoryRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const { settings } = useSettings();

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    void window.dbapi
      .historyList(settings.historyMaxPerConn * 2)
      .then((list) => {
        if (!alive) return;
        const all = list as HistoryRow[];
        setRows(
          connId ? all.filter((r) => r.connectionId === connId) : all
        );
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, connId, settings.historyMaxPerConn]);


  const copy = (r: HistoryRow) => {
    void navigator.clipboard.writeText(r.sql);
    setCopiedId(r.id);
    setTimeout(() => setCopiedId(null), 1200);
  };

  const fmtTime = (ts: number) =>
    new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

  const fmtDuration = (ms?: number, err?: string) => {
    if (ms == null) return '';
    const timeout = err?.includes('超时');
    return timeout
      ? `⏱ 超时(${Math.round(ms / 1000)}s)`
      : ms >= 1000
        ? `${(ms / 1000).toFixed(1)}s`
        : `${ms}ms`;
  };

  return (
    <ModalShell open={open} onClose={onClose} enter="pop" panelClass="flex h-[560px] w-[720px] flex-col border-">
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-fg">
            <Clock size={15} className="text-accent" />
            查询历史
            <span className="text-2xs font-normal text-fg-subtle">
              {connId ? '当前连接' : '全部连接'} · {rows.length} 条
            </span>
          </h2>
          <button className="rounded p-1 text-fg-subtle hover:bg-surface-2" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-fg-subtle">
              <Loader2 size={14} className="animate-spin" /> 加载中…
            </div>
          ) : rows.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-1.5 text-xs text-fg-subtle">
              <Clock size={20} className="opacity-40" />
              <span>暂无执行历史</span>
              <span className="text-2xs">执行过的 SQL（含超时与失败）会自动记录</span>
            </div>
          ) : (
            <>
              {rows.length > RENDER_CAP && (
                <div className="border-b border-border bg-surface-2 px-4 py-1.5 text-2xs text-fg-subtle">
                  仅显示最近 {RENDER_CAP} 条（共 {rows.length} 条），缩小连接范围可看到更早记录
                </div>
              )}
              <div className="divide-y divide-border/60">
                {rows.slice(0, RENDER_CAP).map((r) => (
                <div key={r.id} className="group px-4 py-2.5 hover:bg-surface-2/60">
                  <div className="mb-1 flex items-center gap-2 text-2xs">
                    <span className="flex items-center gap-1 text-fg-subtle">
                      {fmtTime(r.executedAt)}
                    </span>
                    <span
                      className={cn(
                        'rounded px-1 py-0.5',
                        r.success
                          ? r.errorMessage?.includes('超时')
                            ? 'bg-warning/10 text-warning'
                            : 'bg-success/10 text-success'
                          : 'bg-danger/10 text-danger'
                      )}
                    >
                      {r.success
                        ? fmtDuration(r.durationMs, r.errorMessage)
                        : r.errorMessage?.includes('超时')
                          ? `⏱ 超时 ${fmtDuration(r.durationMs)}`
                          : '失败'}
                    </span>
                    {r.rowCount != null && (
                      <span className="text-fg-subtle">{r.rowCount.toLocaleString()} 行</span>
                    )}
                    <div className="ml-auto flex items-center gap-1">
                      <button
                        className="rounded p-1 text-fg-subtle opacity-0 hover:bg-surface-3 hover:text-fg group-hover:opacity-100"
                        title="复制 SQL"
                        onClick={() => copy(r)}
                      >
                        {copiedId === r.id ? (
                          <CheckCircle2 size={12} className="text-success" />
                        ) : (
                          <Copy size={12} />
                        )}
                      </button>
                      {onOpenSql && (
                        <button
                          className="rounded px-1.5 py-0.5 text-2xs text-accent opacity-0 hover:bg-surface-3 group-hover:opacity-100"
                          onClick={() => {
                            onOpenSql(r.sql);
                            onClose();
                          }}
                        >
                          打开
                        </button>
                      )}
                    </div>
                  </div>
                  <pre className="selectable overflow-hidden text-ellipsis whitespace-pre-wrap font-mono text-2xs leading-relaxed text-fg-muted">
                    {r.sql.slice(0, 500)}
                    {r.sql.length > 500 ? ' …' : ''}
                  </pre>
                  {r.errorMessage && !r.success && (
                    <div className="mt-1 truncate text-2xs text-danger">{r.errorMessage}</div>
                  )}
                </div>
                ))}
              </div>
            </>
          )}
        </div>
    </ModalShell>
  );
}
