import { useRef, useState } from 'react';
import { X, Loader2, CheckCircle2, XCircle, FileDown } from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import type { ColumnMeta, RowBatch, StreamEvent } from '@dbstudio/shared';
import { rpc, rpcStream, errorMessage } from '@/lib/rpc';
import { useWorkspace } from '@/stores/workspace';

type Format = 'csv' | 'json' | 'sql';

interface Props {
  open: boolean;
  onClose: () => void;
  columns: ColumnMeta[];
  batches: RowBatch[];
}

const FORMATS: { key: Format; label: string; ext: string }[] = [
  { key: 'csv', label: 'CSV', ext: 'csv' },
  { key: 'json', label: 'JSON', ext: 'json' },
  { key: 'sql', label: 'SQL INSERT', ext: 'sql' },
];

export function ExportDialog({ open, onClose }: Props) {
  const [format, setFormat] = useState<Format>('csv');
  const [path, setPath] = useState<string | null>(null);
  const [includeHeader, setIncludeHeader] = useState(true);
  const [includeCreateTable, setIncludeCreateTable] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<number>(0);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);

  if (!open) return null;

  const pickPath = async () => {
    const res = await rpc('app.pickSavePath', {
      title: '导出为…',
      defaultName: `query-result.${FORMATS.find((f) => f.key === format)!.ext}`,
      filters: [
        { name: FORMATS.find((f) => f.key === format)!.label, extensions: [FORMATS.find((f) => f.key === format)!.ext] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.path) setPath(res.path);
  };

  const start = async (connId: string, sql: string) => {
    if (!path) return;
    setRunning(true);
    setProgress(0);
    setDoneMsg(null);
    setError(null);
    try {
      const { cancel } = await rpcStream(
        'export.start',
        {
          connId,
          sql,
          format,
          path,
          options: { includeHeader, includeCreateTable },
        },
        (evt: StreamEvent) => {
          if (evt.type === 'progress') setProgress(evt.loaded);
          else if (evt.type === 'end') {
            setDoneMsg(evt.summary.message ?? `已导出 ${evt.summary.rowCount} 行`);
            setRunning(false);
            cancelRef.current = null;
          } else if (evt.type === 'error') {
            setError(`${evt.error.code}: ${evt.error.message}`);
            setRunning(false);
            cancelRef.current = null;
          }
        }
      );
      cancelRef.current = cancel;
    } catch (e) {
      setError(errorMessage(e));
      setRunning(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="w-[440px] rounded-lg border border-border bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-fg">
            <FileDown size={15} /> 导出结果
          </h2>
          <Button variant="ghost" size="icon" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>

        <div className="space-y-3 px-4 py-4">
          <div>
            <span className="mb-1 block text-2xs font-medium text-fg-muted">格式</span>
            <div className="flex gap-1.5">
              {FORMATS.map((f) => (
                <button
                  key={f.key}
                  className={cn(
                    'flex-1 rounded-md border px-2 py-1.5 text-xs transition-colors',
                    format === f.key
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-border text-fg-muted hover:bg-surface-2'
                  )}
                  onClick={() => {
                    setFormat(f.key);
                    setPath(null);
                  }}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <span className="mb-1 block text-2xs font-medium text-fg-muted">保存到</span>
            <div className="flex gap-2">
              <input
                className="input flex-1"
                readOnly
                value={path ?? ''}
                placeholder="点击「选择…」指定文件路径"
              />
              <Button variant="outline" size="sm" onClick={() => void pickPath()}>
                选择…
              </Button>
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-muted">
            <input
              type="checkbox"
              checked={includeHeader}
              onChange={(e) => setIncludeHeader(e.target.checked)}
              className="accent-accent"
            />
            包含列头（CSV）
          </label>
          {format === 'sql' && (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-muted">
              <input
                type="checkbox"
                checked={includeCreateTable}
                onChange={(e) => setIncludeCreateTable(e.target.checked)}
                className="accent-accent"
              />
              附带 CREATE TABLE
            </label>
          )}

          {running && (
            <div className="rounded bg-surface-2 px-2.5 py-2 text-xs text-fg-muted">
              已写入 {progress.toLocaleString()} 行…
            </div>
          )}
          {doneMsg && (
            <div className="flex items-start gap-1.5 rounded bg-success/10 px-2.5 py-2 text-xs text-success">
              <CheckCircle2 size={12} className="mt-0.5 shrink-0" />
              <span className="selectable">{doneMsg}</span>
            </div>
          )}
          {error && (
            <div className="flex items-start gap-1.5 rounded bg-danger/10 px-2.5 py-2 text-xs text-danger">
              <XCircle size={12} className="mt-0.5 shrink-0" />
              <span className="selectable">{error}</span>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
          {running ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                cancelRef.current?.();
                setRunning(false);
              }}
            >
              取消导出
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={onClose}>
              关闭
            </Button>
          )}
          <ExportRunButton onRun={start} disabled={!path || running} running={running} />
        </div>
      </div>
    </div>
  );
}

/** 触发导出：从当前工作区取 connId + sql */
function ExportRunButton({
  onRun,
  disabled,
  running,
}: {
  onRun: (connId: string, sql: string) => void;
  disabled: boolean;
  running: boolean;
}) {
  return (
    <Button
      size="sm"
      disabled={disabled}
      onClick={() => {
        const st = useWorkspace.getState();
        const tab = st.tabs.find((t) => t.id === st.activeTabId);
        if (tab?.connId) onRun(tab.connId, tab.sql);
      }}
    >
      {running ? <Loader2 size={13} className="animate-spin" /> : <FileDown size={13} />}
      开始导出
    </Button>
  );
}
