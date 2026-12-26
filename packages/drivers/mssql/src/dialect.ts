/**
 * SQL Server 方言适配：tedious 类型映射 + 错误规范化（spec §4.3 / §4.5）
 */
import type { ColumnMeta, UnifiedType, AppError, ErrorCode, CellValue } from '@dbstudio/shared';
import { formatUtcWallClock } from '@dbstudio/shared';

/** tedious TYPES 名 → 统一类型
 * 注意 tedious 对部分列返回族名（IntN / DecimalN / FloatN / BitN / DateTimeN …），
 * 需按 dataLength 细分。
 */
export function unifyType(typeName: string, dataLength?: number): UnifiedType {
  switch (typeName) {
    case 'Int':
    case 'SmallInt':
    case 'TinyInt':
      return 'int';
    case 'IntN':
      // 8 字节 = bigint，4 字节 = int
      return dataLength === 8 ? 'bigint' : 'int';
    case 'BigInt':
      return 'bigint';
    case 'Decimal':
    case 'Numeric':
    case 'Money':
    case 'SmallMoney':
    case 'DecimalN':
    case 'NumericN':
    case 'MoneyN':
    case 'SmallMoneyN':
      return 'decimal';
    case 'Float':
    case 'Real':
    case 'FloatN':
    case 'RealN':
      return 'float';
    case 'Bit':
    case 'BitN':
      return 'bool';
    case 'Date':
    case 'DateN':
      return 'date';
    case 'Time':
    case 'TimeN':
    case 'DateTime':
    case 'DateTimeN':
    case 'SmallDateTime':
    case 'SmallDateTimeN':
    case 'DateTime2':
    case 'DateTime2N':
    case 'DateTimeOffset':
    case 'DateTimeOffsetN':
      return 'timestamp';
    case 'Xml':
      return 'json';
    case 'VarBinary':
    case 'Binary':
    case 'Image':
    case 'VarBinaryN':
    case 'BinaryN':
      return 'bytes';
    case 'UniqueIdentifier':
    case 'UniqueIdentifierN':
    case 'VarChar':
    case 'Char':
    case 'NVarChar':
    case 'NChar':
    case 'Text':
    case 'NText':
    case 'VarCharN':
    case 'CharN':
    case 'NVarCharN':
    case 'NCharN':
    case 'TextN':
    case 'NTextN':
    case 'Variant':
    default:
      return 'string';
  }
}

export interface TediousColumn {
  colName: string;
  type: { name: string };
  dataLength?: number;
  precision?: number;
  scale?: number;
  nullable?: boolean;
}

export function toColumnMeta(col: TediousColumn): ColumnMeta {
  const type = unifyType(col.type.name, col.dataLength);
  return {
    name: col.colName,
    type,
    rawType: formatRawType(col),
    nullable: col.nullable,
    precision: col.precision,
    scale: col.scale,
    // tedious 的 readNumeric 按 double 除算，precision>15 必然丢精度（bigint 不受影响）
    precisionRisk:
      type === 'decimal' && typeof col.precision === 'number' && col.precision > 15,
  };
}

function formatRawType(col: TediousColumn): string {
  const t = stripN(col.type.name);
  switch (t) {
    case 'VarChar':
    case 'NVarChar':
    case 'Char':
    case 'NChar':
    case 'VarBinary':
    case 'Binary':
      return `${t}(${col.dataLength ?? 'max'})`;
    case 'Decimal':
    case 'Numeric':
      return `${t}(${col.precision ?? 18},${col.scale ?? 0})`;
    case 'IntN':
      return col.dataLength === 8 ? 'bigint' : 'int';
    case 'FloatN':
      return col.dataLength === 4 ? 'real' : 'float';
    default:
      return t;
  }
}

/** IntN → Int，DecimalN → Decimal … */
function stripN(name: string): string {
  return name.endsWith('N') && name.length > 2 ? name.slice(0, -1) : name;
}

