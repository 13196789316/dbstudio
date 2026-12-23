/**
 * 数据传输（P2）：跨方言类型映射 + 建表 / 批量插入 SQL 生成
 *
 * 支持 MSSQL ↔ MySQL 互传。类型映射按目标方言重写，
 * 长度/精度尽量保留；目标没有的类型退化为最接近的安全类型。
 */
import type { CellValue } from '@dbstudio/shared';
import { normalizeDatetimeLiteral } from '@dbstudio/shared';
import type { Dialect } from './changes.ts';
import { qMssqlName, qMysqlName, sqlLiteral, mysqlLiteral } from './quote.ts';

const q = (d: Dialect, n: string) => (d === 'mssql' ? qMssqlName(n) : qMysqlName(n));

export interface TransferColumn {
  name: string;
  /** 源端原始类型（如 nvarchar(255)、decimal(18,2)） */
  rawType: string;
  /** 源端基础类型名 */
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  precision?: number;
  scale?: number;
}

export interface TableTarget {
  database: string;
  schema?: string;
  table: string;
}

/* ------------------------------------------------------------------ */
/* 类型解析与映射                                                       */
/* ------------------------------------------------------------------ */

interface TypeInfo {
  base: string;
  length?: number | 'max';
  precision?: number;
  scale?: number;
}

export function parseType(rawType: string): TypeInfo {
  const s = rawType.trim().toLowerCase();
  // 类型名部分用贪婪匹配（避免 "int" 只吃到 "i"），含数字（datetime2）；括号参数可选
  const m = /^([a-z0-9_]+(?: [a-z0-9_]+)*)\s*(?:\(([^)]*)\))?/.exec(s);
  if (!m) return { base: s };
  const base = m[1].trim().replace(/\s+/g, ' ');
  const args = (m[2] ?? '').split(',').map((x) => x.trim());
  const num = (x?: string): number | undefined => {
    if (x === undefined || x === '' || x === 'max') return undefined;
    const n = Number(x);
    return Number.isFinite(n) ? n : undefined;
  };
  const isMax = (args[0] ?? '').toLowerCase() === 'max';
  return {
    base,
    length: isMax ? 'max' : num(args[0]),
    precision: num(args[0]),
    scale: num(args[1]),
  };
}

/** 把源列类型映射为目标方言的类型 SQL（含长度/精度） */
export function mapTypeToDialect(col: TransferColumn, target: Dialect): string {
  const t = parseType(col.rawType || col.dataType);
  const base = t.base.replace(/ /g, '');
  const len = typeof t.length === 'number' ? t.length : undefined;

  if (target === 'mysql') return mssqlOrMysqlToMysql(base, t, len, col);
  return mssqlOrMysqlToMssql(base, t, len, col);
}

function toMysql(base: string, t: TypeInfo, len?: number): string {
  switch (base) {
    case 'int':
    case 'integer':
    case 'bigint':
    case 'smallint':
    case 'tinyint':
    case 'date':
    case 'time':
    case 'datetime':
    case 'timestamp':
    case 'year':
    case 'enum':
    case 'json':
      return base;
    case 'bit':
      return 'tinyint(1)';
    case 'decimal':
    case 'numeric':
      return `decimal(${t.precision ?? 18},${t.scale ?? 0})`;
    case 'money':
    case 'smallmoney':
      return 'decimal(19,4)';
    case 'float':
    case 'double':
      return 'double';
    case 'real':
      return 'float';
    case 'datetime2':
    case 'smalldatetime':
      return 'datetime';
    case 'datetimeoffset':
      return 'varchar(34)';
    case 'char':
    case 'nchar':
      return `char(${len ?? 255})`;
    case 'varchar':
    case 'nvarchar':
      return len === undefined || t.length === 'max' ? 'longtext' : `varchar(${len})`;
    case 'text':
    case 'ntext':
    case 'tinytext':
    case 'mediumtext':
    case 'longtext':
    case 'xml':
      return 'longtext';
    case 'binary':
    case 'varbinary':
      return t.length === 'max' ? 'longblob' : `${base}(${len ?? 255})`;
    case 'image':
    case 'blob':
    case 'tinyblob':
    case 'mediumblob':
    case 'longblob':
      return 'longblob';
    case 'uniqueidentifier':
      return 'char(36)';
    case 'sql_variant':
      return 'longtext';
    default:
      return len ? `varchar(${Math.min(len, 16383)})` : 'varchar(255)';
  }
}

