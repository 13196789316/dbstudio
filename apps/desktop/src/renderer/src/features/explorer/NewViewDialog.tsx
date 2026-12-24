/**
 * 新增视图：名称 + SELECT 语句 → CREATE VIEW → db.execute → 刷新树
 */
import { useState } from 'react';
import { X, Eye, Play, Loader2, AlertTriangle } from 'lucide-react';
import { Button } from '@dbstudio/ui-kit';
import { rpc, errorMessage } from '@/lib/rpc';
import { useSchemaVersion } from '@/stores/schema';

interface Props {
  open: boolean;
  onClose: () => void;
  connId: string;
  database: string;
  dialect: 'mssql' | 'mysql';
  /** 创建成功后刷新对应的数据库节点 */
  onCreated: () => void;
}

function quoteIdent(dialect: 'mssql' | 'mysql', name: string): string {
  return dialect === 'mssql'
    ? `[${name.replace(/]/g, ']]')}]`
    : `\`${name.replace(/`/g, '``')}\``;
}

export function NewViewDialog({ open, onClose, connId, database, dialect, onCreated }: Props) {
  const [name, setName] = useState('');
  const [selectSql, setSelectSql] = useState('SELECT ');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invalidate = useSchemaVersion((s) => s.invalidate);

  if (!open) return null;

  const nameOk = /^\S+$/.test(name.trim()) && name.trim().length <= 128;
  const selectOk = /^\s*(SELECT|WITH)\b/i.test(selectSql.trim());
  const canCreate = nameOk && selectOk && !busy;

  // MSSQL 的 CREATE VIEW 不允许库名前缀（用连接的当前库）；MySQL 需要限定库名
  const target =
    dialect === 'mssql'
      ? `${quoteIdent('mssql', 'dbo')}.${quoteIdent('mssql', name.trim())}`
      : `${quoteIdent('mysql', database)}.${quoteIdent('mysql', name.trim())}`;
  const fullSql = `CREATE VIEW ${target} AS\n${selectSql.trim().replace(/;+\s*$/, '')};`;

  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      await rpc('db.execute', { connId, sql: fullSql });
      invalidate();
      onCreated();
      // 重置后关闭
      setName('');
      setSelectSql('SELECT ');
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="flex w-[640px] flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-fg">
            <Eye size={14} /> 新增视图
          </h2>
          <button className="rounded p-1 text-fg-subtle hover:bg-surface-2" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="flex flex-col gap-3 p-4">
          <label className="flex items-center gap-2 text-xs text-fg-muted">
            视图名
            <input
              className="input h-7 min-w-0 flex-1 px-2 text-xs"
              placeholder="如 v_order_summary（不能含空格）"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </label>

          <div className="flex flex-col gap-1">
            <span className="text-xs text-fg-muted">SELECT 语句</span>
            <textarea
              className="input min-h-[160px] resize-y px-2 py-1.5 font-mono text-xs leading-relaxed"
              spellCheck={false}
              value={selectSql}
              onChange={(e) => setSelectSql(e.target.value)}
            />
            {!selectOk && selectSql.trim().length > 0 && (
              <span className="flex items-center gap-1 text-2xs text-warning">
                <AlertTriangle size={11} /> 必须以 SELECT 或 WITH（CTE）开头
              </span>
            )}
          </div>

          {/* 生成语句预览 */}
          {nameOk && (
            <div className="rounded border border-border bg-surface-2 px-3 py-2">
              <div className="mb-1 text-2xs text-fg-subtle">将执行</div>
              <pre className="selectable overflow-x-auto whitespace-pre-wrap font-mono text-2xs text-fg">
                {fullSql}
              </pre>
            </div>
          )}

          {error && (
            <div className="rounded border border-danger/40 bg-danger/5 px-3 py-2 text-2xs text-danger">
              {error}
            </div>
          )}
        </div>

        <div className="flex h-12 shrink-0 items-center justify-end gap-2 border-t border-border px-4">
          <Button variant="outline" size="md" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button size="md" onClick={() => void create()} disabled={!canCreate}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} 创建
          </Button>
        </div>
      </div>
    </div>
  );
}
