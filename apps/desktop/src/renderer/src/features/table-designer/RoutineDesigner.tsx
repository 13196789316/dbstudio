/**
 * 存储过程 / 函数可视化设计器（对标 Navicat 的「函数/过程定义」面板）
 * 参数表（名称 / IN·OUT·INOUT / 类型 / 长度·精度 / 默认值）+ 返回类型 + 主体，
 * 自动生成 CREATE 定义；保存走确认执行。解析失败自动回退纯 SQL 编辑。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RefreshCw,
  Save,
  Plus,
  Trash2,
  Loader2,
  ShieldAlert,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Braces,
  Cog,
} from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import {
  buildRoutine,
  parseRoutine,
  planAlterDefinition,
  typeCatalog,
  type AlterPlan,
  type Dialect,
  type RoutineParam,
  type RoutineSignature,
  type TypeSpec,
} from '@dbstudio/sql-intel';
import { rpc, errorMessage } from '@/lib/rpc';
import type { TableRef } from '@/stores/workspace';
import { useSchemaVersion } from '@/stores/schema';
import { HSplitter } from '@/components/HSplitter';
import { SqlCode } from '@/components/SqlCode';
import { DefinitionDesigner } from './DefinitionDesigner';

interface Props {
  connId: string;
  table: TableRef;
  objectKind: 'function' | 'procedure';
  isNew?: boolean;
  dialect: Dialect;
}

type ParamMode = 'IN' | 'OUT' | 'INOUT';

const KIND_LABEL = { function: '函数', procedure: '存储过程' } as const;

/** 各方言允许的参数模式 */
function modeOptions(kind: 'function' | 'procedure', dialect: Dialect): ParamMode[] {
  if (kind === 'function') return ['IN'];
  return dialect === 'mssql' ? ['IN', 'OUT'] : ['IN', 'OUT', 'INOUT'];
}

function emptyDef(kind: 'function' | 'procedure'): RoutineSignature {
  return {
    name: '',
    kind,
    params: [],
    returnType: kind === 'function' ? { type: 'int' } : null,
    body:
      kind === 'function'
        ? 'BEGIN\n  -- TODO\n  RETURN 0;\nEND'
        : 'BEGIN\n  -- TODO\n  SELECT 1;\nEND',
  };
}

