/**
 * 占位符改写：MySQL 原生 `?`；MSSQL/tedious 只支持命名参数 `@pN`。
 * 只替换字符串/注释之外的顶层 `?`。
 */

export function toAtParams(sql: string): { sql: string; count: number } {
  let out = '';
  let count = 0;
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];

    if (ch === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') out += sql[i++];
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) out += sql[i++];
      if (i < n) {
        out += sql[i++];
        out += sql[i++];
      }
      continue;
    }
    if (ch === "'") {
      out += sql[i++];
      while (i < n) {
        if (sql[i] === "'") {
          out += sql[i++];
          if (sql[i] === "'") out += sql[i++];
          else break;
        } else out += sql[i++];
      }
      continue;
    }
    if (ch === '"') {
      out += sql[i++];
      while (i < n && sql[i] !== '"') out += sql[i++];
      if (i < n) out += sql[i++];
      continue;
    }
    if (ch === '[') {
      while (i < n && sql[i] !== ']') out += sql[i++];
      if (i < n) out += sql[i++];
      continue;
    }
    if (ch === '`') {
      while (i < n && sql[i] !== '`') out += sql[i++];
      if (i < n) out += sql[i++];
      continue;
    }

    if (ch === '?') {
      count++;
      out += `@p${count}`;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return { sql: out, count };
}
