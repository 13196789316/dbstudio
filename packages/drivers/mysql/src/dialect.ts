/**
 * MySQL / MariaDB 方言适配：mysql2 字段类型映射 + 错误规范化（spec §5）
 */
import type { ColumnMeta, UnifiedType, AppError, ErrorCode, CellValue } from '@dbstudio/shared';
import { formatWallClock } from '@dbstudio/shared';

/** mysql2 字段类型码 → 统一类型 */
export function unifyType(typeCode: number, _flags: number, decimals: number): UnifiedType {
  // mysql2 Types 常量
  switch (typeCode) {
    case 1: // TINY
      // TINY(1) 通常是布尔
      return decimals === 0 ? 'int' : 'int';
    case 2: // SHORT
    case 3: // LONG
    case 9: // INT24
      return 'int';
    case 8: // LONGLONG
      return 'bigint';
    case 0: // DECIMAL
    case 246: // NEWDECIMAL
      return 'decimal';
    case 4: // FLOAT
    case 5: // DOUBLE
      return 'float';
    case 16: // BIT
      return 'bool';
    case 10: // DATE
    case 14: // NEWDATE
      return 'date';
    case 7: // TIMESTAMP
    case 12: // DATETIME
      return 'timestamp';
    case 11: // TIME
    case 17: // YEAR
      return 'string';
    case 245: // JSON
      return 'json';
    case 255: // GEOMETRY
      return 'geometry';
    case 252: // BLOB / TEXT 系列
    case 253: // VAR_STRING
    case 254: // STRING
    case 15: // VARCHAR
    case 249:
    case 250:
    case 251:
    default:
      return 'string';
  }
}

export interface MysqlField {
  name: string;
  type: number;
  length?: number;
  decimals?: number;
  flags?: number;
  columnType?: string;
  table?: string;
  orgTable?: string;
  schema?: string;
}

export function toColumnMeta(f: MysqlField): ColumnMeta {
  const flags = f.flags ?? 0;
  const type = unifyType(f.type, flags, f.decimals ?? 0);
  return {
    name: f.name,
    type,
    rawType: f.columnType ?? `type(${f.type})`,
    nullable: (flags & 1) === 0,
    primaryKey: (flags & 2) !== 0,
    precision: f.length,
    scale: f.decimals,
    // mysql2 以 string 返回 decimal（decimalNumbers:false），安全
    precisionRisk: false,
  };
}

/**
 * 值转换 → 跨进程传输表示
 * mysql2 配置 bigNumberStrings:true + decimalNumbers:false 时，
 * bigint / decimal 已经是字符串，不会丢精度。
 */
export function convertValue(value: unknown, unified: UnifiedType): CellValue {
  if (value === null || value === undefined) return null;

  if (value instanceof Date) {
    return formatWallClock(value);
  }

  if (Buffer.isBuffer(value)) {
    return value.toString('base64');
  }

  switch (unified) {
    case 'bigint':
    case 'decimal':
      return typeof value === 'string' ? value : String(value);
    case 'int':
    case 'float':
      return typeof value === 'number' ? value : Number(value);
    case 'bool':
      return typeof value === 'boolean' ? value : !!value && value !== '0' && value !== 0;
    default:
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? value
        : String(value);
  }
}

/**
 * 行键归一为小写。
 * mysql2 走 prepared statement（带参数）时列名以表定义大小写返回
 * （information_schema 是大写），文本协议则跟随 SQL 文本大小写。
 * 元数据查询按小写键取值，必须归一；用户查询结果不走这里。
 */
export function lowerKeys(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) out[k.toLowerCase()] = v;
  return out;
}

/** 批量归一 */
export function lowerRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map(lowerKeys);
}

/* ---------------- 错误规范化 ---------------- */

interface MysqlErrorLike {
  code?: string;
  errno?: number;
  sqlState?: string;
  sqlMessage?: string;
  message?: string;
}

export function normalizeError(raw: unknown): AppError {
  const e = (raw ?? {}) as MysqlErrorLike;
  const code = e.code;
  const message = e.sqlMessage ?? e.message ?? String(raw);
  let appCode: ErrorCode = 'ERR_INTERNAL';
  let retriable = false;
  let hint: string | undefined;

  if (
    code === 'ER_ACCESS_DENIED_ERROR' ||
    code === 'ER_DBACCESS_DENIED_ERROR' ||
    code === 'ER_TABLEACCESS_DENIED_ERROR' ||
    code === 'ER_COLUMNACCESS_DENIED_ERROR' ||
    code === 'ER_SPECIFIC_ACCESS_DENIED_ERROR'
  ) {
    appCode = 'ERR_AUTH';
    hint = '检查用户名/密码或账号权限';
  } else if (code === 'ENOTFOUND' || code === 'ECONNREFUSED' || code === 'EHOSTUNREACH') {
    appCode = 'ERR_CONN_LOST';
    retriable = true;
    hint = '检查主机/端口是否可达';
  } else if (code === 'ETIMEDOUT' || code === 'PROTOCOL_SEQUENCE_TIMEOUT' || e.errno === 3024) {
    appCode = 'ERR_TIMEOUT';
    retriable = true;
  } else if (code === 'PROTOCOL_CONNECTION_LOST' || code === 'ECONNRESET') {
    appCode = 'ERR_CONN_LOST';
    retriable = true;
    hint = '连接已断开，可重试';
  } else if (code === 'ER_PARSE_ERROR' || code === 'ER_SYNTAX_ERROR' || code === 'ER_NO_SUCH_TABLE') {
    appCode = code === 'ER_NO_SUCH_TABLE' ? 'ERR_NOT_FOUND' : 'ERR_SYNTAX';
  } else if (code === 'ER_BAD_DB_ERROR') {
    appCode = 'ERR_NOT_FOUND';
    hint = '数据库不存在';
  }

  return {
    code: appCode,
    message,
    sqlState: e.sqlState,
    driverCode: e.errno ?? code,
    retriable,
    hint,
  };
}
