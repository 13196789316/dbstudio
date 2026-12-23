/** 统一类型系统：跨进程传输的值表示（见 spec §4.3 / v0.1 §6.2） */

export type UnifiedType =
  | 'null'
  | 'bool'
  | 'int'
  | 'bigint'
  | 'decimal'
  | 'float'
  | 'string'
  | 'date'
  | 'timestamp'
  | 'json'
  | 'bytes'
  | 'array'
  | 'geometry'
  | 'unknown';

export interface BlobRef {
  $ref: 'blob';
  blobId: string;
  size: number;
  mime?: string;
}

/** 单元格传输值。bigint/decimal 以 string 传输防止精度丢失 */
export type CellValue = string | number | boolean | null | BlobRef;

/**
 * 时间值 → 传输字符串。
 *
 * 数据库的 datetime/date 没有时区语义，必须保留「墙上时间」。
 * 不用 toISOString()（会转 UTC 造成 ±时区偏移，回写时串值）。
 * 输出 `YYYY-MM-DD HH:MM:SS[.mmm]`，两方言的 datetime 字面量都认这个格式。
 */
export function formatWallClock(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return d.getMilliseconds() ? `${base}.${String(d.getMilliseconds()).padStart(3, '0')}` : base;
}

/**
 * tedious 把 DATETIME 的墙上时间构造为 UTC 分量的 Date（避免时区偏移的另一种做法），
 * 因此必须按 UTC 分量还原，否则本地时区下会再偏移一次。
 */
export function formatUtcWallClock(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return d.getUTCMilliseconds()
    ? `${base}.${String(d.getUTCMilliseconds()).padStart(3, '0')}`
    : base;
}

/**
 * 把 ISO 形态的时间串归一为 `YYYY-MM-DD HH:MM:SS`（回写数据库时用）。
 * `2024-01-02T03:04:05.000Z` → `2024-01-02 03:04:05`
 */
export function normalizeDatetimeLiteral(s: string): string {
  return s.replace(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?Z?$/,
    '$1 $2'
  );
}

export interface ColumnMeta {
  name: string;
  /** 统一类型 */
  type: UnifiedType;
  /** 数据库原始类型名，如 nvarchar(50) */
  rawType?: string;
  nullable?: boolean;
  primaryKey?: boolean;
  precision?: number;
  scale?: number;
  readOnly?: boolean;
  /**
   * 精度风险：decimal/numeric 且 precision > 15 时驱动按 double 解析会丢精度
   * （bigint 安全）。UI 应给出提示，并可在表浏览路径用 CONVERT(nvarchar) 规避。
   */
  precisionRisk?: boolean;
}

export interface ResultSetMeta {
  columns: ColumnMeta[];
  estimatedRows?: number;
  /** 结果是否被截断（如磁盘溢出） */
  truncated?: boolean;
  /** 无 ORDER BY 时结果顺序不稳定 */
  unstableOrder?: boolean;
  /** 分页策略回执：告诉 UI 本次走的哪条路 */
  pagingStrategy?: 'cursor' | 'limit-offset' | 'row-number' | 'stream-all';
}

/** 列式分块：比对象数组更省内存、更快克隆 */
export interface RowBatch {
  columns: string[];
  data: Record<string, CellValue[]>;
  /** 起始行号（0-based） */
  offset: number;
  rowCount: number;
}

export interface ExecSummary {
  affectedRows?: number;
  durationMs: number;
  rowCount?: number;
  message?: string;
  /** 多语句时每个批次的回执 */
  batches?: ExecResult[];
}

export interface ExecResult {
  affectedRows?: number;
  durationMs: number;
  message?: string;
  /** DDL/DML 返回的行（如 SHOW WARNINGS） */
  rows?: RowBatch[];
  meta?: ResultSetMeta;
}

/** 查询请求默认超时（毫秒）：3 分钟。慢查询超时后自动取消，防止一直卡着。 */
export const DEFAULT_QUERY_TIMEOUT_MS = 180_000;

export interface QueryRequest {
  sql: string;
  params?: unknown[];
  /**
   * 本次查询的数据库上下文（查询窗口顶部的库下拉）。
   * 驱动在执行前切换会话库，SQL 文本里不需要写 USE 语句。
   */
  database?: string;
  /** 预取行数 */
  prefetch?: number;
  /** 语句超时 ms；0 = 不限；不传则用 DEFAULT_QUERY_TIMEOUT_MS（3 分钟） */
  timeoutMs?: number;
  /** 强制分页（结果网格翻页用） */
  paging?: { limit: number; offset: number };
}

/* ---------------- 执行计划 ---------------- */

export interface PlanMetric {
  name: string;
  value: string;
  warn?: boolean;
}

export interface PlanNode {
  /** 操作符 / select_type */
  label: string;
  /** 表、索引等 */
  detail?: string;
  metrics: PlanMetric[];
  /** 0..1，渲染成本条 */
  cost?: number;
  warning?: string;
  children: PlanNode[];
}
