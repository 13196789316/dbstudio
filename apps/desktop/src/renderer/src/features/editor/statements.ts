/** 定位光标所在语句（供「执行当前语句」用） */
import { splitStatements } from '@dbstudio/sql-intel';

export interface StatementRange {
  text: string;
  from: number;
  to: number;
}

/**
 * 返回包含 pos 的语句范围；pos 落在语句外时返回 null。
 * 语句按顶层分号拆分，保留原文偏移。
 */
export function statementAtCursor(sql: string, pos: number): StatementRange | null {
  // 手动扫描顶层分号（splitStatements 不带偏移，这里重算）
  const parts = splitStatements(sql);
  if (parts.length === 0) return null;

  let idx = 0;
  for (const part of parts) {
    const from = sql.indexOf(part, idx);
    if (from === -1) continue;
    const to = from + part.length;
    if (pos >= from && pos <= to) {
      return { text: part, from, to };
    }
    idx = to;
  }
  // 光标在末尾空白：取最后一条
  const last = parts[parts.length - 1];
  const from = sql.lastIndexOf(last);
  return from >= 0 ? { text: last, from, to: from + last.length } : null;
}

/** 选中区域非空 → 执行选中；否则执行光标所在语句 */
export function resolveExecutable(sql: string, selFrom: number, selTo: number): {
  text: string;
  kind: 'selection' | 'statement' | 'all';
} {
  if (selTo > selFrom) {
    return { text: sql.slice(selFrom, selTo), kind: 'selection' };
  }
  const st = statementAtCursor(sql, selFrom);
  if (st) return { text: st.text, kind: 'statement' };
  return { text: sql, kind: 'all' };
}
