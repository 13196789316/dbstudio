/**
 * ER 图自动布局（纯函数，可测）
 *
 * 思路：
 *  1. 按外键连通性分连通分量
 *  2. 分量内按 FK 方向分层（被引用表在上层，引用表在下层）——最长路径定层
 *  3. 同层按邻居重心排序，减少交叉
 *  4. 分量之间横向排布
 */

export interface ErEdge {
  from: string;
  to: string;
}

export interface LayoutPosition {
  x: number;
  y: number;
}

export interface LayoutOptions {
  /** 节点宽 */
  nodeWidth?: number;
  /** 层间距（含节点宽） */
  layerGap?: number;
  /** 同层节点间距（按估算高度） */
  vGap?: number;
}

export interface LayoutResult {
  positions: Record<string, LayoutPosition>;
  /** 每个表所在的层（同分量内），便于调试 */
  layers: Record<string, number>;
}

const DEFAULTS = { nodeWidth: 240, layerGap: 320, vGap: 36 };

/**
 * tables: 全部表名（顺序影响同层排序的稳定性）
 * edges: from 引用 to（from 的外键指向 to）
 * heightOf: 表的估算渲染高度（列数相关）
 */
export function layoutErGraph(
  tables: string[],
  edges: ErEdge[],
  heightOf: (table: string) => number,
  opts: LayoutOptions = {}
): LayoutResult {
  const o = { ...DEFAULTS, ...opts };
  const positions: Record<string, LayoutPosition> = {};
  const layers: Record<string, number> = {};
  if (tables.length === 0) return { positions, layers };

  // 邻接表（无向，用于连通分量）+ 有向（用于定层）
  const undirected = new Map<string, Set<string>>();
  const parents = new Map<string, Set<string>>(); // to ← from（from 引用 to）
  for (const t of tables) {
    undirected.set(t, new Set());
    parents.set(t, new Set());
  }
  for (const e of edges) {
    if (!undirected.has(e.from) || !undirected.has(e.to) || e.from === e.to) continue;
    undirected.get(e.from)!.add(e.to);
    undirected.get(e.to)!.add(e.from);
    parents.get(e.from)!.add(e.to);
  }

  // 1. 连通分量（按输入顺序稳定遍历）
  const seen = new Set<string>();
  const components: string[][] = [];
  for (const t of tables) {
    if (seen.has(t)) continue;
    const comp: string[] = [];
    const stack = [t];
    seen.add(t);
    while (stack.length) {
      const cur = stack.pop()!;
      comp.push(cur);
      for (const nb of undirected.get(cur) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          stack.push(nb);
        }
      }
    }
    // 保持输入顺序
    comp.sort((a, b) => tables.indexOf(a) - tables.indexOf(b));
    components.push(comp);
  }

  // 2/3. 分量内定层 + 同层排序
  let cursorX = 0;
  for (const comp of components) {
    const layerOf = longestPathLayers(comp, parents);
    for (const t of comp) layers[t] = layerOf.get(t) ?? 0;

    // 同层分组（保持输入顺序）
    const maxLayer = Math.max(...comp.map((t) => layerOf.get(t) ?? 0));
    const layerNodes: string[][] = [];
    for (let i = 0; i <= maxLayer; i++) layerNodes.push([]);
    for (const t of comp) layerNodes[layerOf.get(t) ?? 0].push(t);

    // 重心排序（一次自顶向下 + 一次自底向上）
    orderByBarycenter(layerNodes, parents, true);
    orderByBarycenter(layerNodes, parents, false);

    // 4. 坐标
    let compMaxWidth = 0;
    for (let li = 0; li < layerNodes.length; li++) {
      const nodes = layerNodes[li];
      let y = 0;
      for (const t of nodes) {
        positions[t] = { x: cursorX + li * o.layerGap, y };
        y += heightOf(t) + o.vGap;
      }
      compMaxWidth = Math.max(compMaxWidth, (nodes.length ? 1 : 0) * o.nodeWidth);
    }
    cursorX += maxLayer * o.layerGap + o.nodeWidth + o.layerGap;
    void compMaxWidth;
  }

  return { positions, layers };
}

/** 最长路径定层：被引用表层号小，引用它的层号 = max(parent)+1 */
function longestPathLayers(
  comp: string[],
  parents: Map<string, Set<string>>
): Map<string, number> {
  const layer = new Map<string, number>();
  const inComp = new Set(comp);
  const visiting = new Set<string>();

  const depth = (t: string): number => {
    const cached = layer.get(t);
    if (cached !== undefined) return cached;
    if (visiting.has(t)) return 0; // 环：断开
    visiting.add(t);
    let max = -1;
    for (const p of parents.get(t) ?? []) {
      if (!inComp.has(p)) continue;
      max = Math.max(max, depth(p));
    }
    visiting.delete(t);
    const v = max + 1;
    layer.set(t, v);
    return v;
  };

  for (const t of comp) depth(t);
  return layer;
}

/** 同层按邻居重心排序，减少连线交叉 */
function orderByBarycenter(
  layerNodes: string[][],
  parents: Map<string, Set<string>>,
  topDown: boolean
): void {
  const order = topDown
    ? layerNodes.map((_, i) => i)
    : layerNodes.map((_, i) => layerNodes.length - 1 - i);

  const posInLayer = new Map<string, number>();
  for (const nodes of layerNodes) nodes.forEach((n, i) => posInLayer.set(n, i));

  for (let k = 1; k < order.length; k++) {
    const li = order[k];
    const prevLi = order[k - 1];
    const nodes = layerNodes[li];
    if (nodes.length <= 1) continue;

    const score = new Map<string, number>();
    for (const n of nodes) {
      const neighbors: string[] = [];
      for (const p of parents.get(n) ?? []) {
        if (layerNodes[prevLi]?.includes(p)) neighbors.push(p);
      }
      // 反向邻居（被 n 引用的下一层）—— topDown=false 时用
      if (!topDown) {
        for (const other of layerNodes[prevLi] ?? []) {
          if (parents.get(other)?.has(n)) neighbors.push(other);
        }
      }
      if (neighbors.length === 0) {
        score.set(n, posInLayer.get(n) ?? 0);
      } else {
        score.set(
          n,
          neighbors.reduce((s, x) => s + (posInLayer.get(x) ?? 0), 0) / neighbors.length
        );
      }
    }
    nodes.sort((a, b) => (score.get(a) ?? 0) - (score.get(b) ?? 0));
    nodes.forEach((n, i) => posInLayer.set(n, i));
  }
}

/** 表的估算渲染高度：表头 + 列行（封顶） */
export function estimateTableHeight(colCount: number, rowHeight = 19, maxRows = 12): number {
  const rows = Math.min(Math.max(colCount, 1), maxRows);
  return 34 + rows * rowHeight + 10;
}
