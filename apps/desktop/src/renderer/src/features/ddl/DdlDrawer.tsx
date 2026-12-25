/**
 * DDL 查看抽屉：右侧滑出面板，展示对象的 CREATE 语句
 * 优先服务端原生定义（OBJECT_DEFINITION / SHOW CREATE TABLE），
 * 取不到时展示按结构生成的版本。
 */
import { useEffect, useState } from 'react';
import { X, Copy, Loader2, CheckCircle2, FileCode2 } from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import { rpc, errorMessage } from '@/lib/rpc';
import { usePresence } from '@/lib/usePresence';
import { useDdlDrawer } from '@/stores/ddlDrawer';
import { SqlCode } from '@/components/SqlCode';

export function DdlDrawer() {
  const { open, target, close } = useDdlDrawer();
  const [ddl, setDdl] = useState('');
  const [source, setSource] = useState<'server' | 'generated'>('server');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open || !target) return;
    let alive = true;
    setLoading(true);
    setError(null);
    setDdl('');
    rpc('table.getDdl', { connId: target.connId, table: target })
      .then((res) => {
        if (!alive) return;
        setDdl(res.ddl);
        setSource(res.source);
      })
      .catch((e) => {
        if (alive) setError(errorMessage(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, target]);

  const { mounted, visible } = usePresence(!!open && !!target);
  if (!mounted || !target) return null;

  const copy = () => {
    void navigator.clipboard.writeText(ddl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div
      className={cn(
        'flex w-[520px] shrink-0 flex-col border-l border-border bg-surface',
        visible ? 'anim-slide-in-right' : 'anim-leave-right'
      )}
    >
      {/* 头部 */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <FileCode2 size={14} className="shrink-0 text-accent" />
        <span className="truncate text-xs font-semibold text-fg">
          DDL · {target.schema ? `${target.schema}.` : ''}
          {target.table}
        </span>
        <span
          className={cn(
            'shrink-0 rounded px-1.5 py-0.5 text-2xs',
            source === 'server' ? 'bg-success/10 text-success' : 'bg-warning/10 text-warning'
          )}
          title={source === 'server' ? '服务端原生定义（OBJECT_DEFINITION / SHOW CREATE TABLE）' : '按表结构生成（服务端无原生定义）'}
        >
          {source === 'server' ? '服务端原生' : '结构生成'}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button variant="ghost" size="sm" className="h-6 px-2 text-2xs" onClick={copy}>
            {copied ? <CheckCircle2 size={11} /> : <Copy size={11} />}
            {copied ? '已复制' : '复制'}
          </Button>
          <Button variant="ghost" size="icon" className="h-6 w-6" onClick={close}>
            <X size={13} />
          </Button>
        </div>
      </div>

      {/* 内容 */}
      <div className="min-h-0 flex-1 overflow-auto">
        {loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-fg-subtle">
            <Loader2 size={14} className="animate-spin" /> 读取 DDL…
          </div>
        ) : error ? (
          <div className="p-3 text-xs text-danger">{error}</div>
        ) : (
          <SqlCode value={ddl} dialect={target.dialect ?? 'mssql'} fit className="h-full border-0" minHeight={120} />
        )}
      </div>
    </div>
  );
}
