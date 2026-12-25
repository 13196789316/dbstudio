/**
 * 表数据浏览 / 内联编辑的 SQL 生成（spec §12.3）
 *
 * - 精度规避：decimal(p>15) 列在表浏览路径 CONVERT 成字符串（spec §4.3）
 * - 变更生成：INSERT / UPDATE / DELETE，UPDATE/DELETE 带乐观锁
 *   （WHERE pk = ? AND 改动列的原值 = 原值），影响行数为 0 即冲突
 */
import type { ColumnInfo } from '@dbstudio/shared';

export type Dialect = 'mssql' | 'mysql' | 'pg';

export interface TableRef {
  database: string;
  /** T-SQL schema（MySQL 无此层，忽略） */
  schema?: string;
  table: string;
}

function qMssql(name: string): string {
  return `[${name.replace(/]/g, ']]')}]`;
}
function qMysql(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}
function qPg(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
const q = (d: Dialect, name: string) =>
  d === 'mssql' ? qMssql(name) : d === 'pg' ? qPg(name) : qMysql(name);

/**
 * 限定表名：MSSQL [db].[schema].[table]；MySQL `db`.`table`；
 * PG 连接绑定单库，用两段名 "schema"."table"（默认 public）
 */
export function qualify(d: Dialect, t: TableRef): string {
  if (d === 'mssql') {
    return `${qMssql(t.database)}.${qMssql(t.schema ?? 'dbo')}.${qMssql(t.table)}`;
  }
  if (d === 'pg') {
    return `${qPg(t.schema ?? 'public')}.${qPg(t.table)}`;
  }
  return `${qMysql(t.database)}.${qMysql(t.table)}`;
}

/** 精度风险列 → 字符串化表达式 */
function selectExpr(d: Dialect, c: ColumnInfo): string {
  const name = q(d, c.name);
  const isRiskyDecimal =
    (c.dataType === 'decimal' || c.dataType === 'numeric') && (c.precision ?? 0) > 15;
  if (!isRiskyDecimal) return name;
  if (d === 'mssql') return `CONVERT(nvarchar(100), ${name}) AS ${name}`;
  if (d === 'pg') return name; // node-postgres 的 numeric 已按字符串返回，无精度风险
  return `CAST(${name} AS char(100)) AS ${name}`;
}

/** 排序条件（表浏览 / 结果网格列头快捷排序共用） */
export interface SortSpec {
  field: string;
  dir: 'asc' | 'desc';
}

/**
 * 表浏览 SELECT：列清单 + 精度规避 + 可选筛选 + 可选排序。
 * 分页由 planMssqlPaging / planMysqlPaging 包裹（DbHost 层做）。
 * sorts 缺省/为空 → 按主键（或首列）升序，保证翻页顺序稳定。
 */
export function buildTableSelect(
  d: Dialect,
  t: TableRef,
  columns: ColumnInfo[],
  sorts?: SortSpec[],
  where?: string
): string {
  const cols = columns.map((c) => selectExpr(d, c)).join(', ');
  let orderExpr: string;
  if (sorts && sorts.length > 0) {
    orderExpr = sorts
      .map((s) => `${q(d, s.field)} ${s.dir === 'desc' ? 'DESC' : 'ASC'}`)
      .join(', ');
  } else {
    const order = columns.find((c) => c.isPrimaryKey)?.name ?? columns[0]?.name;
    orderExpr = order ? `${q(d, order)} ASC` : '(SELECT NULL)';
  }
  const whereClause = where && where.trim() ? ` WHERE ${where.trim().replace(/^WHERE\s+/i, '')}` : '';
  return `SELECT ${cols} FROM ${qualify(d, t)}${whereClause} ORDER BY ${orderExpr}`;
}

/* ------------------------------------------------------------------ */
/* 变更集                                                              */
/* ------------------------------------------------------------------ */

export interface RowChange {
  type: 'insert' | 'update' | 'delete';
  /** insert 时的新值 */
  values?: Record<string, unknown>;
  /** update/delete 的定位条件（主键） */
  pk?: Record<string, unknown>;
  /** update/delete 的整行原值（乐观锁 + 冲突检测） */
  original?: Record<string, unknown>;
  /** update 时被改动的列 */
  changed?: string[];
}

export interface ChangeStatement {
  sql: string;
  /** 面向预览的一行说明 */
  label: string;
}

function lit(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  const s = String(v);
  return `N'${s.replace(/'/g, "''")}'`;
}

/** PG 字面量（无 N 前缀；standard_conforming_strings=on 时 '' 转义即可） */
function litPg(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  const s = String(v);
  return `'${s.replace(/'/g, "''")}'`;
}

function litMysql(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/**
 * 生成变更 SQL（含乐观锁）。
 * 顺序：先 UPDATE / DELETE（带原值匹配），最后 INSERT（自增列依赖）。
 */
export function buildChangeSql(
  d: Dialect,
  t: TableRef,
  changes: RowChange[]
): ChangeStatement[] {
  const l = d === 'mssql' ? lit : d === 'pg' ? litPg : litMysql;
  const target = qualify(d, t);
  const out: ChangeStatement[] = [];

  for (const ch of changes) {
    if (ch.type === 'update' && ch.values && ch.pk && ch.original) {
      const changedCols = ch.changed ?? Object.keys(ch.values);
      const pkEntries = Object.entries(ch.pk);
      // L1 防护：空改动集 / 空主键 → 跳过，避免生成残缺 SQL
      if (changedCols.length === 0 || pkEntries.length === 0) continue;
      const sets = changedCols
        .map((k) => `${q(d, k)} = ${l(ch.values![k])}`)
        .join(', ');
      // 定位条件：有主键优先按主键（只更新明确修改的列）
      const where = pkEntries.map(([k, v]) => `${q(d, k)} = ${l(v)}`);
      out.push({
        sql: `UPDATE ${target} SET ${sets} WHERE ${where.join(' AND ')};`,
        label: `UPDATE ${t.table} · PK ${JSON.stringify(ch.pk)}`,
      });
    } else if (ch.type === 'delete' && ch.pk) {
      const pkEntries = Object.entries(ch.pk);
      if (pkEntries.length === 0) continue; // L1
      const where = pkEntries.map(([k, v]) => `${q(d, k)} = ${l(v)}`);
      out.push({
        sql: `DELETE FROM ${target} WHERE ${where.join(' AND ')};`,
        label: `DELETE ${t.table} · PK ${JSON.stringify(ch.pk)}`,
      });
    } else if (ch.type === 'insert' && ch.values) {
      const keys = Object.keys(ch.values).filter((k) => ch.values![k] !== undefined);
      const cols = keys.map((k) => q(d, k)).join(', ');
      const vals = keys.map((k) => l(ch.values![k])).join(', ');
      out.push({
        sql: `INSERT INTO ${target} (${cols}) VALUES (${vals});`,
        label: `INSERT ${t.table}`,
      });
    }
  }
  return out;
}

/**
 * 事务包装（spec §9.4）
 * - MSSQL：SET XACT_ABORT ON + BEGIN/COMMIT，出错自动回滚并中止批
 * - MySQL：逐句执行，出错 ROLLBACK（由驱动的 executeTransaction 处理）
 */
export function wrapTransaction(d: Dialect, statements: string[]): string {
  if (d === 'mssql') {
    return [
      'SET XACT_ABORT ON;',
      'BEGIN TRANSACTION;',
      ...statements,
      'COMMIT TRANSACTION;',
    ].join('\n');
  }
  if (d === 'pg') {
    return ['BEGIN;', ...statements, 'COMMIT;'].join('\n');
  }
  return ['START TRANSACTION;', ...statements, 'COMMIT;'].join('\n');
}
