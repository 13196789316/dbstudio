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
  /** 语句超时 ms，0 = 不限 */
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