function toMssql(base: string, t: TypeInfo, len?: number): string {
  switch (base) {
    case 'int':
    case 'bigint':
    case 'smallint':
    case 'tinyint':
    case 'bit':
    case 'date':
    case 'time':
    case 'float':
    case 'real':
    case 'binary':
    case 'varbinary':
    case 'uniqueidentifier':
      return base;
    case 'decimal':
    case 'numeric':
      return `decimal(${t.precision ?? 18},${t.scale ?? 0})`;
    case 'money':
    case 'smallmoney':
      return base;
    case 'datetime':
    case 'datetime2':
    case 'smalldatetime':
    case 'timestamp':
      return 'datetime2';
    case 'datetimeoffset':
      return 'datetimeoffset';
    case 'year':
      return 'smallint';
    case 'tinyint(1)':
      return 'bit';
    case 'char':
    case 'nchar':
      return `nchar(${len ?? 255})`;
    case 'varchar':
    case 'nvarchar':
      return len === undefined || t.length === 'max' || len > 4000
        ? 'nvarchar(max)'
        : `nvarchar(${len})`;
    case 'text':
    case 'ntext':
    case 'tinytext':
    case 'mediumtext':
    case 'longtext':
    case 'xml':
    case 'json':
    case 'enum':
    case 'set':
    case 'sql_variant':
      return 'nvarchar(max)';
    case 'image':
    case 'blob':
    case 'tinyblob':
    case 'mediumblob':
    case 'longblob':
      return 'varbinary(max)';
    default:
      return len && len <= 4000 ? `nvarchar(${len})` : 'nvarchar(255)';
  }
}

function mssqlOrMysqlToMysql(base: string, t: TypeInfo, len: number | undefined, _col: TransferColumn) {
  return toMysql(base, t, len);
}

function mssqlOrMysqlToMssql(base: string, t: TypeInfo, len: number | undefined, col: TransferColumn) {
  // MySQL tinyint(1) 语义是布尔，映射为 bit
  if (base === 'tinyint' && (t.length === 1 || /tinyint\(1\)/i.test(col.rawType))) return 'bit';
  return toMssql(base, t, len);
}

/* ------------------------------------------------------------------ */
/* SQL 生成                                                            */
/* ------------------------------------------------------------------ */

function qualify(d: Dialect, t: TableTarget): string {
  if (d === 'mssql') {
    return `${qMssqlName(t.database)}.${qMssqlName(t.schema ?? 'dbo')}.${qMssqlName(t.table)}`;
  }
  return `${qMysqlName(t.database)}.${qMysqlName(t.table)}`;
}

/** 目标端建表 DDL（含主键） */
export function buildCreateTableSql(
  columns: TransferColumn[],
  target: Dialect,
  table: TableTarget
): string {
  const cols = columns.map((c) => {
    const type = mapTypeToDialect(c, target);
    const parts = [q(target, c.name), type];
    // 自增：MySQL 用 AUTO_INCREMENT，MSSQL 用 IDENTITY(1,1)
    if (c.isAutoIncrement) {
      parts.push(target === 'mysql' ? 'AUTO_INCREMENT' : 'IDENTITY(1,1)');
    }
    parts.push(c.nullable ? 'NULL' : 'NOT NULL');
    return parts.join(' ');
  });
  const pks = columns.filter((c) => c.isPrimaryKey).map((c) => q(target, c.name));
  if (pks.length > 0) {
    cols.push(
      target === 'mssql'
        ? `CONSTRAINT [PK_${table.table.replace(/]/g, '')}] PRIMARY KEY (${pks.join(', ')})`
        : `PRIMARY KEY (${pks.join(', ')})`
    );
  }
  return `CREATE TABLE ${qualify(target, table)} (\n  ${cols.join(',\n  ')}\n)`;
}

/**
 * 批量插入（单条 INSERT 多值）。
 * MSSQL 单条 VALUES 行数上限 1000，调用方按 batchSize 控制（默认 200）。
 */
export function buildBatchInsertSql(
  colNames: string[],
  rows: CellValue[][],
  target: Dialect,
  table: TableTarget
): string {
  const cols = colNames.map((c) => q(target, c)).join(', ');
  const lit = target === 'mssql' ? sqlLiteral : mysqlLiteral;
  const values = rows
    .map((r) => `(${r.map((v) => literal(v, lit)).join(', ')})`)
    .join(',\n  ');
  return `INSERT INTO ${qualify(target, table)} (${cols}) VALUES\n  ${values}`;
}

function literal(v: CellValue, lit: (s: string) => string): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'object' && '$ref' in v) return 'NULL';
  // 时间串归一：两方言 datetime 字面量都认 `YYYY-MM-DD HH:MM:SS`，
  // 吸收上游可能带 T/Z 的 ISO 形态
  return lit(normalizeDatetimeLiteral(String(v)));
}

/** MSSQL 保留自增值需要 IDENTITY_INSERT */
export function buildIdentityInsertSql(table: TableTarget, on: boolean): string {
  return `SET IDENTITY_INSERT ${qualify('mssql', table)} ${on ? 'ON' : 'OFF'};`;
}
