/**
 * 表结构 DDL 生成（spec §13）
 *
 * 比较原结构与新结构 → 生成方言特定的 ALTER/CREATE 语句，并标注危险操作：
 *   - 删列 / 缩小类型 / 加非空无默认值列 / 删主键 → danger，需二次确认
 */
import type { TableRef } from './changes.ts';
import type { Dialect } from './changes.ts';
import type { IndexInfo } from '@dbstudio/shared';
import { qMssqlName, qMysqlName, qPgName } from './quote.ts';

export type { Dialect };

export interface ColumnDef {
  name: string;
  /** 基类型名：nvarchar / decimal / int … */
  type: string;
  length?: number | 'max';
  precision?: number;
  scale?: number;
  nullable: boolean;
  defaultValue?: string | null;
  autoIncrement?: boolean;
  comment?: string;
  /** UI 改名时记录来源，用于生成 RENAME 而非 DROP+ADD */
  renamedFrom?: string;
}

export interface TableDef {
  columns: ColumnDef[];
  primaryKey: string[];
  comment?: string;
  /** 非主键索引（主键由 primaryKey 字段管理） */
  indexes?: IndexInfo[];
}

export type DdlOp =
  | { kind: 'addColumn'; column: ColumnDef }
  | { kind: 'dropColumn'; name: string; before: ColumnDef }
  | { kind: 'alterColumn'; before: ColumnDef; after: ColumnDef }
  | { kind: 'renameColumn'; from: string; to: string }
  | { kind: 'setPrimaryKey'; before: string[]; after: string[] }
  | { kind: 'setTableComment'; before?: string; after?: string }
  | { kind: 'addIndex'; index: IndexInfo }
  | { kind: 'dropIndex'; name: string; index: IndexInfo }
  | { kind: 'setColumnComment'; name: string; before?: string; after?: string; /** MySQL MODIFY 需重述完整列定义 */ column: ColumnDef };

export interface DdlStatement {
  sql: string;
  label: string;
  /** 非空 = 危险操作，需二次确认 */
  danger?: string;
}

/* ------------------------------------------------------------------ */
/* 类型目录（按方言）                                                    */
/* ------------------------------------------------------------------ */

export interface TypeEntry {
  /** 基类型名 */
  name: string;
  /** 需要长度（varchar 等） */
  hasLength?: boolean;
  /** 需要 precision/scale（decimal） */
  hasPrecision?: boolean;
  /** 是否支持自增 */
  canIdentity?: boolean;
  group: 'int' | 'decimal' | 'string' | 'date' | 'binary' | 'other';
}

export const MSSQL_TYPES: TypeEntry[] = [
  { name: 'int', group: 'int', canIdentity: true },
  { name: 'bigint', group: 'int', canIdentity: true },
  { name: 'smallint', group: 'int' },
  { name: 'tinyint', group: 'int' },
  { name: 'bit', group: 'int' },
  { name: 'decimal', group: 'decimal', hasPrecision: true },
  { name: 'numeric', group: 'decimal', hasPrecision: true },
  { name: 'money', group: 'decimal' },
  { name: 'float', group: 'decimal' },
  { name: 'real', group: 'decimal' },
  { name: 'date', group: 'date' },
  { name: 'time', group: 'date' },
  { name: 'datetime', group: 'date' },
  { name: 'datetime2', group: 'date' },
  { name: 'smalldatetime', group: 'date' },
  { name: 'datetimeoffset', group: 'date' },
  { name: 'char', group: 'string', hasLength: true },
  { name: 'varchar', group: 'string', hasLength: true },
  { name: 'nchar', group: 'string', hasLength: true },
  { name: 'nvarchar', group: 'string', hasLength: true },
  { name: 'text', group: 'string' },
  { name: 'ntext', group: 'string' },
  { name: 'binary', group: 'binary', hasLength: true },
  { name: 'varbinary', group: 'binary', hasLength: true },
  { name: 'image', group: 'binary' },
  { name: 'uniqueidentifier', group: 'other' },
  { name: 'xml', group: 'other' },
];