/**
 * 值转换 → 跨进程传输表示
 * - Date → ISO string（不做 Date 克隆）
 * - bigint / decimal → string（防精度丢失）
 * - Buffer → base64 string（大对象懒加载在 M2）
 */
export function convertValue(value: unknown, unified: UnifiedType): CellValue {
  if (value === null || value === undefined) return null;

  if (value instanceof Date) {
    // tedious 把墙上时间构造为 UTC 分量 Date，必须按 UTC 分量还原
    return formatUtcWallClock(value);
  }

  if (Buffer.isBuffer(value)) {
    return value.toString('base64');
  }

  switch (unified) {
    case 'bigint':
    case 'decimal':
      return typeof value === 'string' ? value : String(value);
    case 'int':
      return typeof value === 'number' ? value : Number(value);
    case 'float':
      return typeof value === 'number' ? value : Number(value);
    case 'bool':
      return !!value;
    case 'string':
    case 'date':
    case 'timestamp':
    case 'json':
      return typeof value === 'string' ? value : String(value);
    default:
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? value
        : String(value);
  }
}

/* ---------------- 错误规范化 ---------------- */

interface TediousErrorLike {
  message?: string;
  number?: number;
  state?: number;
  class?: number;
  lineNumber?: number;
  procName?: string;
  code?: string;
}

export function normalizeError(raw: unknown): AppError {
  // tedious 有时用 AggregateError 包装（自身 message 为空，真实错误在 errors[] 里）
  const agg = raw as { errors?: unknown[] } | null;
  const inner =
    agg && Array.isArray(agg.errors) && agg.errors.length > 0
      ? (agg.errors[0] as TediousErrorLike)
      : null;
  const e = (inner ?? raw ?? {}) as TediousErrorLike;
  const num = e.number;
  // message 兜底链：内层 → 自身 → 错误号 → 通用文案（绝不为空，避免 UI 显示空白错误）
  const message =
    e.message ||
    (num !== undefined ? `SQL Server 错误号 ${num}` : '') ||
    ((raw as Error)?.message ?? '') ||
    '数据库执行失败（无详细信息）';
  let code: ErrorCode = 'ERR_INTERNAL';
  let retriable = false;
  let hint: string | undefined;

  if (/cancel/i.test(message)) {
    code = 'ERR_CANCELED';
    hint = '查询已被取消';
  } else if (num === 18456 || num === 18470 || num === 18452) {
    code = 'ERR_AUTH';
    hint = '检查用户名/密码，或确认该账号有权限登录此实例';
  } else if (num === 208) {
    code = 'ERR_NOT_FOUND';
    hint = '对象不存在，可能库名/表名写错或未切换到对应数据库';
  } else if (
    num === 102 ||
    num === 105 ||
    num === 156 ||
    num === 207 ||
    num === 2812 ||
    num === 4104
  ) {
    code = 'ERR_SYNTAX';
    hint = 'SQL 语法错误，注意低版本不支持 2012+ 函数';
  } else if (num === -2 || e.code === 'ETIMEOUT') {
    code = 'ERR_TIMEOUT';
    retriable = true;
    hint = '语句超时，可在设置中调整查询超时时间';
  } else if (e.code === 'ESOCKET' || e.code === 'ECONNCLOSED' || num === 10054 || num === 10060 || num === 10061) {
    code = 'ERR_CONN_LOST';
    retriable = true;
    hint = '连接已断开，检查网络或实例是否存活';
  } else if (num === 229 || num === 230 || num === 262 || num === 297) {
    code = 'ERR_AUTH';
    hint = '当前账号没有该操作的权限';
  }

  const position =
    typeof e.lineNumber === 'number' && e.lineNumber > 0
      ? { line: e.lineNumber, column: 1 }
      : undefined;

  return {
    code,
    message,
    detail: num !== undefined ? `SQL Server 错误号 ${num}${e.state !== undefined ? `, 状态 ${e.state}` : ''}` : undefined,
    position,
    driverCode: num,
    retriable,
    hint,
  };
}
