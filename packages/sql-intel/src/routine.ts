/**
 * 存储过程 / 函数：定义 ⇄ 可视化参数模型（设计器数据层）
 * 解析容错：前导注释、限定名、无参（MSSQL PROC 无括号）均可识别；
 * 解析失败返回 null，上层回退纯 SQL 编辑。
 */
import type { Dialect } from './changes.ts';
import { qMssqlName, qMysqlName, qPgName } from './quote.ts';

export type ParamMode = 'IN' | 'OUT' | 'INOUT';

export interface TypeSpec {
  type: string;
  length?: number | 'max';
  precision?: number;
  scale?: number;
}

export interface RoutineParam extends TypeSpec {
  name: string;
  mode: ParamMode;
  /** 参数默认值（MSSQL 支持；原样文本） */
  defaultValue?: string | null;
}

export interface RoutineSignature {
  name: string;
  kind: 'function' | 'procedure';
  params: RoutineParam[];
  /** 函数返回类型（简单标量） */
  returnType?: TypeSpec | null;
  /** 复杂返回子句原文（表值函数 `RETURNS @t TABLE (...)` 等），优先于 returnType */
  returnRaw?: string | null;
  /** 主体（MSSQL：AS 之后；MySQL：参数/RETURNS 之后，含 BEGIN...END） */
  body: string;
}

const IDENT = '(?:\\[[^\\]]*\\]|`[^`]*`|[\\w$#]+)';
const QUAL_NAME = new RegExp(`^\\s*(${IDENT}(?:\\s*\\.\\s*${IDENT})*)`);

function unquoteIdent(s: string): string {
  return s.replace(/^[\[`]|[\]`]$/g, '');
}

function parseSpec(spec: string | undefined): TypeSpec {
  const out: TypeSpec = { type: '' };
  if (!spec) return out;
  const t = spec.trim().replace(/^\(|\)$/g, '');
  if (!t || /^max$/i.test(t)) {
    out.length = 'max';
    return out;
  }
  const parts = t.split(',').map((x) => x.trim());
  if (parts.length === 2) {
    out.precision = Number(parts[0]) || undefined;
    out.scale = Number(parts[1]) || undefined;
  } else {
    out.length = Number(parts[0]) || undefined;
  }
  return out;
}

/** `type(10,2)` 拆成 type + spec */
function splitType(raw: string): TypeSpec {
  const m = /^\s*(?<type>\w+)\s*(?:\((?<spec>[^)]*)\))?/.exec(raw);
  if (!m) return { type: raw.trim() };
  const spec = parseSpec(m.groups?.spec);
  return { type: (m.groups?.type ?? '').toLowerCase(), length: spec.length, precision: spec.precision, scale: spec.scale };
}

function specText(t: TypeSpec): string {
  if (t.length === 'max') return `${t.type}(max)`;
  if (t.precision != null) return `${t.type}(${t.precision},${t.scale ?? 0})`;
  if (t.length != null) return `${t.type}(${t.length})`;
  return t.type;
}

/** 按顶层逗号拆参数列表（类型 (10,2) 与字符串里的逗号不拆） */
function splitParams(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inStr = false;
  let cur = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" ) {
      // '' 转义
      if (inStr && raw[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      inStr = !inStr;
    }
    if (!inStr) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** 找到参数段之后的 AS 关键字（跳过字符串字面量） */
function findAsKeyword(s: string): number {
  let inStr = false;
  for (let i = 0; i < s.length - 1; i++) {
    const ch = s[i];
    if (ch === "'") {
      if (inStr && s[i + 1] === "'") {
        i++;
        continue;
      }
      inStr = !inStr;
      continue;
    }
    if (!inStr && /^as$/i.test(s.slice(i, i + 2)) && /\W/.test(s[i - 1] ?? ' ') && /\W/.test(s[i + 2] ?? ' ')) {
      return i;
    }
  }
  return -1;
}

/** 剥参数块首尾的注释（`-- xxx` / `/* xxx *\/`），避免混入名称/默认值 */
function stripParamComments(p: string): string {
  let s = p.replace(/^(?:\s|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))*/, '');
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'") {
      if (inStr && s[i + 1] === "'") {
        i++;
        continue;
      }
      inStr = !inStr;
      continue;
    }
    if (!inStr && ((ch === '-' && s[i + 1] === '-') || (ch === '/' && s[i + 1] === '*'))) {
      s = s.slice(0, i);
      break;
    }
  }
  return s.trim();
}

