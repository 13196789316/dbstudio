/** 标识符引用 */
export function qMssqlName(name: string): string {
  return `[${name.replace(/]/g, ']]')}]`;
}

export function qMysqlName(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

/** PG 标识符引用（双引号，内部 " 双写） */
export function qPgName(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** PG 字符串字面量（standard_conforming_strings=on，'' 转义即可） */
export function pgLiteral(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** SQL 字符串字面量 */
export function sqlLiteral(s: string): string {
  return `N'${s.replace(/'/g, "''")}'`;
}

export function mysqlLiteral(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}
