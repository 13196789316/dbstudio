/**
 * 导出任务（spec §12.4）：在 DbHost 内流式写文件，不经过渲染进程。
 * 支持 CSV / JSON / SQL INSERT，进度走 StreamEvent，可取消。
 */
import { createWriteStream, type WriteStream } from 'fs';
import type {
  AppError,
  CellValue,
  ColumnMeta,
  QueryRequest,
  StreamEvent,
} from '@dbstudio/shared';
import { toAppError } from '@dbstudio/shared';
import type { Connection } from '@dbstudio/driver-core';

export interface ExportOptions {
  delimiter?: string;
  includeHeader?: boolean;
  includeCreateTable?: boolean;
}

export interface ExportParams {
  connId: string;
  sql: string;
  format: 'csv' | 'json' | 'sql';
  path: string;
  options?: ExportOptions;
}

function csvEscape(v: CellValue, delimiter: string): string {
  if (v === null || v === undefined) return '';
  const s =
    typeof v === 'object' && '$ref' in v
      ? `⟨blob:${v.size}⟩`
      : String(v);
  if (s.includes(delimiter) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function sqlLiteral(v: CellValue): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'object' && '$ref' in v) return 'NULL';
  return `N'${String(v).replace(/'/g, "''")}'`;
}

function mysqlLiteral(v: CellValue): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'object' && '$ref' in v) return 'NULL';
  return `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/**
 * 执行 SQL 并把结果流式写入文件。
 * 每 2000 行 flush 一次进度。
 */
export async function runExport(
  conn: Connection,
  params: ExportParams,
  signal: AbortSignal,
  emit: (e: StreamEvent) => void,
  streamId: string
): Promise<void> {
  const t0 = Date.now();
  const { format, path } = params;
  const opts = params.options ?? {};
  const delimiter = opts.delimiter ?? ',';
  const includeHeader = opts.includeHeader !== false;

  let file: WriteStream | null = null;
  let rows = 0;
  let bytes = 0;

  const write = (s: string) => {
    if (!file) return;
    const buf = Buffer.from(s, 'utf8');
    bytes += buf.length;
    file.write(buf);
  };

  try {
    file = createWriteStream(path, { encoding: 'utf8' });

    // JSON 数组需先写 '['，收尾写 ']'
    if (format === 'json') write('[\n');

    const req: QueryRequest = { sql: params.sql };
    const stream = await conn.query(req, signal);
    const cols: ColumnMeta[] = stream.meta.columns;
    const names = cols.map((c) => c.name);
    const isMssql = conn.type === 'mssql';
    let firstJsonRow = true;

    // SQL 格式：可选建表
    if (format === 'sql' && opts.includeCreateTable) {
      const defs = cols
        .map((c) => {
          const t = c.rawType ?? 'nvarchar(max)';
          return `  [${c.name}] ${t}`;
        })
        .join(',\n');
      write(`CREATE TABLE [exported] (\n${defs}\n);\nGO\n\n`);
    }

    for await (const chunk of stream.chunks()) {
      if (signal.aborted) break;
      const b = chunk.batch;
      for (let i = 0; i < b.rowCount; i++) {
        const vals = names.map((n) => b.data[n]?.[i] ?? null);
        if (format === 'csv') {
          if (rows === 0 && includeHeader) {
            write(names.join(delimiter) + '\n');
          }
          write(vals.map((v) => csvEscape(v, delimiter)).join(delimiter) + '\n');
        } else if (format === 'json') {
          const obj: Record<string, CellValue> = {};
          names.forEach((n, k) => {
            const v = vals[k];
            obj[n] = v && typeof v === 'object' && '$ref' in v ? `⟨blob:${v.size}⟩` : v;
          });
          write((firstJsonRow ? '' : ',\n') + JSON.stringify(obj));
          firstJsonRow = false;
        } else {
          // sql
          const literal = isMssql ? sqlLiteral : mysqlLiteral;
          const colList = names.map((n) => `[${n}]`).join(', ');
          const valList = vals.map((v) => literal(v)).join(', ');
          write(`INSERT INTO [exported] (${colList}) VALUES (${valList});\n`);
        }
        rows++;
      }
      emit({ streamId, type: 'progress', loaded: rows, done: undefined });
    }

    if (format === 'json') write('\n]\n');
    if (file) file.end();

    emit({
      streamId,
      type: 'end',
      summary: {
        rowCount: rows,
        durationMs: Date.now() - t0,
        message: `已导出 ${rows} 行到 ${path}（${(bytes / 1024).toFixed(1)} KB）`,
      },
    });
  } catch (e) {
    file?.destroy();
    if (!signal.aborted) {
      emit({ streamId, type: 'error', error: toAppError(e) as AppError });
    }
  }
}
