/**
 * 执行计划树（P1）：操作符嵌套 + 成本条 + 关键指标 + 告警
 */
import { AlertTriangle, GitBranch } from 'lucide-react';
import { cn } from '@dbstudio/ui-kit';
import type { PlanNode } from '@dbstudio/shared';

interface Props {
  nodes: PlanNode[];
  dialect: 'mssql' | 'mysql' | 'pg';
  durationMs?: number;
}

export function PlanView({ nodes, dialect, durationMs }: Props) {
  if (nodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-fg-subtle">
        无执行计划
      </div>
    );
  }
  return (
    <div className="h-full overflow-auto p-3">
      <div className="mb-2 flex items-center gap-3 text-2xs text-fg-subtle">
        <span className="flex items-center gap-1">
          <GitBranch size={11} /> 预估执行计划（不执行查询）
        </span>
        <span>{dialect === 'mssql' ? 'SQL Server · SHOWPLAN_XML' : 'MySQL · EXPLAIN'}</span>
        {durationMs != null && <span>解析 {durationMs}ms</span>}
      </div>
      <div className="space-y-0.5">
        {nodes.map((n, i) => (
          <PlanRow key={i} node={n} depth={0} />
        ))}
      </div>
    </div>
  );
}

function PlanRow({ node, depth }: { node: PlanNode; depth: number }) {
  return (
    <div>
      <div
        className="group flex items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-2"
        style={{ marginLeft: depth * 22 }}
      >
        {/* 成本条 */}
        <div className="h-4 w-24 shrink-0 overflow-hidden rounded bg-surface-3">
          <div
            className={cn('h-full rounded transition-all', costColor(node.cost))}
            style={{ width: `${Math.max(3, Math.round((node.cost ?? 0) * 100))}%` }}
            title={`成本占比 ${Math.round((node.cost ?? 0) * 100)}%`}
          />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-xs font-medium text-fg">{node.label}</span>
            {node.detail && (
              <span className="truncate text-2xs text-fg-muted">{node.detail}</span>
            )}
            {node.warning && (
              <span
                className="flex shrink-0 items-center gap-1 rounded bg-warning/10 px-1.5 py-0.5 text-2xs text-warning"
                title={node.warning}
              >
                <AlertTriangle size={9} /> {node.warning}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-fg-subtle">
            {node.metrics.map((m) => (
              <span key={m.name} className={cn(m.warn && 'text-warning')}>
                {m.name}
                <span className="ml-1 font-mono text-fg-muted">{m.value}</span>
              </span>
            ))}
          </div>
        </div>
      </div>

      {node.children.map((c, i) => (
        <PlanRow key={i} node={c} depth={depth + 1} />
      ))}
    </div>
  );
}

function costColor(cost?: number): string {
  const c = cost ?? 0;
  if (c >= 0.5) return 'bg-danger/70';
  if (c >= 0.2) return 'bg-warning/70';
  return 'bg-accent/60';
}