function parseOneParam(p: string, d: Dialect): RoutineParam | null {
  const chunk = stripParamComments(p);
  if (!chunk) return null;
  if (d === 'mssql') {
    const pm = /^@(?<name>[\w$#]+|\[[^\]]*\])\s+(?<rest>[\s\S]*?)$/.exec(chunk);
    if (!pm) return null;
    let tail = pm.groups!.rest;
    let defaultValue: string | null = null;
    const outM = /\s+(OUTPUT|VARYING)\s*$/i.exec(tail);
    const isOut = !!outM;
    if (outM) tail = tail.slice(0, outM.index);
    const defM = /\s*=\s*([\s\S]+)$/.exec(tail);
    if (defM) {
      defaultValue = defM[1].trim();
      tail = tail.slice(0, defM.index);
    }
    return {
      name: unquoteIdent(pm.groups!.name),
      mode: isOut ? 'OUT' : 'IN',
      defaultValue,
      ...splitType(tail),
    };
  }
  const pm = /^(?<mode>INOUT|IN|OUT)?\s*(?<name>[\w$#]+|\`[^\`]*\`|\[[^\]]*\])\s+(?<rest>[\s\S]+)$/i.exec(chunk);
  if (!pm) return null;
  const mode = (pm.groups!.mode?.toUpperCase() as ParamMode) ?? 'IN';
  return {
    name: unquoteIdent(pm.groups!.name),
    mode: mode === 'IN' || mode === 'OUT' ? mode : 'INOUT',
    ...splitType(pm.groups!.rest),
  };
}

export function parseRoutine(sql: string, d: Dialect): RoutineSignature | null {
  const s = sql.trim();
  const cm = /\bCREATE\s+(?:OR\s+(?:ALTER|REPLACE)\s+)?(PROC|PROCEDURE|FUNCTION)\b/i.exec(s);
  if (!cm) return null;
  const kind: RoutineSignature['kind'] = /^fun/i.test(cm[1]) ? 'function' : 'procedure';
  let pos = cm.index + cm[0].length;

  const nm = QUAL_NAME.exec(s.slice(pos));
  if (!nm) return null;
  const name = unquoteIdent(nm[1].split('.').pop()!.trim());
  pos += nm[0].length;

  // 参数：MSSQL PROC 为无括号参数表（以 AS 定界）；FUNCTION / MySQL 用括号
  const params: RoutineParam[] = [];
  let rest = s.slice(pos);
  const paren = /^\s*\(/.exec(rest);
  if (paren) {
    // 平衡扫描取参数段
    let depth = 0;
    let end = -1;
    for (let i = paren[0].length - 1; i < rest.length; i++) {
      if (rest[i] === '(') depth++;
      else if (rest[i] === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) return null;
    for (const p of splitParams(rest.slice(paren[0].length, end))) {
      const one = parseOneParam(p, d);
      if (!one) return null;
      params.push(one);
    }
    pos += end + 1;
    rest = s.slice(pos);
  } else if (d === 'mssql' && kind === 'procedure') {
    // T-SQL 过程参数表无括号：@id int, @name nvarchar(50) = N'x' OUTPUT AS ...
    const asIdx = findAsKeyword(rest);
    if (asIdx < 0) return null;
    const headerSeg = rest.slice(0, asIdx);
    if (headerSeg.trim()) {
      for (const p of splitParams(headerSeg)) {
        const one = parseOneParam(p, d);
        if (!one) return null;
        params.push(one);
      }
    }
    rest = rest.slice(asIdx); // 保留 AS 供后续统一去掉
  } else {
    return null;
  }

  // 函数返回类型：简单标量可建模；表值函数等复杂返回子句原文保留
  let returnType: TypeSpec | null = null;
  let returnRaw: string | null = null;
  if (kind === 'function') {
    const simple = /^\s*RETURNS\s+(?<t>\w+)\s*(?:\((?<spec>[^)]*)\))?(?![\w@])/i.exec(rest);
    if (simple) {
      const spec = parseSpec(simple.groups?.spec);
      returnType = {
        type: simple.groups!.t.toLowerCase(),
        length: spec.length,
        precision: spec.precision,
        scale: spec.scale,
      };
      rest = rest.slice(simple[0].length);
    } else {
      // 例：RETURNS @Result TABLE (id int, ...) —— 到 AS 为止整段保留
      const asIdx = findAsKeyword(rest);
      if (asIdx < 0 || !/^\s*RETURNS\b/i.test(rest)) return null;
      returnRaw = rest.slice(0, asIdx).trim();
      rest = rest.slice(asIdx);
    }
  }

  // 主体：MSSQL 去掉一个 AS 引导；MySQL 直接保留（特征子句/ BEGIN...END 原样）
  let body = rest;
  if (d === 'mssql') {
    body = body.replace(/^\s*AS\b\s*/i, '');
  }
  body = body.replace(/\s+$/, '');
  if (!body.trim()) return null;

  return { name, kind, params, returnType, returnRaw, body };
}

export function buildRoutine(
  def: RoutineSignature,
  d: Dialect,
  ref: { database: string; schema?: string }
): string {
  const q = d === 'mssql' ? qMssqlName : d === 'pg' ? qPgName : qMysqlName;
  const target =
    d === 'mssql'
      ? `${q(ref.schema ?? 'dbo')}.${q(def.name)}`
      : d === 'pg'
        ? `${q(ref.schema ?? 'public')}.${q(def.name)}` // PG 连接绑定单库，两段名
        : `${q(ref.database)}.${q(def.name)}`;

  const paramTexts = def.params
    .filter((p) => p.name.trim() && p.type.trim())
    .map((p) => {
      const spec = specText(p);
      if (d === 'mssql') {
        const defVal =
          p.defaultValue != null && p.defaultValue !== '' ? ` = ${p.defaultValue}` : '';
        // SQL Server 函数参数只能 IN；过程用 OUTPUT 表达 OUT/INOUT
        const out = def.kind === 'function' || p.mode === 'IN' ? '' : ' OUTPUT';
        return `@${p.name} ${spec}${defVal}${out}`;
      }
      const mode = def.kind === 'function' ? '' : `${p.mode} `;
      return `${mode}${p.name} ${spec}`;
    });

  const paramBlock =
    paramTexts.length > 0 ? `(\n  ${paramTexts.join(',\n  ')}\n)` : def.kind === 'function' || d === 'mysql' ? '()' : '';

  const returnLine =
    def.kind === 'function'
      ? def.returnRaw
        ? `\n${def.returnRaw}`
        : def.returnType
          ? `\nRETURNS ${specText(def.returnType)}`
          : ''
      : '';

  if (def.kind === 'procedure') {
    return d === 'mssql'
      ? `CREATE PROC ${target}${paramBlock ? ' ' + paramBlock : ''}\nAS\n${def.body}`
      : `CREATE PROCEDURE ${target} ${paramBlock}\n${def.body}`;
  }
  return d === 'mssql'
    ? `CREATE FUNCTION ${target} ${paramBlock}${returnLine}\nAS\n${def.body}`
    : `CREATE FUNCTION ${target} ${paramBlock}${returnLine}\n${def.body}`;
}
