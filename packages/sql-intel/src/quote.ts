/** 标识符引用 */
export function qMssqlName(name: string): string {
  return `[${name.replace(/]/g, ']]')}]`;
}

export function qMysqlName(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

/** SQL 字符串字面量 */
export function sqlLiteral(s: string): string {
  return `N'${s.replace(/'/g, "''")}'`;
}

export function mysqlLiteral(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}
