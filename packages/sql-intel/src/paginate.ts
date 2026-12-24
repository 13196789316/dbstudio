/**
 * 方言分页改写 —— 见 spec §4.2
 *
 * MSSQL 三分支（按 compatibility_level）：
 *   ① compat ≥ 110 → OFFSET ? ROWS FETCH NEXT ? ROWS ONLY
 *   ② compat 90/100 → ROW_NUMBER() OVER (...)   ← 基线，必须全覆盖
 *   ③ compat 80     → 仅整段流式，不生成分页 SQL
 * MySQL → LIMIT ? OFFSET ?
 */
import { extractTopLevelOrderBy, scanSql } from './split.ts';

export type MssqlCompatLevel = 80 | 90 | 100 | 110 | 120 | 130 | 140 | 150 | 160;

export type PagingStrategy = 'offset-fetch' | 'row-number' | 'stream-all' | 'limit-offset';

export interface PagingPlan {
  strategy: PagingStrategy;
  /** 改写后的 SQL；strategy === 'stream-all' 时为原 SQL */
  sql: string;
  /** 无 ORDER BY，顺序不稳定 */
  unstableOrder: boolean;
  /** 给 UI 的说明（如 compat 80 降级原因） */
  note?: string;
  /** 绑定参数（按顺序），调用方需以参数方式传入，避免注入 */
  params: number[];
}

export interface PagingRequest {
  limit: number;
  offset: number;
}

const UNSTABLE_ORDER_NOTE = '查询未包含 ORDER BY，翻页结果顺序可能不稳定';

export function planMssqlPaging(
  userSql: string,
  compat: number,
  paging: PagingRequest
): PagingPlan {
  const { limit, offset } = paging;

  // ③ compat 80（SQL Server 2000 行为）：ROW_NUMBER 不可用
  if (compat < 90) {
    return {
      strategy: 'stream-all',
      sql: userSql.trim(),
      unstableOrder: !hasTopLevelOrderBy(userSql),
      note: `当前库兼容级别 ${compat}（SQL Server 2000 行为），不支持行号分页，已降级为整段流式`,
      params: [],
    };
  }

  const { body, orderBy } = extractTopLevelOrderBy(userSql);
  const orderExpr = orderBy ?? '(SELECT NULL)';
  const unstableOrder = orderBy === null;

  // 多语句 / CTE 不做包裹改写，退化为流式（避免破坏语义）
  const idx = scanSql(userSql);
  if (idx.topLevelSemis.length > 0 || idx.startsWithCte) {
    return {
      strategy: 'stream-all',
      sql: userSql.trim(),
      unstableOrder,
      note: '查询包含多语句或 CTE，已按流式执行（客户端分页）',
      params: [],
    };
  }

  // ① compat ≥ 110：OFFSET FETCH
  if (compat >= 110) {
    return {
      strategy: 'offset-fetch',
      sql: `SELECT * FROM (${body}) AS _t\nORDER BY ${orderExpr}\nOFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      unstableOrder,
      note: unstableOrder ? UNSTABLE_ORDER_NOTE : undefined,
      params: [offset, limit],
    };
  }

  // ② compat 90/100：ROW_NUMBER（基线）
  return {
    strategy: 'row-number',
    sql: [
      'SELECT * FROM (',
      `  SELECT ROW_NUMBER() OVER (ORDER BY ${orderExpr}) AS __rn, *`,
      `  FROM (${body}) AS _t`,
      ') AS __p',
      'WHERE __rn > ? AND __rn <= ?',
    ].join('\n'),
    unstableOrder,
    note: unstableOrder ? UNSTABLE_ORDER_NOTE : undefined,
    params: [offset, offset + limit],
  };
}

export function planMysqlPaging(userSql: string, paging: PagingRequest): PagingPlan {
  const { limit, offset } = paging;
  const { body, orderBy } = extractTopLevelOrderBy(userSql);
  const unstableOrder = orderBy === null;

  const idx = scanSql(userSql);
  if (idx.topLevelSemis.length > 0) {
    return {
      strategy: 'stream-all',
      sql: userSql.trim(),
      unstableOrder,
      note: '查询包含多语句，已按流式执行（客户端分页）',
      params: [],
    };
  }

  // ORDER BY 提到外层：MySQL 派生表内的 ORDER BY 不保证保留到结果
  const inner = orderBy !== null ? body : userSql.trim();
  const outerOrder = orderBy !== null ? `\nORDER BY ${orderBy}` : '';
  return {
    strategy: 'limit-offset',
    sql: `SELECT * FROM (\n${inner}\n) AS _t${outerOrder} LIMIT ? OFFSET ?`,
    unstableOrder,
    note: unstableOrder ? UNSTABLE_ORDER_NOTE : undefined,
    params: [limit, offset],
  };
}

function hasTopLevelOrderBy(sql: string): boolean {
  return extractTopLevelOrderBy(sql).orderBy !== null;
}

/**
 * 顶层无 ORDER BY 时给出「不稳定排序」提示；
 * 供结果网格在 meta 里透传 unstableOrder。
 */
export function isUnstableOrder(userSql: string): boolean {
  return !hasTopLevelOrderBy(userSql);
}
