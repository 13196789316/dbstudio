/**
 * 执行计划解析（P1）
 *
 * SQL Server：ShowplanXML → 成本树（RelOp 嵌套 + EstimatedTotalSubtreeCost）
 * MySQL：EXPLAIN 行 → 节点列表（type/key/rows/Extra）
 */
import type { PlanMetric, PlanNode } from '@dbstudio/shared';

/* ------------------------------------------------------------------ */
/* ShowplanXML                                                         */
/* ------------------------------------------------------------------ */

interface RawRelOp {
  attrs: Record<string, string>;
  spanStart: number;
  spanEnd: number;
  children: RawRelOp[];
}

function parseAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag))) out[m[1]] = decodeXml(m[2]);
  return out;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 从 pos 起找到 `<RelOp` 的开标签全文（含 >） */
function readOpenTag(xml: string, pos: number): { tag: string; selfClosing: boolean; end: number } | null {
  if (!xml.startsWith('<RelOp', pos)) return null;
  let i = pos + 6;
  while (i < xml.length && xml[i] !== '>') i++;
  if (i >= xml.length) return null;
  const tag = xml.slice(pos, i + 1);
  return { tag, selfClosing: tag.trimEnd().endsWith('/>'), end: i + 1 };
}

/** 把所有 RelOp 解析成树（按开/闭标签配对） */
function scanRelOps(xml: string): RawRelOp[] {
  const roots: RawRelOp[] = [];
  const stack: RawRelOp[] = [];
  let i = 0;

  while (i < xml.length) {
    const nextOpen = xml.indexOf('<RelOp', i);
    const nextClose = xml.indexOf('</RelOp>', i);

    if (nextOpen !== -1 && (nextClose === -1 || nextOpen < nextClose)) {
      const open = readOpenTag(xml, nextOpen);
      if (!open) break;
      const node: RawRelOp = {
        attrs: parseAttrs(open.tag),
        spanStart: nextOpen,
        spanEnd: open.end,
        children: [],
      };
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(node);
      else roots.push(node);
      if (!open.selfClosing) stack.push(node);
      i = open.end;
    } else if (nextClose !== -1) {
      const node = stack.pop();
      if (node) node.spanEnd = nextClose + 8;
      i = nextClose + 8;
    } else {
      break;
    }
  }
  return roots;
}

/** 节点 span 内的对象/告警等细节 */
function extractDetail(xml: string, node: RawRelOp): { detail: string; warning?: string } {
  const span = xml.slice(node.spanStart, node.spanEnd);
  const parts: string[] = [];

  const obj = /<Object\s[^>]*>/.exec(span);
  if (obj) {
    const a = parseAttrs(obj[0]);
    const name = [a['Schema'], a['Table']].filter(Boolean).join('.') || a['Table'] || '';
    if (name) parts.push(name);
    if (a['Index']) parts.push(`索引 ${a['Index']}`);
    if (a['Table'] && a['Table'].startsWith('#')) parts.push('临时表');
  }

  // 操作细节元素名
  for (const op of [
    'ClusteredIndexSeek',
    'IndexSeek',
    'IndexScan',
    'TableScan',
    'ClusteredIndexScan',
    'Hash Match',
    'Sort',
    'Compute Scalar',
    'Nested Loops',
  ]) {
    if (span.includes(`<${op.replace(/\s/g, '')}`) || span.includes(`PhysicalOp="${op}"`)) {
      break; // physicalOp 已在 label 里，不重复
    }
  }

  if (/<Warnings/.test(span)) {
    const warn: string[] = [];
    if (/NoJoinPredicate/.test(span)) warn.push('缺少连接谓词');
    if (/ColumnsWithNoStatistics/.test(span)) warn.push('列缺统计信息');
    if (/SpillToTempDb/.test(span)) warn.push('溢出到 tempdb');
    return {
      detail: parts.join(' · '),
      warning: warn.length ? warn.join('；') : '执行计划含告警',
    };
  }

  return { detail: parts.join(' · ') };
}

export function parseShowplanXml(xml: string): PlanNode[] {
  const roots = scanRelOps(xml);
  if (roots.length === 0) return [];

  const rootCost = num(roots[0].attrs['EstimatedTotalSubtreeCost']) || 1;

  const toNode = (r: RawRelOp): PlanNode => {
    const cost = num(r.attrs['EstimatedTotalSubtreeCost']);
    const rows = num(r.attrs['EstimateRows']);
    const { detail, warning } = extractDetail(xml, r);
    const metrics: PlanMetric[] = [
      { name: '估计行数', value: rows ? fmtNum(rows) : '—' },
      { name: '子树成本', value: cost ? cost.toFixed(4) : '—' },
    ];
    if (r.attrs['EstimateIO']) metrics.push({ name: 'IO', value: Number(r.attrs['EstimateIO']).toFixed(4) });
    if (r.attrs['EstimateCPU']) metrics.push({ name: 'CPU', value: Number(r.attrs['EstimateCPU']).toFixed(4) });

    return {
      label: r.attrs['PhysicalOp'] || r.attrs['LogicalOp'] || '操作',
      detail: detail || undefined,
      metrics,
      cost: rootCost > 0 && cost ? Math.min(1, cost / rootCost) : undefined,
      warning,
      children: r.children.map(toNode),
    };
  };

  return roots.map(toNode);
}

function num(s?: string): number {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function fmtNum(n: number): string {
  return n >= 1000 ? n.toLocaleString() : String(Math.round(n * 100) / 100);
}

/* ------------------------------------------------------------------ */
/* MySQL EXPLAIN                                                       */
/* ------------------------------------------------------------------ */

export function explainRowsToTree(rows: Record<string, unknown>[]): PlanNode[] {
  return rows.map((r) => {
    const extra = String(r['Extra'] ?? '');
    const metrics: PlanMetric[] = [];
    if (r['type'] != null) metrics.push({ name: '访问类型', value: String(r['type']) });
    if (r['key'] != null) metrics.push({ name: '使用索引', value: String(r['key'] ?? '—') });
    if (r['rows'] != null) metrics.push({ name: '估计行数', value: String(r['rows']) });
    if (r['filtered'] != null) metrics.push({ name: '过滤率', value: String(r['filtered']) });

    const warnBits: string[] = [];
    if (/Using filesort/i.test(extra)) warnBits.push('Using filesort');
    if (/Using temporary/i.test(extra)) warnBits.push('Using temporary');
    if (/Using index condition/i.test(extra) === false && /Using where/i.test(extra) === false) {
      // 不提示
    }

    return {
      label: `${String(r['select_type'] ?? 'SIMPLE')}`,
      detail: r['table'] ? `表 ${String(r['table'])}` : undefined,
      metrics,
      warning: warnBits.length ? warnBits.join('；') : undefined,
      children: [],
    };
  });
}
