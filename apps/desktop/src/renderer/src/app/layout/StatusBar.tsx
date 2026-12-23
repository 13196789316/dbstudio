import { useEffect, useState } from 'react';
import { Activity, CheckCircle2, XCircle, Loader2 } from 'lucide-react';
import { rpc } from '@/lib/rpc';
import { useTheme } from '@/stores/theme';
import type { SysPingResult } from '@dbstudio/shared';

export function StatusBar() {
  const [ping, setPing] = useState<SysPingResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const { mode } = useTheme();

  const check = async () => {
    setChecking(true);
    try {
      setPing(await rpc('sys.ping', undefined));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void check();
    const t = setInterval(() => void check(), 15_000);
    return () => clearInterval(t);
  }, []);

  return (
    <footer className="flex h-7 shrink-0 items-center gap-4 border-t border-border bg-surface px-3 text-2xs text-fg-muted">
      {/* IPC / DbHost 健康 */}
      <div className="flex items-center gap-1.5">
        {checking && !ping ? (
          <Loader2 size={11} className="animate-spin text-fg-subtle" />
        ) : error ? (
          <XCircle size={11} className="text-danger" />
        ) : ping?.dbhostAlive ? (
          <CheckCircle2 size={11} className="text-success" />
        ) : (
          <XCircle size={11} className="text-warning" />
        )}
        <span>IPC</span>
      </div>

      {ping && (
        <>
          <span className="flex items-center gap-1">
            <Activity size={11} className="text-fg-subtle" />
            main pid {ping.mainPid}
          </span>
          <span className={ping.dbhostAlive ? 'text-fg-muted' : 'text-warning'}>
            dbhost {ping.dbhostPid ? `pid ${ping.dbhostPid}` : '未启动'}
          </span>
        </>
      )}

      {error && <span className="text-danger">{error}</span>}

      <div className="ml-auto flex items-center gap-4">
        <span>
          主题：
          {mode === 'system' ? '跟随系统' : mode === 'dark' ? '深色' : '浅色'}
        </span>
        <span className="text-fg-subtle">v0.1.0 · M0 骨架</span>
      </div>
    </footer>
  );
}
