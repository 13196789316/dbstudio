/**
 * DbHost 入口 —— 运行在独立 utilityProcess 中
 * 承载真实驱动：conn.test / meta.* / db.query（流式）/ db.execute / db.cancel
 */
import {
  appError,
  toAppError,
  type AppError,
  type DbHostInbound,
  type DbHostOutbound,
  type QueryRequest,
  type ResultSetMeta,
  type StreamEvent,
} from '@dbstudio/shared';
import {
  planMssqlPaging,
  planMysqlPaging,
  buildTableSelect,
  buildChangeSql,
  diffTable,
  generateDdl,
  generateCreateTable,
  type RowChange,
  type TableDef,
} from '@dbstudio/sql-intel';
import { sessions, testConnection } from './sessions.ts';
import { runExport } from './tasks/export.ts';
import { runTransfer } from './tasks/transfer.ts';
import type { Connection } from '@dbstudio/driver-core';

interface ParentPort {
  postMessage(msg: unknown): void;
  on(event: 'message', cb: (ev: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;

const send = (msg: DbHostOutbound): void => {
  parentPort?.postMessage(msg);
};

/** 活跃流的 AbortController（key = streamId） */
const streams = new Map<string, AbortController>();

/**
 * 当前请求借出的连接：dispatch 结束后统一归还（非流式方法用）。
 * 流式方法用 sessions.acquire 自管生命周期，不走这里。
 */
let activeHeld: Connection[] | null = null;

async function handleRpc(
  id: string,
  method: string,
  params: Record<string, unknown>,
  conn?: DbHostInbound extends { conn?: infer C } ? C : never
): Promise<void> {
  const held: Connection[] = [];
  activeHeld = held;
  try {
    const result = await dispatch(id, method, params, conn);
    if (result !== undefined) send({ kind: 'rpc', id, ok: true, result });
  } catch (e) {
    send({ kind: 'rpc', id, ok: false, error: toAppError(e) });
  } finally {
    activeHeld = null;
    for (const c of held) sessions.release(c.id, c);
  }
}

async function dispatch(
  id: string,
  method: string,
  p: Record<string, unknown>,
  connCfg?: never
): Promise<unknown> {
  const connConfig = (connCfg ?? p['_conn']) as
    | import('@dbstudio/shared').ConnConfigWithSecret
    | undefined;

  switch (method) {
    case 'sys.echo':
      return {
        text: String((p as { text?: string }).text ?? ''),
        pid: process.pid,
        at: Date.now(),
        from: 'dbhost',
      };

    case 'conn.test': {
      // conn.test 的参数本身就是连接配置
      const cfg = (p as unknown as import('@dbstudio/shared').ConnConfigWithSecret) ?? connConfig;
      return await testConnection(cfg!);
    }

    case 'meta.databases': {
      const c = await requireSession(connConfig);
      return await c.listDatabases();
    }

    case 'meta.objects': {
      const c = await requireSession(connConfig);
      return await c.listObjects(String(p['schema']), {
        kind: p['kind'] ? String(p['kind']) : undefined,
      });
    }

    case 'meta.tableDetail': {
      const c = await requireSession(connConfig);
      return await c.describeTable(String(p['schema']), String(p['table']));
    }

    case 'meta.erGraph': {
      const c = await requireSession(connConfig);
      const database = String(p['database']);
      const limit = Number(p['limit'] ?? 40);
      const explicit = p['tables'] as string[] | undefined;

      // 注意：同一连接上必须串行发请求（tedious/mysql2 单连接同时只允许一个请求）
      const objects = await c.listObjects(database, { kind: 'table' });
      const relations = await c.listForeignKeys(database);
      const allTables = objects.map((o) => o.name);

      // 表集合：显式指定（扩一跳关联）> 外键相关的优先 > 其余按字母序补齐
      let selected: string[];
      if (explicit && explicit.length > 0) {
        const seed = new Set(explicit.filter((t) => allTables.includes(t)));
        // 扩一跳：把关联表也带上，孤零零一个表的 ER 图没有意义
        for (const r of relations) {
          if (seed.has(r.fromTable)) seed.add(r.toTable);
          if (seed.has(r.toTable)) seed.add(r.fromTable);
        }
        selected = allTables.filter((t) => seed.has(t)).slice(0, limit);
      } else {
        const related = new Set<string>();
        for (const r of relations) {
          related.add(r.fromTable);
          related.add(r.toTable);
        }
        const relatedList = allTables.filter((t) => related.has(t));
        const rest = allTables.filter((t) => !related.has(t));
        selected = [...relatedList, ...rest].slice(0, limit);
      }
      const selectedSet = new Set(selected);

      const cols = await c.listColumns(database, selected);
      const tables = cols.map((t) => ({
        name: t.table,
        schema: t.schema,
        columns: t.columns.map((col) => ({
          name: col.name,
          type: col.rawType ?? col.dataType,
          pk: col.isPrimaryKey,
        })),
      }));

      return {
        database,
        tables,
        relations: relations.filter(
          (r) => selectedSet.has(r.fromTable) && selectedSet.has(r.toTable)
        ),
        omitted: Math.max(0, allTables.length - selected.length),
      };
    }

    case 'db.execute': {
      const c = await requireSession(connConfig);
      return await c.execute(
        { sql: String(p['sql']), params: p['params'] as unknown[] | undefined },
        new AbortController().signal
      );
    }

    case 'db.explain': {
      const c = await requireSession(connConfig);
      const t0 = Date.now();
      const nodes = await c.explain(String(p['sql']), {
        database: p['database'] ? String(p['database']) : undefined,
      });
      return {
        nodes,
        dialect: c.type === 'mssql' ? ('mssql' as const) : ('mysql' as const),
        durationMs: Date.now() - t0,
      };
    }

    case 'db.query': {
      void runQueryStream(id, p, connConfig);
      return undefined; // 结果走 stream 事件
    }

    case 'export.start': {
      void runExportStream(id, p, connConfig);
      return undefined;
    }

    case 'transfer.start': {
      void runTransferStream(id, p);
      return undefined;
    }

    case 'db.cancel':
    case 'export.cancel':
    case 'transfer.cancel': {
      const streamId = String(p['streamId']);
      const ctrl = streams.get(streamId);
      ctrl?.abort();
      streams.delete(streamId);
      return undefined;
    }

    case 'table.fetchRows': {
      const c = await requireSession(connConfig);
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const page = Number(p['page']);
      const pageSize = Number(p['pageSize']);
      const dialect = c.type === 'mssql' ? 'mssql' : 'mysql';

      // 表结构（拿列类型做精度规避 + PK）
      const detail = await c.describeTable(ref.database, ref.schema ? `${ref.schema}.${ref.table}` : ref.table);
      const select = buildTableSelect(
        dialect,
        ref,
        detail.columns,
        undefined,
        p['filter'] ? String(p['filter']) : undefined
      );

      const plan =
        dialect === 'mssql'
          ? planMssqlPaging(select, c.serverInfo.compatibilityLevel ?? 100, {
              limit: pageSize,
              offset: (page - 1) * pageSize,
            })
          : planMysqlPaging(select, { limit: pageSize, offset: (page - 1) * pageSize });

      const stream = await c.query({ sql: plan.sql, params: plan.params }, new AbortController().signal);
      const batches = [];
      for await (const chunk of stream.chunks()) batches.push(chunk.batch);

      // 合并成单批（pageSize 有上限，内存可控）
      const merged = mergeBatches(stream.meta.columns.map((m) => m.name), batches);
      return {
        meta: {
          ...stream.meta,
          pagingStrategy: plan.strategy,
          unstableOrder: plan.unstableOrder,
        },
        batch: merged,
        columns: detail.columns,
        sql: plan.sql,
      };
    }

    case 'table.applyChanges': {
      const c = await requireSession(connConfig);
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const dialect = c.type === 'mssql' ? 'mssql' : 'mysql';
      const changes = (p['changes'] ?? []) as RowChange[];
      const stmts = buildChangeSql(dialect, ref, changes);

      if (p['dryRun']) {
        return { statements: stmts, counts: null };
      }
      if (stmts.length === 0) {
        return { statements: [], counts: [] };
      }
      // 事务执行：任一失败整体回滚；counts[i] = 0 表示乐观锁冲突
      const counts = await c.executeTransaction(stmts.map((s) => s.sql));
      return { statements: stmts, counts };
    }

    case 'table.getDef': {
      const c = await requireSession(connConfig);
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const detail = await c.describeTable(
        ref.database,
        ref.schema ? `${ref.schema}.${ref.table}` : ref.table
      );
      const def: TableDef = {
        columns: detail.columns.map((col) => ({
          name: col.name,
          type: col.dataType,
          length: typeof col.rawType === 'string' && /\((\d+)\)/.test(col.rawType)
            ? Number(col.rawType.match(/\((\d+)\)/)![1])
            : col.precision ?? undefined,
          precision: col.precision,
          scale: col.scale,
          nullable: col.nullable,
          defaultValue: col.defaultValue,
          autoIncrement: col.isAutoIncrement,
          comment: col.comment,
        })),
        primaryKey: detail.columns.filter((col) => col.isPrimaryKey).map((col) => col.name),
      };
      return { def: def as unknown as Record<string, unknown>, dialect: c.type === 'mssql' ? 'mssql' : 'mysql' };
    }

    case 'table.applyDdl': {
      const c = await requireSession(connConfig);
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const dialect = c.type === 'mssql' ? 'mssql' : 'mysql';
      const before = p['before'] as unknown as TableDef;
      const after = p['after'] as unknown as TableDef;
      const ops = diffTable(before, after);
      const stmts = generateDdl(ops, dialect, ref);

      if (p['dryRun']) return { statements: stmts, ok: true };
      if (stmts.length === 0) return { statements: [], ok: true };

      // MSSQL 支持事务 DDL；MySQL 会隐式提交，语句按序执行，失败即停
      await c.executeTransaction(stmts.map((s) => s.sql));
      return { statements: stmts, ok: true };
    }

    case 'table.create': {
      const c = await requireSession(connConfig);
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const dialect = c.type === 'mssql' ? 'mssql' : 'mysql';
      const def = p['def'] as unknown as TableDef;
      const stmt = generateCreateTable(def, dialect, ref);

      if (p['dryRun']) return { statements: [stmt], ok: true };
      if (stmt.danger) return { statements: [stmt], ok: false };
      await c.executeTransaction([stmt.sql]);
      return { statements: [stmt], ok: true };
    }

    default:
      throw appError('ERR_UNKNOWN_METHOD', `DbHost 未知方法: ${method}`);
  }
}

/**
 * 借出连接（非流式方法用）：dispatch 结束时由 handleRpc 统一归还。
 * 连接层错误时丢弃连接，避免坏连接回池。
 */
async function requireSession(
  cfg?: import('@dbstudio/shared').ConnConfigWithSecret
): Promise<Connection> {
  if (!cfg) throw appError('ERR_INVALID_PARAMS', '缺少连接配置');
  const conn = await sessions.acquire(cfg);
  if (activeHeld) activeHeld.push(conn);
  return conn;
}

/** 把多个 RowBatch 合并成单批（表数据分页用） */
function mergeBatches(
  columns: string[],
  batches: import('@dbstudio/shared').RowBatch[]
): import('@dbstudio/shared').RowBatch {
  const data: Record<string, unknown[]> = {};
  for (const c of columns) data[c] = [];
  let rows = 0;
  for (const b of batches) {
    for (const name of b.columns) {
      if (!data[name]) data[name] = [];
      (data[name] as unknown[]).push(...(b.data[name] ?? []));
    }
    rows += b.rowCount;
  }
  return { columns, data: data as never, offset: 0, rowCount: rows };
}

/** 流式查询：meta → chunk* → end | error */
async function runQueryStream(
  rpcId: string,
  p: Record<string, unknown>,
  cfg?: import('@dbstudio/shared').ConnConfigWithSecret
): Promise<void> {
  const streamId = String(p['__streamId'] ?? rpcId);
  const ctrl = new AbortController();
  streams.set(streamId, ctrl);

  const emit = (evt: StreamEvent) => send({ kind: 'stream', event: evt });

  // 流式任务自管连接：流结束才归还，避免长查询阻塞其他 Tab 时被提前释放
  const borrowed = cfg ? await sessions.acquire(cfg) : null;
  try {
    if (!borrowed) throw appError('ERR_INVALID_PARAMS', '缺少连接配置');
    const c = borrowed;
    const req = p['req'] as QueryRequest;
    const t0 = Date.now();

    // 分页改写：按连接的兼容级别选分支（spec §4.2）
    let sql = req.sql;
    let params = req.params;
    let planMeta: Partial<ResultSetMeta> = {};
    if (req.paging) {
      const plan =
        c.type === 'mssql'
          ? planMssqlPaging(req.sql, c.serverInfo.compatibilityLevel ?? 100, req.paging)
          : planMysqlPaging(req.sql, req.paging);
      sql = plan.sql;
      params = plan.params;
      planMeta = {
        pagingStrategy: plan.strategy as ResultSetMeta['pagingStrategy'],
        unstableOrder: plan.unstableOrder,
      };
    }

    const stream = await c.query({ ...req, sql, params }, ctrl.signal);

    emit({
      streamId,
      type: 'meta',
      meta: { ...stream.meta, ...planMeta },
    });

    let loaded = 0;
    for await (const chunk of stream.chunks()) {
      if (ctrl.signal.aborted) break;
      loaded += chunk.batch.rowCount;
      emit({ streamId, type: 'chunk', rows: chunk.batch });
      emit({ streamId, type: 'progress', loaded });
    }

    if (!ctrl.signal.aborted) {
      emit({
        streamId,
        type: 'end',
        summary: { rowCount: loaded, durationMs: Date.now() - t0 },
      });
    }
  } catch (e) {
    const err: AppError = toAppError(e);
    if (!ctrl.signal.aborted) emit({ streamId, type: 'error', error: err });
  } finally {
    streams.delete(streamId);
    if (borrowed) sessions.release(borrowed.id, borrowed);
  }
}

/** 导出任务：meta → progress* → end | error */
async function runExportStream(
  rpcId: string,
  p: Record<string, unknown>,
  cfg?: import('@dbstudio/shared').ConnConfigWithSecret
): Promise<void> {
  const streamId = String(p['__streamId'] ?? rpcId);
  const ctrl = new AbortController();
  streams.set(streamId, ctrl);
  const emit = (evt: StreamEvent) => send({ kind: 'stream', event: evt });

  const borrowed = cfg ? await sessions.acquire(cfg) : null;
  try {
    if (!borrowed) throw appError('ERR_INVALID_PARAMS', '缺少连接配置');
    await runExport(borrowed, p as never, ctrl.signal, emit, streamId);
  } catch (e) {
    if (!ctrl.signal.aborted) emit({ streamId, type: 'error', error: toAppError(e) });
  } finally {
    streams.delete(streamId);
    if (borrowed) sessions.release(borrowed.id, borrowed);
  }
}

/** 数据传输：tableDone* → progress* → end | error */
async function runTransferStream(rpcId: string, p: Record<string, unknown>): Promise<void> {
  const streamId = String(p['__streamId'] ?? rpcId);
  const ctrl = new AbortController();
  streams.set(streamId, ctrl);
  const emit = (evt: StreamEvent) => send({ kind: 'stream', event: evt });

  // 源/目标连接由主进程注入（凭据只在主进程内存中解密）
  const sourceCfg = p['_source'] as import('@dbstudio/shared').ConnConfigWithSecret | undefined;
  const targetCfg = p['_target'] as import('@dbstudio/shared').ConnConfigWithSecret | undefined;
  if (!sourceCfg || !targetCfg) {
    emit({
      streamId,
      type: 'error',
      error: appError('ERR_INVALID_PARAMS', '缺少源/目标连接配置'),
    });
    streams.delete(streamId);
    return;
  }

  const src = await sessions.acquire(sourceCfg);
  const tgt = sourceCfg.id === targetCfg.id ? src : await sessions.acquire(targetCfg);
  try {
    const reports = await runTransfer({
      source: src,
      target: tgt,
      sourceDb: String(p['sourceDatabase']),
      targetDb: String(p['targetDatabase']),
      tables: (p['tables'] ?? []) as string[],
      mode: p['mode'] as never,
      ifExists: p['ifExists'] as never,
      batchSize: Number(p['batchSize'] ?? 200),
      signal: ctrl.signal,
      emit,
      streamId,
    });
    const okCount = reports.filter((r) => r.status === 'ok').length;
    const rows = reports.reduce((s, r) => s + r.rows, 0);
    emit({
      streamId,
      type: 'end',
      summary: {
        rowCount: rows,
        durationMs: 0,
        message: `完成：${okCount}/${reports.length} 表，共 ${rows} 行`,
        batches: reports.map((r) => ({
          durationMs: 0,
          affectedRows: r.rows,
          message: `${r.table}: ${r.status}${r.detail ? ` (${r.detail})` : ''}`,
        })),
      },
    });
  } catch (e) {
    if (!ctrl.signal.aborted) emit({ streamId, type: 'error', error: toAppError(e) });
  } finally {
    streams.delete(streamId);
    sessions.release(src.id, src);
    if (tgt !== src) sessions.release(tgt.id, tgt);
  }
}

parentPort?.on('message', (event) => {
  const msg = event.data as DbHostInbound;
  if (!msg || typeof msg !== 'object') return;
  switch (msg.kind) {
    case 'rpc':
      void handleRpc(
        msg.id,
        msg.method,
        (msg.params ?? {}) as Record<string, unknown>,
        msg.conn as never
      );
      return;
    case 'cancel': {
      const ctrl = streams.get(msg.streamId);
      ctrl?.abort();
      streams.delete(msg.streamId);
      return;
    }
    case 'shutdown':
      void sessions.closeAll().finally(() => process.exit(0));
  }
});

send({ kind: 'ready', pid: process.pid });
console.log(`[dbhost] started, pid=${process.pid}, drivers=mssql,mysql`);
