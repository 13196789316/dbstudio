/**
 * 可视化筛选条件 → WHERE 片段（多条件 + AND/OR 连接）
 *
 * 值的引号处理：数字原样，其余转字符串字面量；
 * IN 逗号分隔，BETWEEN 两值；IS NULL / IS NOT NULL 无值。
 * 不完整的条件（缺字段/缺值）自动跳过。
 */
import type { Dialect } from './changes.ts';
import { qMssqlName, qMysqlName, qPgName, sqlLiteral, mysqlLiteral, pgLiteral } from './quote.ts';

export type FilterOp =
  | '='
  | '<>'
  | '>'
  | '>='
  | '<'
  | '<='
  | 'LIKE'
  | 'NOT LIKE'
  | 'IN'
  | 'BETWEEN'
  | 'IS NULL'
  | 'IS NOT NULL';

export interface FilterCondition {
  /** 首条忽略；其余行用 AND / OR 与上一条连接 */
  connector?: 'AND' | 'OR';
  /** 未勾选（false）的条件不参与生成 */
  enabled?: boolean;
  field: string;
  op: FilterOp;
  value: string;
  /** BETWEEN 的第二个值 */
  value2?: string;
}

export const FILTER_OPS: { key: FilterOp; label: string; needsValue: 0 | 1 | 2 | 'list' }[] = [
  { key: '=', label: '等于', needsValue: 1 },
  { key: '<>', label: '不等于', needsValue: 1 },
  { key: '>', label: '大于', needsValue: 1 },
  { key: '>=', label: '大于等于', needsValue: 1 },
  { key: '<', label: '小于', needsValue: 1 },
  { key: '<=', label: '小于等于', needsValue: 1 },
  { key: 'LIKE', label: '包含 (LIKE)', needsValue: 1 },
  { key: 'NOT LIKE', label: '不包含', needsValue: 1 },
  { key: 'IN', label: '属于 (IN)', needsValue: 'list' },
  { key: 'BETWEEN', label: '范围 (BETWEEN)', needsValue: 2 },
  { key: 'IS NULL', label: '为空', needsValue: 0 },
  { key: 'IS NOT NULL', label: '不为空', needsValue: 0 },
];

function q(d: Dialect, n: string): string {
  return d === 'mssql' ? qMssqlName(n) : d === 'pg' ? qPgName(n) : qMysqlName(n);
}

function isNumeric(s: string): boolean {
  return /^-?\d+(\.\d+)?$/.test(s.trim());
}

/** 单个值 → SQL 字面量（数字不加引号；NULL/TRUE/FALSE 关键字原样） */
export function valueLiteral(d: Dialect, raw: string): string {
  const s = raw.trim();
  if (s === '') return 'NULL';
  if (isNumeric(s)) return s;
  if (/^(null|true|false)$/i.test(s)) return s.toUpperCase();
  return d === 'mssql' ? sqlLiteral(s) : d === 'pg' ? pgLiteral(s) : mysqlLiteral(s);
}

/** 单条条件 → SQL 片段；不完整或未启用返回 '' */
export function buildCondition(c: FilterCondition, d: Dialect): string {
  if (c.enabled === false) return '';
  if (!c.field) return '';
  const field = q(d, c.field);
  const v = (c.value ?? '').trim();
  const v2 = (c.value2 ?? '').trim();

  switch (c.op) {
    case 'IS NULL':
    case 'IS NOT NULL':
      return `${field} ${c.op}`;
    case 'IN': {
      if (!v) return '';
      const list = v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => valueLiteral(d, x))
        .join(', ');
      return list ? `${field} IN (${list})` : '';
    }
    case 'BETWEEN': {
      if (!v || !v2) return '';
      return `${field} BETWEEN ${valueLiteral(d, v)} AND ${valueLiteral(d, v2)}`;
    }
    default: {
      if (!v) return '';
      return `${field} ${c.op} ${valueLiteral(d, v)}`;
    }
  }
}

/**
 * 多条件 → 完整 WHERE 片段（不含 WHERE 关键字）。
 * 第二条起按各自的 connector（默认 AND）连接。
 */
export function buildWhere(conds: FilterCondition[], d: Dialect): string {
  const parts: string[] = [];
  for (const c of conds) {
    const frag = buildCondition(c, d);
    if (!frag) continue;
    if (parts.length > 0) parts.push(` ${c.connector ?? 'AND'} `);
    parts.push(frag);
  }
  return parts.join('');
}

/**
 * 检测「无 WHERE 的 UPDATE/DELETE」（M3 警告用）。
 * 去注释与字符串后匹配顶层语句，避免误伤子查询里的字面量。
 */
export function isUnconditionalWrite(sql: string): boolean {
  const stripped = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
  const re = /\b(UPDATE|DELETE)\b([\s\S]*?)(?=\b(?:UPDATE|DELETE|INSERT|SELECT|CREATE|ALTER|DROP|GO)\b|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped))) {
    const clause = m[2] ?? '';
    // WHERE 必须出现在该语句里（不跨语句）
    if (!/\bWHERE\b/i.test(clause)) return true;
  }
  return false;
}
