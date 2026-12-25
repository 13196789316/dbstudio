/**
 * 新建视图 / 函数 / 存储过程：名称 + 定义语句 → db.execute → 刷新树。
 * 定义语句按名称与方言生成模板，用户未改动时随名称自动重生成。
 */
import { useEffect, useState } from 'react';
import { X, Eye, Braces, Cog, Play, Loader2, AlertTriangle } from 'lucide-react';
import { Button } from '@dbstudio/ui-kit';
import { rpc, errorMessage } from '@/lib/rpc';
import { useSchemaVersion } from '@/stores/schema';

export type NewObjectKind = 'view' | 'function' | 'procedure';

interface Props {
  open: boolean;
  onClose: () => void;
  connId: string;
  database: string;
  dialect: 'mssql' | 'mysql';
  kind: NewObjectKind;
  /** 创建成功后刷新对应的数据库/分类节点 */
  onCreated: () => void;
}

const KIND_META: Record<
  NewObjectKind,
  { label: string; namePlaceholder: string }
> = {
  view: { label: '视图', namePlaceholder: '如 v_order_summary（不能含空格）' },
  function: { label: '函数', namePlaceholder: '如 fn_split（不能含空格）' },
  procedure: { label: '存储过程', namePlaceholder: '如 p_report（不能含空格）' },
};

function quoteIdent(dialect: 'mssql' | 'mysql', name: string): string {
  return dialect === 'mssql'
    ? `[${name.replace(/]/g, ']]')}]`
    : `\`${name.replace(/`/g, '``')}\``;
}

/** 生成建对象模板（MSSQL 不允许库名前缀，用连接当前库） */
function buildStatement(
  dialect: 'mssql' | 'mysql',
  kind: NewObjectKind,
  database: string,
  name: string
): string {
  const n = name.trim() || (kind === 'view' ? 'view_name' : kind === 'function' ? 'fn_name' : 'proc_name');
  const target =
    dialect === 'mssql'
      ? `${quoteIdent('mssql', 'dbo')}.${quoteIdent('mssql', n)}`
      : `${quoteIdent('mysql', database)}.${quoteIdent('mysql', n)}`;
  if (kind === 'view') {
    return `CREATE VIEW ${target} AS\nSELECT `;
  }
  if (kind === 'function') {
    return dialect === 'mssql'
      ? `CREATE FUNCTION ${target} ()\nRETURNS INT\nAS\nBEGIN\n  -- TODO\n  RETURN 0;\nEND`
      : `CREATE FUNCTION ${target} ()\nRETURNS INT\nBEGIN\n  -- TODO\n  RETURN 0;\nEND`;
  }
  return dialect === 'mssql'
    ? `CREATE PROC ${target}\nAS\nBEGIN\n  -- TODO\n  SELECT 1;\nEND`
    : `CREATE PROCEDURE ${target} ()\nBEGIN\n  -- TODO\n  SELECT 1;\nEND`;
}

/** 跳过前导注释/空白后的语句头校验 */
function isValidStatement(kind: NewObjectKind, sql: string): boolean {
  const stripped = sql.replace(/^(?:\s|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))*/, '');
  if (!/^CREATE\b/i.test(stripped)) return false;
  const head = stripped.slice(0, 160);
  if (kind === 'view') return /\bVIEW\b/i.test(head);
  if (kind === 'function') return /\bFUNCTION\b/i.test(head);
  return /\bPROC(EDURE)?\b/i.test(head);
}

export function NewObjectDialog({ open, onClose, connId, database, dialect, kind, onCreated }: Props) {
  const [name, setName] = useState('');
  const [sql, setSql] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invalidate = useSchemaVersion((s) => s.invalidate);

  // 名称变化时重生成模板（用户已手动改过语句则不动）
  useEffect(() => {
    if (!open || touched) return;
    setSql(buildStatement(dialect, kind, database, name));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, name, dialect, kind, database]);

  // 打开时重置
  useEffect(() => {
    if (open) {
      setName('');
      setTouched(false);
      setSql(buildStatement(dialect, kind, database, ''));
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, kind]);

  if (!open) return null;

  const meta = KIND_META[kind];
  const Icon = kind === 'view' ? Eye : kind === 'function' ? Braces : Cog;
  const nameOk = /^\S+$/.test(name.trim()) && name.trim().length <= 128;
  const sqlOk = isValidStatement(kind, sql);
  const canCreate = nameOk && sqlOk && !busy;

  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      await rpc('db.execute', { connId, sql });
      invalidate();
      onCreated();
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
            <Icon size={14} /> 新建{meta.label}
          </h2>
          <button className="rounded p-1 text-fg-subtle hover:bg-surface-2" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="flex flex-col gap-3 p-4">
          <label className="flex items-center gap-2 text-xs text-fg-muted">
            {meta.label}名
            <input
              className="input h-7 min-w-0 flex-1 px-2 text-xs"
              placeholder={meta.namePlaceholder}
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </label>

          <div className="flex flex-col gap-1">
            <span className="text-xs text-fg-muted">定义语句</span>
            <textarea
              className="input min-h-[200px] resize-y px-2 py-1.5 font-mono text-xs leading-relaxed"
              spellCheck={false}
              value={sql}
              onChange={(e) => {
                setTouched(true);
                setSql(e.target.value);
              }}
            />
            {!sqlOk && sql.trim().length > 0 && (
              <span className="flex items-center gap-1 text-2xs text-warning">
                <AlertTriangle size={11} /> 必须是 CREATE {kind === 'view' ? 'VIEW' : kind === 'function' ? 'FUNCTION' : 'PROC(EDURE)'} 语句（可带前导注释）
              </span>
            )}
          </div>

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
