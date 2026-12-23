/**
 * 数据传输（P2）：源连接/库 → 目标连接/库，搬结构与数据
 * 跨方言类型映射在 DbHost 内完成；进度与逐表结果实时回显。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { X, Loader2, Play, Square, CheckCircle2, XCircle, MinusCircle, ArrowRight } from 'lucide-react';
import { Button } from '@dbstudio/ui-kit';
import type { ConnConfig, StreamEvent } from '@dbstudio/shared';
import { displayDbType } from '@dbstudio/shared';
import { rpc, rpcStream, errorMessage } from '@/lib/rpc';

interface Props {
  open: boolean;
  onClose: () => void;
  /** 预选源连接/库 */
  initialSourceConnId?: string;
  initialSourceDb?: string;
}

type Mode = 'structure+data' | 'structure' | 'data';
type IfExists = 'skip' | 'replace' | 'append';

interface TableResult {
  table: string;
  rows: number;
  status: string;
  detail?: string;
}

export function TransferDialog({ open, onClose, initialSourceConnId, initialSourceDb }: Props) {
  const [conns, setConns] = useState<ConnConfig[]>([]);
  const [srcConn, setSrcConn] = useState<string>('');
  const [srcDb, setSrcDb] = useState<string>('');
  const [tgtConn, setTgtConn] = useState<string>('');
  const [tgtDb, setTgtDb] = useState<string>('');
  const [srcDbs, setSrcDbs] = useState<string[]>([]);
  const [tgtDbs, setTgtDbs] = useState<string[]>([]);
  const [tables, setTables] = useState<string[]>([]);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<Mode>('structure+data');
  const [ifExists, setIfExists] = useState<IfExists>('append');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [results, setResults] = useState<TableResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);

  // 连接列表
  useEffect(() => {
    if (!open) return;
    void rpc('conn.list', undefined).then((cs) => {
      setConns(cs);
      setSrcConn((v) => v || initialSourceConnId || cs[0]?.id || '');
      setTgtConn((v) => v || cs.find((c) => c.id !== (initialSourceConnId || cs[0]?.id))?.id || cs[0]?.id || '');
    });
  }, [open, initialSourceConnId]);

  // 源库列表
  useEffect(() => {
    if (!srcConn) return;
    let alive = true;
    rpc('meta.databases', { connId: srcConn })
      .then((dbs) => {
        if (!alive) return;
        const names = dbs.map((d) => d.name);
        setSrcDbs(names);
        setSrcDb((v) => v || initialSourceDb || names[0] || '');
      })
      .catch(() => setSrcDbs([]));
    return () => {
      alive = false;
    };
  }, [srcConn, initialSourceDb]);

  // 目标库列表
  useEffect(() => {
    if (!tgtConn) return;
    let alive = true;
    rpc('meta.databases', { connId: tgtConn })
      .then((dbs) => {
        if (!alive) return;
        const names = dbs.map((d) => d.name);
        setTgtDbs(names);
        setTgtDb((v) => v || names[0] || '');
      })
      .catch(() => setTgtDbs([]));
    return () => {
      alive = false;
    };
  }, [tgtConn]);

  // 源端表列表
  useEffect(() => {
    if (!srcConn || !srcDb) return;
    let alive = true;
    rpc('meta.objects', { connId: srcConn, schema: srcDb, kind: 'table' })
      .then((objs) => {
        if (!alive) return;
        const names = objs.map((o) => o.name);
        setTables(names);
        setChecked(new Set(names.slice(0, 50)));
      })
      .catch(() => setTables([]));
    return () => {
      alive = false;
    };
  }, [srcConn, srcDb]);

  const start = useCallback(async () => {
    setRunning(true);
    setProgress(0);
    setResults([]);
    setError(null);
    try {
      const { cancel } = await rpcStream(
        'transfer.start',
        {
          sourceConnId: srcConn,
          sourceDatabase: srcDb,
          targetConnId: tgtConn,
          targetDatabase: tgtDb,
          tables: [...checked],
          mode,
          ifExists,
          batchSize: 200,
        },
        (evt: StreamEvent) => {
          if (evt.type === 'progress') setProgress(evt.loaded);
          else if (evt.type === 'tableDone') {
            setResults((rs) => [
              ...rs,
              { table: evt.table, rows: evt.rows, status: evt.status, detail: evt.detail },
            ]);
          } else if (evt.type === 'end') {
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
  }, [srcConn, srcDb, tgtConn, tgtDb, checked, mode, ifExists]);

  if (!open) return null;

  const toggle = (t: string) => {
    setChecked((s) => {
      const n = new Set(s);
      if (n.has(t)) n.delete(t);
      else n.add(t);
      return n;
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="flex max-h-[85vh] w-[720px] flex-col rounded-lg border border-border bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-fg">数据传输</h2>
          <Button variant="ghost" size="icon" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {/* 源 → 目标 */}
          <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
            <div>
              <span className="mb-1 block text-2xs font-medium text-fg-muted">源</span>
              <div className="flex gap-1.5">
                <select
                  className="input h-7 flex-1 text-xs"
                  value={srcConn}
                  onChange={(e) => {
                    setSrcConn(e.target.value);
                    setSrcDb('');
                  }}
                >
                  {conns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}（{displayDbType(c.type)}）
                    </option>
                  ))}
                </select>
                <select
                  className="input h-7 flex-1 text-xs"
                  value={srcDb}
                  onChange={(e) => setSrcDb(e.target.value)}
                >
                  {srcDbs.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="pb-1.5 text-fg-subtle">
              <ArrowRight size={16} />
            </div>
            <div>
              <span className="mb-1 block text-2xs font-medium text-fg-muted">目标</span>
              <div className="flex gap-1.5">
                <select
                  className="input h-7 flex-1 text-xs"
                  value={tgtConn}
                  onChange={(e) => {
                    setTgtConn(e.target.value);
                    setTgtDb('');
                  }}
                >
                  {conns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}（{displayDbType(c.type)}）
                    </option>
                  ))}
                </select>
                <select
                  className="input h-7 flex-1 text-xs"
                  value={tgtDb}
                  onChange={(e) => setTgtDb(e.target.value)}
                >
                  {tgtDbs.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* 模式 */}
          <div>
            <span className="mb-1 block text-2xs font-medium text-fg-muted">传输内容</span>
            <div className="flex gap-3">
              {(
                [
                  ['structure+data', '结构 + 数据'],
                  ['structure', '仅结构'],
                  ['data', '仅数据'],
                ] as [Mode, string][]
              ).map(([m, label]) => (
                <label key={m} className="flex cursor-pointer items-center gap-1.5 text-xs text-fg-muted">
                  <input
                    type="radio"
                    className="accent-accent"
                    checked={mode === m}
                    onChange={() => setMode(m)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>

          {/* 目标表已存在 */}
          <div>
            <span className="mb-1 block text-2xs font-medium text-fg-muted">目标表已存在时</span>
            <div className="flex gap-3">
              {(
                [
                  ['skip', '跳过'],
                  ['replace', '覆盖（删表重建）'],
                  ['append', '追加数据'],
                ] as [IfExists, string][]
              ).map(([v, label]) => (
                <label key={v} className="flex cursor-pointer items-center gap-1.5 text-xs text-fg-muted">
                  <input
                    type="radio"
                    className="accent-accent"
                    checked={ifExists === v}
                    onChange={() => setIfExists(v)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>

          {/* 表选择 */}
          <div>
            <div className="mb-1 flex items-center gap-2">
              <span className="text-2xs font-medium text-fg-muted">
                表（已选 {checked.size}/{tables.length}）
              </span>
              <button
                className="text-2xs text-accent hover:underline"
                onClick={() => setChecked(new Set(tables))}
              >
                全选
              </button>
              <button
                className="text-2xs text-accent hover:underline"
                onClick={() => setChecked(new Set())}
              >
                全不选
              </button>
            </div>
            <div className="max-h-44 overflow-y-auto rounded border border-border p-2">
              <div className="grid grid-cols-3 gap-x-3 gap-y-1">
                {tables.map((t) => (
                  <label key={t} className="flex cursor-pointer items-center gap-1.5 text-2xs text-fg-muted">
                    <input
                      type="checkbox"
                      className="accent-accent"
                      checked={checked.has(t)}
                      onChange={() => toggle(t)}
                    />
                    <span className="truncate">{t}</span>
                  </label>
                ))}
                {tables.length === 0 && (
                  <span className="col-span-3 py-2 text-center text-2xs text-fg-subtle">
                    选择源连接与库后加载表
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* 进度与结果 */}
          {(running || results.length > 0) && (
            <div className="rounded border border-border p-2">
              {running && (
                <div className="mb-1.5 flex items-center gap-2 text-2xs text-fg-muted">
                  <Loader2 size={11} className="animate-spin" /> 传输中… 已写入 {progress.toLocaleString()} 行
                </div>
              )}
              <div className="max-h-32 space-y-0.5 overflow-y-auto">
                {results.map((r, i) => (
                  <div key={i} className="flex items-center gap-1.5 text-2xs">
                    {r.status === 'ok' && <CheckCircle2 size={10} className="text-success" />}
                    {r.status === 'skipped' && <MinusCircle size={10} className="text-fg-subtle" />}
                    {r.status === 'structure-only' && <CheckCircle2 size={10} className="text-accent" />}
                    {r.status === 'failed' && <XCircle size={10} className="text-danger" />}
                    <span className="min-w-0 flex-1 truncate text-fg-muted">{r.table}</span>
                    <span className="text-fg-subtle">
                      {r.status === 'ok' ? `${r.rows.toLocaleString()} 行` : r.status}
                      {r.detail ? ` · ${r.detail}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {error && (
            <div className="rounded bg-danger/10 px-2.5 py-1.5 text-xs text-danger">{error}</div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          <span className="mr-auto text-2xs text-fg-subtle">
            {checked.size > 0
              ? `将传输 ${checked.size} 张表到 ${tgtDb || '目标库'}`
              : '选择要传输的表'}
          </span>
          {running ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                cancelRef.current?.();
                setRunning(false);
              }}
            >
              <Square size={12} /> 取消
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={onClose}>
              关闭
            </Button>
          )}
          <Button
            size="sm"
            disabled={running || checked.size === 0 || !srcDb || !tgtDb}
            onClick={() => void start()}
          >
            <Play size={12} /> 开始传输
          </Button>
        </div>
      </div>
    </div>
  );
}
