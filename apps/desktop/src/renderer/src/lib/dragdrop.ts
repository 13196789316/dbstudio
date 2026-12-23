/**
 * 树节点拖拽载荷：对象（表/视图/函数/存储过程）拖入查询窗口用
 */
export interface TreeDragPayload {
  type: 'dbobject';
  connId: string;
  database: string;
  schema?: string;
  /** 对象名（插入编辑器的文本） */
  name: string;
  objectKind: 'table' | 'view' | 'function' | 'procedure';
}

export const TREE_DRAG_MIME = 'application/x-dbstudio-object';

export function readTreeDragPayload(dt: DataTransfer): TreeDragPayload | null {
  const raw = dt.getData(TREE_DRAG_MIME);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as TreeDragPayload;
    return p && p.type === 'dbobject' && p.name ? p : null;
  } catch {
    return null;
  }
}

/** 默认查询 SQL：按方言生成（MSSQL 用 TOP，MySQL 用 LIMIT） */
export function defaultSelectSql(payload: TreeDragPayload, dialect: 'mssql' | 'mysql'): string {
  // 非默认 schema 时带上限定，避免解析不到
  const target =
    dialect === 'mssql' && payload.schema && payload.schema.toLowerCase() !== 'dbo'
      ? `[${payload.schema.replace(/]/g, ']]')}].[${payload.name.replace(/]/g, ']]')}]`
      : dialect === 'mysql'
        ? `\`${payload.name.replace(/`/g, '``')}\``
        : `[${payload.name.replace(/]/g, ']]')}]`;
  return dialect === 'mssql'
    ? `SELECT TOP 100 * FROM ${target};`
    : `SELECT * FROM ${target} LIMIT 100;`;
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
