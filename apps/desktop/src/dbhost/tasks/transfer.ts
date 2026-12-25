/**
 * 数据传输任务（P2）：源端流式读 → 目标端批量写
 *
 * - 跨方言类型映射（MSSQL ↔ MySQL）
 * - 模式：结构+数据 / 仅结构 / 仅数据
 * - 目标表已存在：跳过 / 覆盖(删表重建) / 追加
 * - MSSQL 目标带 identity 列时开 IDENTITY_INSERT 保留自增值
 * - 逐表进度与结果（tableDone 事件），可取消
 */
import type {
  CellValue,
  StreamEvent,
} from '@dbstudio/shared';
import type { Connection } from '@dbstudio/driver-core';
import {
  buildBatchInsertSql,
  buildCreateTableSql,
  buildIdentityInsertSql,
  buildTableSelect,
  type TransferColumn,
  type TableTarget,
} from '@dbstudio/sql-intel';

export interface TransferOptions {
  source: Connection;
  target: Connection;
  sourceDb: string;
  targetDb: string;
  tables: string[];
  mode: 'structure+data' | 'structure' | 'data';
  ifExists: 'skip' | 'replace' | 'append';
  batchSize: number;
  signal: AbortSignal;
  emit: (e: StreamEvent) => void;
  streamId: string;
}

export interface TransferReport {
  table: string;
  rows: number;
  status: 'ok' | 'skipped' | 'failed' | 'structure-only';
  detail?: string;
}

