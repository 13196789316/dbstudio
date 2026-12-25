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

/** 默认查询 SQL：按方言生成（MSSQL 用 TOP，MySQL/PG 用 LIMIT） */
export function defaultSelectSql(payload: TreeDragPayload, dialect: 'mssql' | 'mysql' | 'pg'): string {
  const qMssql = (s: string) => `[${s.replace(/]/g, ']]')}]`;
  const qMysql = (s: string) => `\`${s.replace(/`/g, '``')}\``;
  const qPg = (s: string) => `"${s.replace(/"/g, '""')}"`;
  // 非默认 schema 时带上限定，避免解析不到
  let target: string;
  if (dialect === 'mssql') {
    target =
      payload.schema && payload.schema.toLowerCase() !== 'dbo'
        ? `${qMssql(payload.schema)}.${qMssql(payload.name)}`
        : qMssql(payload.name);
  } else if (dialect === 'pg') {
    target =
      payload.schema && payload.schema !== 'public'
        ? `${qPg(payload.schema)}.${qPg(payload.name)}`
        : qPg(payload.name);
  } else {
    target = qMysql(payload.name);
  }
  return dialect === 'mssql'
    ? `SELECT TOP 100 * FROM ${target};`
    : `SELECT * FROM ${target} LIMIT 100;`;
}