/** 类型选择器（复用类型目录） */
function TypeSelect({
  value,
  onChange,
  dialect,
}: {
  value: TypeSpec;
  onChange: (t: TypeSpec) => void;
  dialect: Dialect;
}) {
  const catalog = typeCatalog(dialect);
  const entry = catalog.find((t) => t.name === value.type);
  return (
    <div className="flex items-center gap-1">
      <select
        className="input h-6 w-[110px] px-1 text-xs"
        value={value.type}
        onChange={(e) => {
          const name = e.target.value;
          const ent = catalog.find((t) => t.name === name);
          onChange({
            type: name,
            length: ent?.hasLength ? 255 : undefined,
            precision: ent?.hasPrecision ? 18 : undefined,
            scale: ent?.hasPrecision ? 0 : undefined,
          });
        }}
      >
        {['int', 'decimal', 'string', 'date', 'binary', 'other'].map((g) => (
          <optgroup key={g} label={g}>
            {catalog
              .filter((t) => t.group === g)
              .map((t) => (
                <option key={t.name} value={t.name}>
                  {t.name}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
      {entry?.hasPrecision ? (
        <span className="flex gap-0.5">
          <input
            className="input h-6 w-9 px-0.5 text-2xs"
            type="number"
            value={value.precision ?? 18}
            onChange={(e) => onChange({ ...value, precision: Number(e.target.value) })}
          />
          <input
            className="input h-6 w-9 px-0.5 text-2xs"
            type="number"
            value={value.scale ?? 0}
            onChange={(e) => onChange({ ...value, scale: Number(e.target.value) })}
          />
        </span>
      ) : entry?.hasLength ? (
        <input
          className="input h-6 w-14 px-1 text-2xs"
          value={String(value.length ?? 255)}
          onChange={(e) =>
            onChange({
              ...value,
              length: e.target.value === 'max' ? 'max' : Number(e.target.value),
            })
          }
        />
      ) : (
        <span className="w-1 text-2xs text-fg-subtle">—</span>
      )}
    </div>
  );
}

export function RoutineDesigner({ connId, table, objectKind, isNew, dialect }: Props) {
  const [def, setDef] = useState<RoutineSignature | null>(null);
  const [original, setOriginal] = useState<string>('');
  const [newName, setNewName] = useState('');
  const [loading, setLoading] = useState(true);
  const [parseFailed, setParseFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<AlterPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const invalidate = useSchemaVersion((s) => s.invalidate);
  // 参数区/预览区高度（可拖拽调整；参数多时避免把主体挤出视口）
  const [paramsH, setParamsH] = useState(240);
  const [previewH, setPreviewH] = useState(120);
  // 拖拽可能与渲染同帧结束：增量同步写 ref，结束时按 ref 持久化
  const splitRef = useRef({ paramsH: 240, previewH: 120 });

  useEffect(() => {
    void window.dbapi
      ?.uiStateGet<{ paramsH?: number; previewH?: number }>('routineSplit')
      .then((s) => {
        if (s?.paramsH) {
          setParamsH(s.paramsH);
          splitRef.current.paramsH = s.paramsH;
        }
        if (s?.previewH) {
          setPreviewH(s.previewH);
          splitRef.current.previewH = s.previewH;
        }
      })
      .catch(() => undefined);
  }, []);
  const persistSplit = useCallback(() => {
    void window.dbapi?.uiStateSet('routineSplit', { ...splitRef.current });
  }, []);

  const dragParams = useCallback((dy: number) => {
    const n = Math.min(Math.max(splitRef.current.paramsH + dy, 120), window.innerHeight - 280);
    splitRef.current.paramsH = n;
    setParamsH(n);
  }, []);
  const dragPreview = useCallback((dy: number) => {
    const n = Math.min(Math.max(splitRef.current.previewH - dy, 48), 260);
    splitRef.current.previewH = n;
    setPreviewH(n);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setParseFailed(false);
    setPlan(null);
    if (isNew) {
      setDef(emptyDef(objectKind));
      setNewName('');
      setOriginal(JSON.stringify(emptyDef(objectKind)));
      setLoading(false);
      return;
    }
    try {
      const res = await rpc('table.getDdl', { connId, table });
      const parsed = parseRoutine(res.ddl, dialect);
      if (!parsed || parsed.kind !== objectKind) {
        // 解析不了（复杂特性/加密等）→ 回退纯 SQL 编辑
        setParseFailed(true);
        setDef(null);
        return;
      }
      setDef(parsed);
      setOriginal(JSON.stringify({ ...parsed, name: parsed.name }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [connId, table, isNew, objectKind, dialect]);

  useEffect(() => {
    void load();
  }, [load]);

  const effDef: RoutineSignature | null = useMemo(() => {
    if (!def) return null;
    return isNew ? { ...def, name: newName.trim() || def.name } : def;
  }, [def, newName, isNew]);

  const nameOk = !isNew || (/^\S+$/.test(newName.trim()) && newName.trim().length <= 128);
  const dirty = isNew ? !!newName.trim() : !!effDef && JSON.stringify(effDef) !== original;
  const createSql = effDef ? buildRoutine(effDef, dialect, table) : '';

  const updateParam = (i: number, patch: Partial<RoutineParam>) =>
    setDef((d) =>
      d ? { ...d, params: d.params.map((p, k) => (k === i ? { ...p, ...patch } : p)) } : d
    );

  /** 保存第一步：生成将执行的语句 */
  const preview = () => {
    if (!effDef || !createSql) return;
    setNotice(null);
    setPlan(
      isNew
        ? { statements: [createSql], label: `新建${KIND_LABEL[objectKind]} ${effDef.name}` }
        : planAlterDefinition(createSql, dialect, table)
    );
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

  // 解析失败 → 纯 SQL 编辑（DefinitionDesigner）
  if (parseFailed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-warning/30 bg-warning/5 px-3 text-2xs text-warning">
          <AlertTriangle size={11} /> 无法解析为参数表（定义可能含复杂特性），已回退为 SQL 编辑
        </div>
        <DefinitionDesigner
          connId={connId}
          table={table}
          objectKind={objectKind}
          dialect={dialect}
        />
      </div>
    );
  }

  const Icon = objectKind === 'function' ? Braces : Cog;
  const modes = modeOptions(objectKind, dialect);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 工具栏 */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
        <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} /> 刷新
        </Button>
        {isNew && (
          <label className="flex items-center gap-1.5 text-2xs text-fg-muted">
            名称
            <input
              className="input h-7 w-44 px-2 text-xs"
              placeholder={objectKind === 'function' ? '如 fn_split' : '如 p_report'}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </label>
        )}
        <Button size="sm" onClick={preview} disabled={!dirty || !effDef || !nameOk || loading}>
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
          <span className="flex items-center gap-1">
            <Icon size={12} />
            {isNew ? `新建${KIND_LABEL[objectKind]}` : `${table.schema ? `${table.schema}.` : ''}${table.table}`}
            {effDef ? ` · ${effDef.params.length} 个参数` : ''}
          </span>
        </div>
      </div>

      {notice?.kind === 'err' && (
        <div className="anim-slide-in-down border-b border-danger/30 bg-danger/5 px-3 py-1.5 text-2xs text-danger">
          {notice.text}
        </div>
      )}

      {/* 执行确认 */}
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
          <pre className="selectable max-h-36 overflow-auto whitespace-pre-wrap rounded border border-border bg-surface px-2 py-1.5 font-mono text-2xs text-fg">
            {plan.statements.join('\n;\n')}
          </pre>
          <div className="mt-1.5 flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-6 px-2 text-2xs"
              onClick={() => setPlan(null)}
              disabled={busy}
            >
              返回修改
            </Button>
            <Button size="sm" className="h-6 px-2 text-2xs" onClick={() => void execute()} disabled={busy}>
              {busy ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />} 确认执行
            </Button>
          </div>
        </div>
      )}

      {error ? (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-danger">
          {error}
        </div>
      ) : loading || !effDef ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-fg-subtle">
          <Loader2 size={16} className="animate-spin" />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* 参数表（定高可调，内部滚动） */}
          <div className="shrink-0 overflow-hidden" style={{ height: paramsH }}>
            <div className="h-full overflow-y-auto px-3 pt-2">
            <div className="mb-1 flex items-center gap-2">
              <span className="text-xs font-medium text-fg">参数</span>
              <button
                className="flex items-center gap-1 rounded border border-dashed border-border px-2 py-0.5 text-2xs text-accent hover:bg-surface-2"
                onClick={() =>
                  setDef((d) =>
                    d
                      ? {
                          ...d,
                          params: [
                            ...d.params,
                            {
                              name: `p${d.params.length + 1}`,
                              mode: 'IN',
                              type: 'int',
                            },
                          ],
                        }
                      : d
                  )
                }
              >
                <Plus size={11} /> 添加参数
              </button>
              {objectKind === 'function' && (effDef.returnRaw || effDef.returnType) && (
                <span className="ml-auto flex items-center gap-1.5 text-2xs text-fg-muted">
                  返回类型
                  {effDef.returnRaw ? (
                    <input
                      className="input h-6 w-[300px] px-1.5 text-2xs"
                      value={effDef.returnRaw}
                      readOnly
                      title="复杂返回子句（表值函数等，原文保留）"
                    />
                  ) : (
                    <TypeSelect
                      value={effDef.returnType!}
                      dialect={dialect}
                      onChange={(t) => setDef((d) => (d ? { ...d, returnType: t } : d))}
                    />
                  )}
                </span>
              )}
            </div>

            <table className="w-full text-xs">
              <thead className="text-2xs text-fg-muted">
                <tr className="border-b border-border">
                  <th className="px-2 py-1 text-left">名称</th>
                  <th className="w-[110px] px-2 py-1 text-left">模式</th>
                  <th className="w-[190px] px-2 py-1 text-left">类型</th>
                  <th className="w-[160px] px-2 py-1 text-left">默认值</th>
                  <th className="w-8" />
                </tr>
              </thead>
              <tbody>
                {effDef.params.map((p, i) => (
                  <tr key={i} className="border-b border-border/50 hover:bg-surface-2/40">
                    <td className="px-2 py-1">
                      <input
                        className="input h-6 px-1.5 text-xs"
                        value={p.name}
                        onChange={(e) => updateParam(i, { name: e.target.value })}
                      />
                    </td>
                    <td className="px-2 py-1">
                      <select
                        className="input h-6 px-1 text-xs"
                        value={modes.includes(p.mode) ? p.mode : 'IN'}
                        disabled={modes.length === 1}
                        title={modes.length === 1 ? '该方言下参数固定为 IN' : undefined}
                        onChange={(e) => updateParam(i, { mode: e.target.value as ParamMode })}
                      >
                        {modes.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-1">
                      <TypeSelect
                        value={p}
                        dialect={dialect}
                        onChange={(t) => updateParam(i, t)}
                      />
                    </td>
                    <td className="px-2 py-1">
                      {dialect === 'mssql' && objectKind === 'procedure' ? (
                        <input
                          className="input h-6 px-1.5 text-xs"
                          placeholder="无"
                          value={p.defaultValue ?? ''}
                          onChange={(e) => updateParam(i, { defaultValue: e.target.value || null })}
                        />
                      ) : (
                        <span className="text-2xs text-fg-subtle">—</span>
                      )}
                    </td>
                    <td className="px-1 text-center">
                      <button
                        className="rounded p-1 text-danger hover:bg-danger/10"
                        title="删除参数"
                        onClick={() =>
                          setDef((d) =>
                            d ? { ...d, params: d.params.filter((_, k) => k !== i) } : d
                          )
                        }
                      >
                        <Trash2 size={11} />
                      </button>
                    </td>
                  </tr>
                ))}
                {effDef.params.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-2 py-2 text-center text-2xs text-fg-subtle">
                      暂无参数，点「添加参数」增加
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            </div>
          </div>
          <HSplitter onDelta={dragParams} onDragEnd={persistSplit} />

          {/* 主体 */}
          <div className="flex min-h-0 flex-1 flex-col px-3 pb-2 pt-2">
            <div className="mb-1 text-xs font-medium text-fg">主体</div>
            <SqlCode
              value={effDef.body}
              onChange={(v) => setDef((d) => (d ? { ...d, body: v } : d))}
              dialect={dialect}
              fit
              className="min-h-0 flex-1 border-0"
              minHeight={120}
            />
          </div>

          <HSplitter onDelta={dragPreview} onDragEnd={persistSplit} />

          {/* SQL 预览（定高可调） */}
          <div
            className="shrink-0 overflow-hidden border-t border-border bg-surface-2"
            style={{ height: previewH }}
          >
            <div className="flex h-full flex-col px-3 py-1.5">
              <div className="mb-0.5 shrink-0 text-2xs text-fg-subtle">生成的定义</div>
              <SqlCode
                value={createSql || '-- （填写名称后生成）'}
                dialect={dialect}
                fit
                className="min-h-0 flex-1 border-0 bg-transparent"
                minHeight={48}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