export async function runTransfer(o: TransferOptions): Promise<TransferReport[]> {
  const { source, target, sourceDb, targetDb, emit, streamId, signal } = o;
  const reports: TransferReport[] = [];
  let totalRows = 0;
  const tDialect: 'mssql' | 'mysql' | 'pg' = target.type === 'mssql' ? 'mssql' : target.type === 'pg' ? 'pg' : 'mysql';
  const sDialect: 'mssql' | 'mysql' | 'pg' = source.type === 'mssql' ? 'mssql' : source.type === 'pg' ? 'pg' : 'mysql';

  // 目标端已有表（一次查询）
  const targetObjects = await target.listObjects(targetDb, { kind: 'table' });
  const targetTables = new Set(targetObjects.map((t) => t.name.toLowerCase()));

  for (const tableName of o.tables) {
    if (signal.aborted) break;

    const done = (
      rows: number,
      status: TransferReport['status'],
      detail?: string
    ) => {
      reports.push({ table: tableName, rows, status, detail });
      emit({ streamId, type: 'tableDone', table: tableName, rows, status, detail });
    };

    let tableRows = 0; // 供 catch 报告已写入行数（M1）
    try {
      const exists = targetTables.has(tableName.toLowerCase());

      if (exists && o.ifExists === 'skip' && o.mode !== 'data') {
        done(0, 'skipped', '目标表已存在');
        continue;
      }

      // 源端列结构（一次查询一表，避免与后续流式查询并发）
      const [srcCols] = await source.listColumns(sourceDb, [tableName]);
      if (!srcCols) {
        done(0, 'failed', '源表不存在或无列信息');
        continue;
      }
      const columns: TransferColumn[] = srcCols.columns.map((c) => ({
        name: c.name,
        rawType: c.rawType ?? c.dataType,
        dataType: c.dataType,
        nullable: c.nullable,
        isPrimaryKey: c.isPrimaryKey,
        isAutoIncrement: c.isAutoIncrement,
        precision: c.precision,
        scale: c.scale,
      }));

      // 目标表引用（MSSQL 统一落到 dbo）
      const targetRef: TableTarget = {
        database: targetDb,
        schema: target.type === 'mssql' ? 'dbo' : undefined,
        table: tableName,
      };
      const sourceRef: TableTarget = {
        database: sourceDb,
        schema: srcCols.schema,
        table: tableName,
      };

      // 结构
      if (o.mode === 'structure+data' || o.mode === 'structure') {
        if (exists && o.ifExists === 'replace') {
          await target.executeTransaction([
            target.type === 'mssql'
              ? `DROP TABLE ${qualifyRef(tDialect, targetRef)};`
              : `DROP TABLE ${qualifyRef(tDialect, targetRef)};`,
          ]);
        }
        if (!exists || o.ifExists === 'replace') {
          const ddl = buildCreateTableSql(columns, tDialect, targetRef);
          await target.executeTransaction([ddl]);
          targetTables.add(tableName.toLowerCase());
        }
        if (o.mode === 'structure') {
          done(0, 'structure-only', '仅结构，未传数据');
          continue;
        }
      } else if (!exists) {
        done(0, 'failed', '目标表不存在（仅数据模式）');
        continue;
      }

      // 数据：源端流式读
      // 用 buildTableSelect（而非 SELECT *）：高精度 decimal 列会被转成字符串，
      // 避免 MSSQL 侧 tedious 按 double 解析丢精度（spec §4.3）
      const hasIdentity = columns.some((c) => c.isAutoIncrement);
      const needsIdentityInsert = target.type === 'mssql' && hasIdentity;

      const readSql = buildTableSelect(sDialect, sourceRef, srcCols.columns);
      const stream = await source.query({ sql: readSql }, signal);

      const colNames = stream.meta.columns.map((c) => c.name);
      let pending: CellValue[][] = [];

      const flush = async () => {
        if (pending.length === 0) return;
        const sql = buildBatchInsertSql(colNames, pending, tDialect, targetRef);
        await target.executeTransaction([sql]);
        tableRows += pending.length;
        totalRows += pending.length;
        pending = [];
        emit({ streamId, type: 'progress', loaded: totalRows });
      };

      if (needsIdentityInsert) {
        // 目标表可能没有 identity 列（如已存在且结构不同）→ 容错，
        // 失败时按普通插入继续（显式值仍可写入非自增列）
        await target
          .executeTransaction([buildIdentityInsertSql(targetRef, true)])
          .catch(() => undefined);
      }

      try {
        for await (const chunk of stream.chunks()) {
          if (signal.aborted) break;
          const b = chunk.batch;
          for (let i = 0; i < b.rowCount; i++) {
            pending.push(colNames.map((c) => b.data[c]?.[i] ?? null));
          }
          while (pending.length >= o.batchSize) {
            const batch = pending.splice(0, o.batchSize);
            const sql = buildBatchInsertSql(colNames, batch, tDialect, targetRef);
            await target.executeTransaction([sql]);
            tableRows += batch.length;
            totalRows += batch.length;
            emit({ streamId, type: 'progress', loaded: totalRows });
          }
        }
        await flush();
      } finally {
        if (needsIdentityInsert) {
          await target
            .executeTransaction([buildIdentityInsertSql(targetRef, false)])
            .catch(() => undefined);
        }
      }

      done(tableRows, 'ok');
    } catch (e) {
      const msg =
        e instanceof Error
          ? e.message
          : String((e as { message?: string })?.message ?? e);
      // M1：报告已写入行数，便于断点续传
      const written = tableRows ?? 0;
      done(
        written,
        'failed',
        written > 0 ? `${msg}（已写入 ${written} 行）` : msg
      );
    }
  }

  return reports;
}

function qualifyRef(type: "mssql" | "mysql" | "pg", t: TableTarget): string {
  if (type === 'mssql') {
    const esc = (n: string) => `[${n.replace(/]/g, ']]')}]`;
    return `${esc(t.database)}.${esc(t.schema ?? 'dbo')}.${esc(t.table)}`;
  }
  if (type === 'pg') {
    const esc = (n: string) => `"${n.replace(/"/g, '""')}"`;
    return `${esc(t.schema ?? 'public')}.${esc(t.table)}`;
  }
  const esc = (n: string) => `\`${n.replace(/`/g, '``')}\``;
  return `${esc(t.database)}.${esc(t.table)}`;
}
