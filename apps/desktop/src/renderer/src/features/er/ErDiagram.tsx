/**
 * ER 图（P2）：React Flow 画布 + 分层自动布局
 * - 表节点显示列与主键标记
 * - 外键连线：被引用表（左）→ 引用表（右）
 * - 双击表节点打开数据表
 */
import { useCallback, useEffect, useState } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  Handle,
  Position,
  useNodesState,
  useEdgesState,
  type Node,
  type Edge,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { RefreshCw, Loader2, AlertTriangle, Layout as LayoutIcon, Maximize2, Table2 } from 'lucide-react';
import { Button, cn } from '@dbstudio/ui-kit';
import type { ErGraph } from '@dbstudio/shared';
import { layoutErGraph, estimateTableHeight } from '@dbstudio/sql-intel';
import { rpc, errorMessage } from '@/lib/rpc';
import { useWorkspace, type TableRef } from '@/stores/workspace';

interface Props {
  connId: string;
  database: string;
  /** 只画这些表；不传则自动选取 */
  tables?: string[];
}

interface TableNodeData {
  label: string;
  schema?: string;
  columns: { name: string; type: string; pk: boolean }[];
  [key: string]: unknown;
}

function TableNode({ data }: NodeProps<Node<TableNodeData>>) {
  const cols = data.columns;
  const shown = cols.slice(0, 12);
  return (
    <div className="rounded-md border border-border bg-surface shadow-lg">
      <Handle type="target" position={Position.Left} className="!bg-accent" />
      <div className="flex items-center gap-1.5 rounded-t-md border-b border-border bg-accent/10 px-2.5 py-1.5">
        <Table2 size={12} className="shrink-0 text-accent" />
        <span className="truncate text-xs font-semibold text-fg">{data.label}</span>
        {cols.length > 12 && (
          <span className="ml-auto text-2xs text-fg-subtle">+{cols.length - 12}</span>
        )}
      </div>
      <div className="max-h-[230px] overflow-hidden px-2.5 py-1.5">
        {shown.map((c) => (
          <div key={c.name} className="flex items-center gap-2 py-0.5 text-2xs">
            <span className={cn('w-2 shrink-0 text-center', c.pk ? 'text-warning' : 'transparent')}>
              {c.pk ? '◆' : ''}
            </span>
            <span className="min-w-0 flex-1 truncate text-fg">{c.name}</span>
            <span className="shrink-0 truncate text-fg-subtle">{c.type}</span>
          </div>
        ))}
      </div>
      <Handle type="source" position={Position.Right} className="!bg-accent" />
    </div>
  );
}

const nodeTypes = { table: TableNode };

export function ErDiagram({ connId, database, tables }: Props) {
  const [graph, setGraph] = useState<ErGraph | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const openTab = useWorkspace((s) => s.openTab);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const g = await rpc('meta.erGraph', {
        connId,
        database,
        tables: tables as never,
        limit: tables ? undefined : 40,
      });
      setGraph(g);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [connId, database, tables]);

  useEffect(() => {
    void load();
  }, [load]);

  // 布局：把 ErGraph 转成 React Flow 节点/边
  const build = useCallback(() => {
    if (!graph) return;
    const heightOf = (t: string) =>
      estimateTableHeight(graph.tables.find((x) => x.name === t)?.columns.length ?? 1);
    const { positions } = layoutErGraph(
      graph.tables.map((t) => t.name),
      graph.relations.map((r) => ({ from: r.fromTable, to: r.toTable })),
      heightOf
    );

    const ns: Node[] = graph.tables.map((t) => ({
      id: t.name,
      type: 'table',
      position: positions[t.name] ?? { x: 0, y: 0 },
      data: { label: t.name, schema: t.schema, columns: t.columns },
    }));

    const es: Edge[] = graph.relations.map((r, i) => ({
      id: r.name || `fk-${i}`,
      // 被引用表（左）→ 引用表（右）
      source: r.toTable,
      target: r.fromTable,
      label: r.fromColumns.join(', '),
      type: 'smoothstep',
      animated: true,
      style: { stroke: 'rgb(var(--c-accent))', strokeWidth: 1.5 },
      labelStyle: { fill: 'rgb(var(--c-fg-muted))', fontSize: 10 },
      labelBgStyle: { fill: 'rgb(var(--c-surface))' },
    }));

    setNodes(ns);
    setEdges(es);
  }, [graph, setNodes, setEdges]);

  useEffect(() => {
    build();
  }, [build]);

  const openTable = useCallback(
    (name: string, schema?: string) => {
      const ref: TableRef = { database, schema, table: name };
      openTab({
        id: `table-${connId}-${database}-${schema ?? ''}-${name}`,
        title: name,
        kind: 'table',
        connId,
        sql: '',
        table: ref,
      });
    },
    [connId, database, openTab]
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 工具栏 */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
        <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} /> 刷新
        </Button>
        <Button variant="ghost" size="sm" onClick={build} disabled={!graph}>
          <LayoutIcon size={12} /> 重新布局
        </Button>
        <div className="ml-auto flex items-center gap-2 text-2xs text-fg-muted">
          {graph && (
            <>
              <span>
                {database} · {graph.tables.length} 表 · {graph.relations.length} 外键
              </span>
              {graph.omitted > 0 && (
                <span className="flex items-center gap-1 text-warning" title="大库只展示部分表，可右键指定表生成">
                  <AlertTriangle size={11} /> 另有 {graph.omitted} 表未展示
                </span>
              )}
            </>
          )}
          <span className="flex items-center gap-1 text-fg-subtle">
            <Maximize2 size={10} /> 拖拽移动 · 滚轮缩放 · 双击表打开数据
          </span>
        </div>
      </div>

      <div className="min-h-0 flex-1">
        {error ? (
          <div className="flex h-full items-center justify-center text-xs text-danger">{error}</div>
        ) : loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-fg-subtle">
            <Loader2 size={14} className="animate-spin" /> 加载表结构与外键…
          </div>
        ) : graph && graph.tables.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-fg-subtle">
            该库没有表
          </div>
        ) : (
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDoubleClick={(_, n) =>
              openTable(String(n.data.label), n.data.schema as string | undefined)
            }
            fitView
            fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
            minZoom={0.15}
            proOptions={{ hideAttribution: true }}
            className="bg-bg"
          >
            <Background color="rgb(var(--c-border))" gap={18} />
            <Controls showInteractive={false} />
            <MiniMap
              pannable
              zoomable
              nodeColor={() => 'rgb(var(--c-accent) / 0.5)'}
              maskColor="rgb(var(--c-bg) / 0.7)"
            />
          </ReactFlow>
        )}
      </div>
    </div>
  );
}
