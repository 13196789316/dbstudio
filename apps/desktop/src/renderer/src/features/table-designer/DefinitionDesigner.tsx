/**
 * 定义设计器：视图 / 函数 / 存储过程
 * 加载服务端定义 → 编辑 SQL → CREATE→ALTER（或 OR REPLACE / DROP+CREATE）→ 确认执行。
 * 表的结构设计走 TableDesigner（列网格），这里不适用。
 */
import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Save, Loader2, AlertTriangle, ShieldAlert, CheckCircle2, XCircle } from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import { planAlterDefinition, type AlterPlan } from '@dbstudio/sql-intel';
import { rpc, errorMessage } from '@/lib/rpc';
import type { TableRef } from '@/stores/workspace';
import { useSchemaVersion } from '@/stores/schema';

interface Props {
  connId: string;
  table: TableRef;
  objectKind: 'view' | 'function' | 'procedure';
  dialect: 'mssql' | 'mysql' | 'pg';
}

const KIND_LABEL: Record<Props['objectKind'], string> = {
  view: '视图',
  function: '函数',
  procedure: '存储过程',
};

export function DefinitionDesigner({ connId, table, objectKind, dialect }: Props) {
  const [sql, setSql] = useState('');
  const [original, setOriginal] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<AlterPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const invalidate = useSchemaVersion((s) => s.invalidate);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setPlan(null);
    try {
      const res = await rpc('table.getDdl', { connId, table });
      // 视图/函数/过程拿不到服务端定义时，驱动会按列结构生成伪 CREATE TABLE——
      // 那不是可编辑的定义（保存会被转成非法 ALTER），直接拒绝而不是展示错误内容
      if (res.source === 'generated') {
        setSql('');
        setOriginal('');
        setError(
          `无法获取${KIND_LABEL[objectKind]}的服务端定义（可能已加密或无 VIEW DEFINITION 权限），不提供生成的伪定义以免误执行`
        );
        return;
      }
      setSql(res.ddl);
      setOriginal(res.ddl);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [connId, table, objectKind]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = sql !== original;

  /** 第一步：生成将执行的语句（展示确认） */
  const preview = () => {
    setNotice(null);
    setPlan(planAlterDefinition(sql, dialect, table));
  };

  /** 第二步：按序执行 */
  const execute = async () => {
    if (!plan) return;
    setBusy(true);
    setNotice(null);
    try {
      for (const stmt of plan.statements) {
        await rpc('db.execute', { connId, sql: stmt });
      }
      setNotice({ kind: 'ok', text: `已执行 ${plan.statements.length} 条语句` });
      invalidate();
      await load();
    } catch (e) {
      setNotice({ kind: 'err', text: errorMessage(e) });
    } finally {
      setBusy(false);
      setPlan(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 工具栏 */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
        <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} /> 刷新
        </Button>
        <Button size="sm" onClick={preview} disabled={!dirty || loading || !sql.trim()}>
          <Save size={12} /> 保存{dirty ? ' (有改动)' : ''}
        </Button>

        <div className="ml-auto flex items-center gap-2 text-2xs text-fg-muted">
          {notice && (
            <span
              className={cn(
                'flex items-center gap-1',
                notice.kind === 'ok' ? 'text-success' : 'text-danger'
              )}
            >
              {notice.kind === 'ok' ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
              {notice.text}
            </span>
          )}
          <span>
            {KIND_LABEL[objectKind]}: {table.schema ? `${table.schema}.` : ''}
            {table.table}
          </span>
        </div>
      </div>

      {notice?.kind === 'err' && (
        <div className="anim-slide-in-down border-b border-danger/30 bg-danger/5 px-3 py-1.5 text-2xs text-danger">
          {notice.text}
        </div>
      )}

      {/* 执行确认（显示将跑的语句） */}
      {plan && (
        <div className="anim-slide-in-down shrink-0 border-b border-border bg-warning/5 px-3 py-2">
          <div className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-warning">
            <ShieldAlert size={12} /> 确认执行 · {plan.label}（{plan.statements.length} 条）
          </div>
          {plan.danger && (
            <div className="mb-1.5 flex items-start gap-1 text-2xs text-warning">
              <AlertTriangle size={11} className="mt-0.5 shrink-0" /> {plan.danger}
            </div>
          )}
          <pre className="selectable max-h-40 overflow-auto whitespace-pre-wrap rounded border border-border bg-surface px-2 py-1.5 font-mono text-2xs text-fg">
            {plan.statements.join('\n;\n')}
          </pre>
          <div className="mt-1.5 flex justify-end gap-2">
            <Button variant="outline" size="sm" className="h-6 px-2 text-2xs" onClick={() => setPlan(null)} disabled={busy}>
              返回修改
            </Button>
            <Button size="sm" className="h-6 px-2 text-2xs" onClick={() => void execute()} disabled={busy}>
              {busy ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />} 确认执行
            </Button>
          </div>
        </div>
      )}

      {/* 定义编辑区 */}
      <div className="min-h-0 flex-1">
        {error ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-xs text-danger">
            {error}
          </div>
        ) : loading ? (
          <div className="flex h-full items-center justify-center text-fg-subtle">
            <Loader2 size={16} className="animate-spin" />
          </div>
        ) : (
          <textarea
            className="h-full w-full resize-none border-0 bg-surface px-4 py-3 font-mono text-xs leading-relaxed text-fg outline-none"
            spellCheck={false}
            value={sql}
            onChange={(e) => setSql(e.target.value)}
          />
        )}
      </div>

      {/* 底部说明 */}
      <div className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-surface-2 px-3 text-2xs text-fg-subtle">
        <span>
          保存时自动转换：
          {dialect === 'mssql'
            ? 'CREATE → ALTER（兼容 2008 R2）'
            : objectKind === 'view'
              ? 'CREATE → CREATE OR REPLACE'
              : 'DROP IF EXISTS + CREATE（同名重建）'}
        </span>
      </div>
    </div>
  );
}
