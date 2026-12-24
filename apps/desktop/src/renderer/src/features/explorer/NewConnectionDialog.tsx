import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import type { ConnConfig, DbType } from '@dbstudio/shared';
import { defaultPort, displayDbType } from '@dbstudio/shared';
import { rpc, errorMessage } from '@/lib/rpc';

const DB_TYPES: DbType[] = ['mssql', 'mysql', 'mariadb'];

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: (conn: ConnConfig) => void;
  /** 编辑模式：传入已有连接 */
  editing?: ConnConfig;
}

export function NewConnectionDialog({ open, onClose, onSaved, editing }: Props) {
  const [type, setType] = useState<DbType>(editing?.type ?? 'mssql');
  const [name, setName] = useState(editing?.name ?? '');
  const [host, setHost] = useState(editing?.host ?? 'localhost');
  const [port, setPort] = useState(editing?.port ?? 1433);
  const [user, setUser] = useState(editing?.user ?? '');
  const [password, setPassword] = useState('');
  const [database, setDatabase] = useState(editing?.database ?? '');
  const [readOnly, setReadOnly] = useState(editing?.readOnly ?? false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 表单回填：useState 初值只在挂载时生效，
  // 编辑态（editing 变化 / 打开）必须同步一次
  useEffect(() => {
    if (!open) return;
    setType(editing?.type ?? 'mssql');
    setName(editing?.name ?? '');
    setHost(editing?.host ?? 'localhost');
    setPort(editing?.port ?? defaultPort(editing?.type ?? 'mssql'));
    setUser(editing?.user ?? '');
    setPassword('');
    setDatabase(editing?.database ?? '');
    setReadOnly(editing?.readOnly ?? false);
    setTestResult(null);
    setError(null);
  }, [open, editing]);

  if (!open) return null;

  const switchType = (t: DbType) => {
    setType(t);
    setPort(defaultPort(t));
    setTestResult(null);
  };

  const buildConfig = () => ({
    id: editing?.id ?? `conn-${Date.now().toString(36)}`,
    name: name.trim() || `${displayDbType(type)} @ ${host}`,
    type,
    host: host.trim(),
    port,
    user: user.trim(),
    database: database.trim() || undefined,
    readOnly,
  });

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const info = await rpc('conn.test', { ...buildConfig(), password } as never);
      setTestResult({
        ok: true,
        text: `${info.version.split('\n')[0]}${info.compatibilityLevel ? ` · 兼容级别 ${info.compatibilityLevel}` : ''} · ${info.latencyMs}ms`,
      });
    } catch (e) {
      setTestResult({ ok: false, text: errorMessage(e) });
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await rpc('conn.save', { ...buildConfig(), password } as never);
      onSaved(saved);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="w-[420px] rounded-lg border border-border bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // 输入框内回车直接保存（复选框/下拉除外）
          const tag = (e.target as HTMLElement).tagName;
          if (e.key === 'Enter' && tag === 'INPUT' && (e.target as HTMLInputElement).type !== 'checkbox') {
            e.preventDefault();
            void save();
          }
        }}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-fg">
            {editing ? `编辑连接 · ${editing.name}` : '新建连接'}
          </h2>
          <Button variant="ghost" size="icon" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>

        <div className="space-y-3 px-4 py-4">
          {/* 类型选择 */}
          <div className="flex gap-1.5">
            {DB_TYPES.map((t) => (
              <button
                key={t}
                className={cn(
                  'flex-1 rounded-md border px-2 py-1.5 text-xs transition-colors',
                  type === t
                    ? 'border-accent bg-accent/10 text-accent'
                    : 'border-border text-fg-muted hover:bg-surface-2'
                )}
                onClick={() => switchType(t)}
              >
                {displayDbType(t)}
              </button>
            ))}
          </div>

          <Field label="连接名">
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如：本地开发库"
            />
          </Field>

          <div className="grid grid-cols-[1fr_90px] gap-2">
            <Field label="主机">
              <input className="input" value={host} onChange={(e) => setHost(e.target.value)} />
            </Field>
            <Field label="端口">
              <input
                className="input"
                type="number"
                value={port}
                onChange={(e) => setPort(Number(e.target.value) || defaultPort(type))}
              />
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Field label="用户名">
              <input className="input" value={user} onChange={(e) => setUser(e.target.value)} />
            </Field>
            <Field label="密码">
              <input
                className="input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={editing ? '留空则不修改' : '保存时加密存储'}
              />
            </Field>
          </div>

          <Field label="默认数据库（可选）">
            <input
              className="input"
              value={database}
              onChange={(e) => setDatabase(e.target.value)}
            />
          </Field>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-muted">
            <input
              type="checkbox"
              checked={readOnly}
              onChange={(e) => setReadOnly(e.target.checked)}
              className="accent-accent"
            />
            只读连接（拦截写语句）
          </label>

          {testResult && (
            <div
              className={cn(
                'rounded px-2.5 py-1.5 text-xs',
                testResult.ok ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger'
              )}
            >
              {testResult.ok ? '连接成功：' : '连接失败：'}
              {testResult.text}
            </div>
          )}

          {error && <div className="rounded bg-danger/10 px-2.5 py-1.5 text-xs text-danger">{error}</div>}
        </div>

        <div className="flex items-center gap-2 border-t border-border px-4 py-3">
          <Button variant="outline" size="sm" onClick={() => void test()} disabled={testing}>
            {testing ? '测试中…' : '测试连接'}
          </Button>
          <div className="ml-auto flex gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button size="sm" onClick={() => void save()} disabled={saving}>
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-2xs font-medium text-fg-muted">{label}</span>
      {children}
    </label>
  );
}