export const MYSQL_TYPES: TypeEntry[] = [
  { name: 'int', group: 'int', canIdentity: true },
  { name: 'bigint', group: 'int', canIdentity: true },
  { name: 'smallint', group: 'int' },
  { name: 'tinyint', group: 'int' },
  { name: 'bit', group: 'int' },
  { name: 'decimal', group: 'decimal', hasPrecision: true },
  { name: 'float', group: 'decimal' },
  { name: 'double', group: 'decimal' },
  { name: 'date', group: 'date' },
  { name: 'datetime', group: 'date' },
  { name: 'timestamp', group: 'date' },
  { name: 'time', group: 'date' },
  { name: 'year', group: 'date' },
  { name: 'char', group: 'string', hasLength: true },
  { name: 'varchar', group: 'string', hasLength: true },
  { name: 'tinytext', group: 'string' },
  { name: 'text', group: 'string' },
  { name: 'mediumtext', group: 'string' },
  { name: 'longtext', group: 'string' },
  { name: 'binary', group: 'binary', hasLength: true },
  { name: 'varbinary', group: 'binary', hasLength: true },
  { name: 'blob', group: 'binary' },
  { name: 'json', group: 'other' },
  { name: 'enum', group: 'other' },
];

export function typeCatalog(d: Dialect): TypeEntry[] {
  return d === 'mssql' ? MSSQL_TYPES : MYSQL_TYPES; // PG 主链路不走类型目录（类型名取服务端原生）
}

/* ------------------------------------------------------------------ */
/* 类型格式化                                                           */
/* ------------------------------------------------------------------ */

export function formatType(d: Dialect, c: ColumnDef): string {
  const t = c.type.toLowerCase();
  if (d === 'pg') {
    // PG 类型名是服务端原生名（integer/character varying/numeric…），补长度/精度即可
    if (/^(character varying|varchar|char|character|bit varying)$/.test(t) && c.length != null) {
      return `${t}(${c.length})`;
    }
    if (/^(numeric|decimal)$/.test(t) && c.precision != null) {
      return `${t}(${c.precision},${c.scale ?? 0})`;
    }
    return t;
  }
  const entry = typeCatalog(d).find((x) => x.name === t);
  if (entry?.hasPrecision && c.precision != null) {
    return `${t}(${c.precision},${c.scale ?? 0})`;
  }
  if (entry?.hasLength) {
    const len = c.length === 'max' ? (d === 'mssql' ? 'max' : '16777215') : String(c.precision ?? c.length ?? 255);
    return `${t}(${len})`;
  }
  return t;
}

