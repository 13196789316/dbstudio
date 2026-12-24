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
