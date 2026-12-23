/**
 * 轻量 SQL 扫描器：跟踪括号深度、字符串、注释状态，
 * 用于安全地做语句拆分与顶层 ORDER BY 提取（不解析语义）。
 */

export interface ScanIndex {
  /** 顶层（depth 0）关键字命中位置 */
  topLevelKeywords: { keyword: string; start: number; end: number }[];
  /** 顶层分号位置 */
  topLevelSemis: number[];
  /** 顶层 ORDER BY 子句的起止（含 ORDER BY 关键字到语句尾） */
  topLevelOrderBy: { start: number; clause: string } | null;
  /** 是否以 WITH (CTE) 开头 */
  startsWithCte: boolean;
}

const KEYWORDS = ['ORDER', 'GROUP', 'WHERE', 'UNION', 'WITH', 'SELECT', 'FROM', 'HAVING'];

export function scanSql(sql: string): ScanIndex {
  const topLevelKeywords: ScanIndex['topLevelKeywords'] = [];
  const topLevelSemis: number[] = [];
  let depth = 0;
  let i = 0;
  let lastOrderBy: { start: number } | null = null;
  let startsWithCte = false;

  const n = sql.length;
  while (i < n) {
    const ch = sql[i];

    // 行注释
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    // 块注释
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // 单引号字符串
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2;
          else {
            i++;
            break;
          }
        } else i++;
      }
      continue;
    }
    // 双引号标识符
    if (ch === '"') {
      i++;
      while (i < n && sql[i] !== '"') i++;
      i++;
      continue;
    }
    // 方括号标识符 [name]
    if (ch === '[') {
      while (i < n && sql[i] !== ']') i++;
      i++;
      continue;
    }
    // 反引号标识符
    if (ch === '`') {
      while (i < n && sql[i] !== '`') i++;
      i++;
      continue;
    }

    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }

    if (depth === 0 && ch === ';') {
      topLevelSemis.push(i);
      i++;
      continue;
    }

    // 顶层关键字
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(sql[i])) i++;
      const word = sql.slice(start, i).toUpperCase();
      if (KEYWORDS.includes(word)) {
        topLevelKeywords.push({ keyword: word, start, end: i });
        if (word === 'WITH' && topLevelKeywords.length === 1) startsWithCte = true;
        if (word === 'ORDER') {
          // 确认后面跟 BY
          let j = i;
          while (j < n && /\s/.test(sql[j])) j++;
          if (sql.slice(j, j + 2).toLowerCase() === 'by') {
            lastOrderBy = { start };
          }
        }
      }
      continue;
    }

    i++;
  }

  return {
    topLevelKeywords,
    topLevelSemis,
    topLevelOrderBy: lastOrderBy
      ? { start: lastOrderBy.start, clause: sql.slice(lastOrderBy.start) }
      : null,
    startsWithCte,
  };
}

/** 按顶层分号拆语句；保留原文（含末尾分号） */
export function splitStatements(sql: string): string[] {
  const idx = scanSql(sql);
  if (idx.topLevelSemis.length === 0) {
    const trimmed = sql.trim();
    return trimmed ? [trimmed] : [];
  }
  const parts: string[] = [];
  let prev = 0;
  for (const semi of idx.topLevelSemis) {
    const part = sql.slice(prev, semi + 1).trim();
    if (part) parts.push(part);
    prev = semi + 1;
  }
  const tail = sql.slice(prev).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** SQL Server 批处理分隔符 GO（独占一行） */
export function splitBatches(sql: string): string[] {
  const lines = sql.split(/\r?\n/);
  const batches: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^\s*GO\s*(--.*)?$/i.test(line)) {
      const batch = current.join('\n').trim();
      if (batch) batches.push(batch);
      current = [];
    } else {
      current.push(line);
    }
  }
  const tail = current.join('\n').trim();
  if (tail) batches.push(tail);
  return batches;
}

/** 提取并移除顶层 ORDER BY，返回改写所需的两段 */
export function extractTopLevelOrderBy(sql: string): {
  body: string;
  orderBy: string | null;
} {
  const idx = scanSql(sql);
  if (!idx.topLevelOrderBy) {
    return { body: sql.trim(), orderBy: null };
  }
  const body = sql.slice(0, idx.topLevelOrderBy.start).trim();
  // ORDER BY 子句去掉 "ORDER BY" 前缀，只留排序表达式
  const clause = idx.topLevelOrderBy.clause.replace(/^\s*ORDER\s+BY\s+/i, '').trim();
  return { body, orderBy: clause || null };
}