/** 判断类型是否「缩小」了（危险） */
export function isShrink(before: ColumnDef, after: ColumnDef): boolean {
  const b = before.type.toLowerCase();
  const a = after.type.toLowerCase();
  if (b !== a) {
    const rank: Record<string, number> = {
      tinyint: 1, smallint: 2, int: 3, bigint: 4,
      real: 5, float: 6,
      date: 7, smalldatetime: 8, datetime: 9, datetime2: 10, datetimeoffset: 11,
    };
    if (rank[b] && rank[a] && rank[a] < rank[b]) return true;
  }
  // 长度/精度变小
  const bl = typeof before.length === 'number' ? before.length : before.length === 'max' ? Number.MAX_SAFE_INTEGER : 0;
  const al = typeof after.length === 'number' ? after.length : after.length === 'max' ? Number.MAX_SAFE_INTEGER : 0;
  if (bl > 0 && al > 0 && al < bl) return true;
  const bp = before.precision ?? 0;
  const ap = after.precision ?? 0;
  if (bp > 0 && ap > 0 && ap < bp) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* diff                                                                */
/* ------------------------------------------------------------------ */

export function diffTable(before: TableDef, after: TableDef): DdlOp[] {
  const ops: DdlOp[] = [];
  const beforeMap = new Map(before.columns.map((c) => [c.name, c]));
  const afterNames = new Set(after.columns.map((c) => c.name));

  // 改名（UI 标记了 renamedFrom）
  for (const c of after.columns) {
    if (c.renamedFrom && c.renamedFrom !== c.name && beforeMap.has(c.renamedFrom)) {
      ops.push({ kind: 'renameColumn', from: c.renamedFrom, to: c.name });
    }
  }

  // 删除
  for (const c of before.columns) {
    const stillThere = afterNames.has(c.name) || after.columns.some((x) => x.renamedFrom === c.name);
    if (!stillThere) ops.push({ kind: 'dropColumn', name: c.name, before: c });
  }

  // 新增 / 修改
  for (const c of after.columns) {
    const origin = c.renamedFrom ? beforeMap.get(c.renamedFrom) : beforeMap.get(c.name);
    if (!origin) {
      ops.push({ kind: 'addColumn', column: c });
    } else if (isModified(origin, c)) {
      ops.push({ kind: 'alterColumn', before: origin, after: c });
    }
  }

  // 主键
  const pkBefore = [...before.primaryKey].sort().join(',');
  const pkAfter = [...after.primaryKey].sort().join(',');
  if (pkBefore !== pkAfter) {
    ops.push({ kind: 'setPrimaryKey', before: before.primaryKey, after: after.primaryKey });
  }

  // 索引（非主键：主键由 primaryKey 管理）
  const idxBefore = new Map(
    (before.indexes ?? []).filter((i) => !i.primary).map((i) => [i.name, i])
  );
  const idxAfter = new Map(
    (after.indexes ?? []).filter((i) => !i.primary).map((i) => [i.name, i])
  );
  for (const [name, ix] of idxAfter) {
    if (!idxBefore.has(name)) ops.push({ kind: 'addIndex', index: ix });
  }
  for (const [name, ix] of idxBefore) {
    if (!idxAfter.has(name)) ops.push({ kind: 'dropIndex', name, index: ix });
  }

  // 表注释
  if ((before.comment ?? '') !== (after.comment ?? '')) {
    ops.push({ kind: 'setTableComment', before: before.comment, after: after.comment });
  }

  // 列注释（存量列；新列注释随 addColumn/建表走）
  for (const c of after.columns) {
    const origin = c.renamedFrom ? beforeMap.get(c.renamedFrom) : beforeMap.get(c.name);
    if (origin && (origin.comment ?? '') !== (c.comment ?? '')) {
      ops.push({
        kind: 'setColumnComment',
        name: c.name,
        before: origin.comment,
        after: c.comment,
        column: c,
      });
    }
  }

  return ops;
}

function isModified(a: ColumnDef, b: ColumnDef): boolean {
  return (
    a.type.toLowerCase() !== b.type.toLowerCase() ||
    a.length !== b.length ||
    a.precision !== b.precision ||
    a.scale !== b.scale ||
    a.nullable !== b.nullable ||
    (a.defaultValue ?? '') !== (b.defaultValue ?? '') ||
    !!a.autoIncrement !== !!b.autoIncrement
  );
}

/* ------------------------------------------------------------------ */
/* 生成 DDL                                                            */
/* ------------------------------------------------------------------ */

function q(d: Dialect, name: string): string {
  return d === 'mssql' ? qMssqlName(name) : d === 'pg' ? qPgName(name) : qMysqlName(name);
}

function qualify(d: Dialect, t: TableRef): string {
  if (d === 'mssql') {
    return `${q(d, t.database)}.${q(d, t.schema ?? 'dbo')}.${q(d, t.table)}`;
  }
  if (d === 'pg') {
    return `${q(d, t.schema ?? 'public')}.${q(d, t.table)}`; // PG 连接绑定单库，用两段名
  }
  return `${q(d, t.database)}.${q(d, t.table)}`;
}

function colSpec(d: Dialect, c: ColumnDef): string {
  const parts = [formatType(d, c)];
  if (c.autoIncrement) {
    parts.push(
      d === 'mssql' ? 'IDENTITY(1,1)' : d === 'pg' ? 'GENERATED BY DEFAULT AS IDENTITY' : 'AUTO_INCREMENT'
    );
  }
  parts.push(c.nullable ? 'NULL' : 'NOT NULL');
  if (c.defaultValue != null && c.defaultValue !== '' && !c.autoIncrement) {
    parts.push(`DEFAULT ${c.defaultValue}`);
  }
  // MySQL 列注释内联在列定义里
  if (d === 'mysql' && c.comment != null && c.comment !== '') {
    parts.push(`COMMENT '${c.comment.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
  }
  return parts.join(' ');
}

/* ---------------- 注释（MSSQL 扩展属性 / MySQL COMMENT） ---------------- */

function nstr(s: string): string {
  return `N'${s.replace(/'/g, "''")}'`;
}

function mstr(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/** MSSQL：按对象实际类型（表/视图）设置 MS_Description */
function mssqlTableCommentSql(ref: TableRef, before?: string, after?: string): string {
  const schema = ref.schema ?? 'dbo';
  const path = `${qMssqlName(ref.database)}.${qMssqlName(schema)}.${qMssqlName(ref.table)}`;
  const args = `@name=N'MS_Description', @value=${nstr(after ?? '')}, ` +
    `@level0type=N'SCHEMA', @level0name=${nstr(schema)}, ` +
    `@level1type=@lt, @level1name=${nstr(ref.table)}`;
  const head =
    `DECLARE @lt sysname = CASE WHEN OBJECT_ID(N'${path.replace(/'/g, "''")}', N'V') IS NOT NULL ` +
    `THEN N'VIEW' ELSE N'TABLE' END;`;
  if (!before && after) return `${head}\nEXEC sys.sp_addextendedproperty ${args};`;
  if (before && after) return `${head}\nEXEC sys.sp_updateextendedproperty ${args};`;
  if (before && !after)
    return (
      `${head}\nEXEC sys.sp_dropextendedproperty @name=N'MS_Description', ` +
      `@level0type=N'SCHEMA', @level0name=${nstr(schema)}, ` +
      `@level1type=@lt, @level1name=${nstr(ref.table)};`
    );
  return '';
}

function mssqlColumnCommentSql(ref: TableRef, col: string, before?: string, after?: string): string {
  const schema = ref.schema ?? 'dbo';
  const path = `${qMssqlName(ref.database)}.${qMssqlName(schema)}.${qMssqlName(ref.table)}`;
  const head =
    `DECLARE @lt sysname = CASE WHEN OBJECT_ID(N'${path.replace(/'/g, "''")}', N'V') IS NOT NULL ` +
    `THEN N'VIEW' ELSE N'TABLE' END;`;
  const args =
    `@name=N'MS_Description', @value=${nstr(after ?? '')}, ` +
    `@level0type=N'SCHEMA', @level0name=${nstr(schema)}, ` +
    `@level1type=@lt, @level1name=${nstr(ref.table)}, ` +
    `@level2type=N'COLUMN', @level2name=${nstr(col)}`;
  if (!before && after) return `${head}\nEXEC sys.sp_addextendedproperty ${args};`;
  if (before && after) return `${head}\nEXEC sys.sp_updateextendedproperty ${args};`;
  if (before && !after)
    return (
      `${head}\nEXEC sys.sp_dropextendedproperty @name=N'MS_Description', ` +
      `@level0type=N'SCHEMA', @level0name=${nstr(schema)}, ` +
      `@level1type=@lt, @level1name=${nstr(ref.table)}, ` +
      `@level2type=N'COLUMN', @level2name=${nstr(col)};`
    );
  return '';
}

/** 评估危险等级：返回说明文字表示危险 */
export function assessRisk(op: DdlOp): string | null {
  switch (op.kind) {
    case 'dropColumn':
      return `将删除列「${op.name}」及其全部数据，不可撤销`;
    case 'alterColumn': {
      if (isShrink(op.before, op.after)) {
        return `列「${op.after.name}」类型被缩小，可能导致数据截断或转换失败`;
      }
      if (!op.after.nullable && op.before.nullable && !op.after.defaultValue && !op.after.autoIncrement) {
        return `列「${op.after.name}」改为非空但未设默认值，已有行若含 NULL 将失败`;
      }
      return null;
    }
    case 'setPrimaryKey':
      if (op.before.length > 0 && op.after.length === 0) return '将移除主键，失去行唯一定位能力';
      return null;
    default:
      return null;
  }
}

export function generateDdl(ops: DdlOp[], d: Dialect, ref: TableRef): DdlStatement[] {
  const target = qualify(d, ref);
  const out: DdlStatement[] = [];

  // MySQL：列类型/注释变化都走 MODIFY（colSpec 内联 COMMENT），
  // 已在 alterColumn 里带上注释的列无需再单独 MODIFY 一次
  const alteredCols = new Set(
    ops.filter((o): o is Extract<DdlOp, { kind: 'alterColumn' }> => o.kind === 'alterColumn').map((o) => o.after.name)
  );

  for (const op of ops) {
    const danger = assessRisk(op);
    switch (op.kind) {
      case 'addColumn':
        out.push({
          sql:
            d === 'mssql'
              ? `ALTER TABLE ${target} ADD ${q(d, op.column.name)} ${colSpec(d, op.column)};`
              : `ALTER TABLE ${target} ADD COLUMN ${q(d, op.column.name)} ${colSpec(d, op.column)};`,
          label: `新增列 ${op.column.name}（${formatType(d, op.column)}）`,
        });
        break;
      case 'dropColumn':
        out.push({
          sql:
            d === 'mssql'
              ? `ALTER TABLE ${target} DROP COLUMN ${q(d, op.name)};`
              : `ALTER TABLE ${target} DROP COLUMN ${q(d, op.name)};`,
          label: `删除列 ${op.name}`,
          danger: danger ?? undefined,
        });
        break;
      case 'alterColumn':
        out.push({
          sql:
            d === 'mssql'
              ? `ALTER TABLE ${target} ALTER COLUMN ${q(d, op.after.name)} ${colSpec(d, op.after)};`
              : `ALTER TABLE ${target} MODIFY COLUMN ${q(d, op.after.name)} ${colSpec(d, op.after)};`,
          label: `修改列 ${op.after.name}（${formatType(d, op.before)} → ${formatType(d, op.after)}）`,
          danger: danger ?? undefined,
        });
        break;
      case 'renameColumn':
        out.push({
          sql:
            d === 'mssql'
              ? `EXEC sp_rename N'${ref.schema ?? 'dbo'}.${ref.table}.${op.from}', N'${op.to}', 'COLUMN';`
              : `ALTER TABLE ${target} CHANGE COLUMN ${q(d, op.from)} ${q(d, op.to)} ${colSpec(d, { name: op.to, type: 'varchar', length: 255, nullable: true })};`,
          label: `重命名列 ${op.from} → ${op.to}`,
          danger: d === 'mysql' ? 'MySQL 的 CHANGE COLUMN 需重述完整类型，请核对生成的语句' : undefined,
        });
        break;
      case 'setPrimaryKey': {
        const pkName = `PK_${ref.table}`;
        if (op.before.length > 0) {
          out.push({
            sql:
              d === 'mssql'
                ? `ALTER TABLE ${target} DROP CONSTRAINT [${pkName}];`
                : `ALTER TABLE ${target} DROP PRIMARY KEY;`,
            label: `移除主键（${op.before.join(', ') || '无'}）`,
            danger: op.after.length === 0 ? (danger ?? undefined) : undefined,
          });
        }
        if (op.after.length > 0) {
          const cols = op.after.map((c) => q(d, c)).join(', ');
          out.push({
            sql:
              d === 'mssql'
                ? `ALTER TABLE ${target} ADD CONSTRAINT [${pkName}] PRIMARY KEY (${cols});`
                : `ALTER TABLE ${target} ADD PRIMARY KEY (${cols});`,
            label: `设置主键（${op.after.join(', ')}）`,
          });
        }
        break;
      }
      case 'setTableComment': {
        if (d === 'mssql') {
          const sql = mssqlTableCommentSql(ref, op.before, op.after);
          if (sql) out.push({ sql, label: op.after ? '设置表注释' : '清除表注释' });
        } else {
          out.push({
            sql: `ALTER TABLE ${target} COMMENT=${mstr(op.after ?? '')};`,
            label: op.after ? '设置表注释' : '清除表注释',
          });
        }
        break;
      }
      case 'addIndex': {
        const cols = op.index.columns.map((c) => q(d, c)).join(', ');
        const u = op.index.unique ? 'UNIQUE ' : '';
        out.push({
          sql:
            d === 'mssql'
              ? `CREATE ${u}INDEX ${q(d, op.index.name)} ON ${target} (${cols});`
              : d === 'pg'
                ? `CREATE ${u}INDEX ${q(d, op.index.name)} ON ${target} (${cols});`
                : `CREATE ${u}INDEX \`${op.index.name.replace(/`/g, '``')}\` ON ${target} (${cols});`,
          label: `新建索引 ${op.index.name}${op.index.unique ? '（唯一）' : ''}`,
        });
        break;
      }
      case 'dropIndex': {
        out.push({
          sql:
            d === 'mssql'
              ? `DROP INDEX ${q(d, op.name)} ON ${target};`
              : d === 'pg'
                ? `DROP INDEX ${q(d, ref.schema ?? 'public')}.${q(d, op.name)};`
                : `DROP INDEX \`${op.name.replace(/`/g, '``')}\` ON ${target};`,
          label: `删除索引 ${op.name}`,
        });
        break;
      }
      case 'setColumnComment': {
        if (d === 'mysql') {
          if (alteredCols.has(op.name)) break; // alterColumn 的 colSpec 已内联 COMMENT
          out.push({
            sql: `ALTER TABLE ${target} MODIFY COLUMN ${q(d, op.name)} ${colSpec(d, { ...op.column, comment: op.after })};`,
            label: op.after ? `设置列注释 ${op.name}` : `清除列注释 ${op.name}`,
          });
        } else {
          const sql = mssqlColumnCommentSql(ref, op.name, op.before, op.after);
          if (sql) out.push({ sql, label: op.after ? `设置列注释 ${op.name}` : `清除列注释 ${op.name}` });
        }
        break;
      }
    }
  }
  return out;
}

