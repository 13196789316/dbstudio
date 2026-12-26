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

/* ------------------------------------------------------------------ */
/* 单表查询检测（结果集就地编辑的前置条件）                              */
/* ------------------------------------------------------------------ */

export interface SingleTableRef {
  database?: string;
  schema?: string;
  table: string;
}

const unquoteIdent = (s: string): string =>
  s.replace(/^\[/, '').replace(/\]$/, '').replace(/^`/, '').replace(/`$/, '').replace(/^"/, '').replace(/"$/, '');

/**
 * 保守检测「可写回的单表查询」：
 * SELECT ... FROM <table> [别名] [WHERE] [ORDER BY] [LIMIT/OFFSET]
 * 拒绝：JOIN / UNION / GROUP BY / 子查询 / FROM 多表 / SELECT 列表中的函数或子查询列
 * （top(n) 例外）。检测失败返回 null → 结果集只读。
 */
export function detectSingleTable(
  sql: string,
  dialect: 'mssql' | 'mysql' | 'pg'
): SingleTableRef | null {
  const s = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
    .replace(/;+\s*$/, '');
  if (!/^select\b/i.test(s)) return null;
  if (/\b(join|union)\b/i.test(s)) return null;
  if (/\bgroup\s+by\b/i.test(s)) return null;

  const ident = '(?:\\[[^\\]]*\\]|`[^`]+`|"[^"]+"|[\\w$#]+)';
  const fromRe = new RegExp(`\\bfrom\\s+(${ident}(?:\\s*\\.\\s*${ident})*)`, 'i');
  const m = fromRe.exec(s);
  if (!m) return null;

  // SELECT 列表：去掉 top(n) 后不允许括号（子查询/函数列不可写回）
  const selectClause = s.slice(0, m.index).replace(/\btop\s*\(\s*\d+\s*\)/gi, '');
  if (selectClause.includes('(')) return null;

  const after = s.slice(m.index + m[0].length);
  if (/^\s*\(/.test(after) || /^\s*,/.test(after)) return null; // 子查询 / 多表

  // 去掉可选别名（不吞掉 WHERE/ORDER 等关键字）
  const rest = after
    .replace(
      /^\s+(?:as\s+)?(?!(?:where|order|limit|offset|fetch|option|for|having)\b)(?:\[[^\]]+\]|`[^`]+`|"[^"]+"|[\w$#]+)/i,
      ''
    )
    .trim();
  if (rest && !/^(where\b|order\s+by\b|limit\b|offset\b|fetch\b|option\b)/i.test(rest)) return null;

  const parts = m[1].split('.').map((p) => unquoteIdent(p.trim()));
  if (parts.length >= 3) return { database: parts[0], schema: parts[1], table: parts[2] };
  if (parts.length === 2) {
    // mysql：db.table；mssql/pg：schema.table（PG 不支持跨库）
    return dialect === 'mysql'
      ? { database: parts[0], table: parts[1] }
      : { schema: parts[0], table: parts[1] };
  }
  return { table: parts[0] };
}