/** 建表 DDL（含表/列注释；MySQL 内联，MSSQL 用扩展属性语句） */
export function generateCreateTable(def: TableDef, d: Dialect, ref: TableRef): DdlStatement[] {
  const cols = def.columns.map((c) => `  ${q(d, c.name)} ${colSpec(d, c)}`);
  if (def.primaryKey.length > 0) {
    cols.push(
      d === 'mssql'
        ? `  CONSTRAINT [PK_${ref.table}] PRIMARY KEY (${def.primaryKey.map((c) => q(d, c)).join(', ')})`
        : `  PRIMARY KEY (${def.primaryKey.map((c) => q(d, c)).join(', ')})`
    );
  }
  let sql = `CREATE TABLE ${qualify(d, ref)} (\n${cols.join(',\n')}\n)`;
  if (d === 'mysql' && def.comment) sql += ` COMMENT=${mstr(def.comment)}`;
  sql += ';';

  const out: DdlStatement[] = [
    {
      sql,
      label: `新建表 ${ref.table}`,
      danger: def.columns.length === 0 ? '表至少需要一列' : undefined,
    },
  ];

  // MSSQL 注释走扩展属性（MySQL 已内联）
  if (d === 'mssql') {
    if (def.comment) {
      const s = mssqlTableCommentSql(ref, undefined, def.comment);
      if (s) out.push({ sql: s, label: '设置表注释' });
    }
    for (const c of def.columns) {
      if (!c.comment) continue;
      const s = mssqlColumnCommentSql(ref, c.name, undefined, c.comment);
      if (s) out.push({ sql: s, label: `设置列注释 ${c.name}` });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 对象定义 → 修改语句（设计视图/函数/存储过程的保存路径）                */
/* ------------------------------------------------------------------ */

export interface AlterPlan {
  statements: string[];
  label: string;
  /** 需要用户确认的原因（如 DROP+CREATE 重建） */
  danger?: string;
}

/**
 * 把对象定义 SQL（CREATE ...）转成可执行的修改语句。
 * - MSSQL：CREATE → ALTER（2008 R2 兼容，不用 2016+ 的 CREATE OR ALTER）
 * - MySQL 视图：CREATE → CREATE OR REPLACE
 * - MySQL 存储过程/函数：无 REPLACE，需 DROP IF EXISTS + CREATE 两步
 */
export function planAlterDefinition(sql: string, d: Dialect, ref: TableRef): AlterPlan {
  const trimmed = sql.trim();

  if (d === 'mssql') {
    // 定义可能带前导注释（`/* 用法: exec p */ CREATE PROC ...`），
    // 跳过注释与空白后再定位 CREATE，替换为 ALTER
    const m = /^((?:\s|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))*)CREATE\b/i.exec(trimmed);
    if (!m) {
      return {
        statements: [trimmed],
        label: '执行定义',
        danger: '语句未以 CREATE 开头（跳过前导注释后），无法自动转为 ALTER，请核对后再执行',
      };
    }
    const lead = m[1];
    const afterCreate = trimmed.slice(lead.length + 'CREATE'.length);
    return { statements: [`${lead}ALTER${afterCreate}`], label: '更新对象定义' };
  }

  // PG：CREATE OR REPLACE FUNCTION/PROCEDURE/VIEW 原生支持
  if (d === 'pg') {
    // pg_get_functiondef 返回的定义本身已带 OR REPLACE
    if (/\bCREATE\s+OR\s+REPLACE\b/i.test(trimmed)) {
      return { statements: [trimmed], label: '更新对象定义' };
    }
    const m = /^((?:\s|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))*)CREATE\b/i.exec(trimmed);
    if (!m) {
      return {
        statements: [trimmed],
        label: '执行定义',
        danger: '语句未以 CREATE 开头，无法自动转为 CREATE OR REPLACE，请核对后再执行',
      };
    }
    return {
      statements: [`${m[1]}CREATE OR REPLACE${trimmed.slice(m[0].length)}`],
      label: '更新对象定义',
    };
  }

  // MySQL：头部 120 字符内出现 VIEW / PROCEDURE / FUNCTION 判型
  const head = trimmed.slice(0, 160);
  if (/\bVIEW\b/i.test(head)) {
    return {
      statements: [trimmed.replace(/^CREATE\b/i, 'CREATE OR REPLACE')],
      label: '更新视图定义',
    };
  }
  if (/\bPROCEDURE\b/i.test(head)) {
    return {
      statements: [`DROP PROCEDURE IF EXISTS ${qualify(d, ref)};`, trimmed],
      label: '重建存储过程',
      danger: 'MySQL 修改存储过程需先 DROP 再 CREATE（同名重建）',
    };
  }
  if (/\bFUNCTION\b/i.test(head)) {
    return {
      statements: [`DROP FUNCTION IF EXISTS ${qualify(d, ref)};`, trimmed],
      label: '重建函数',
      danger: 'MySQL 修改函数需先 DROP 再 CREATE（同名重建）',
    };
  }
  return {
    statements: [trimmed],
    label: '执行定义',
    danger: '无法识别的对象类型（期望 VIEW / PROCEDURE / FUNCTION），请核对语句',
  };
}
