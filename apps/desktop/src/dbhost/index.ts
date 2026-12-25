/**
 * DbHost 入口 —— 运行在独立 utilityProcess 中
 * 承载真实驱动：conn.test / meta.* / db.query（流式）/ db.execute / db.cancel
 */
import {
  appError,
  toAppError,
  type DbHostInbound,
  type DbHostOutbound,
  type QueryRequest,
  type ResultSetMeta,
  type StreamEvent,
  DEFAULT_QUERY_TIMEOUT_MS,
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
import type { ConnConfigWithSecret } from '@dbstudio/shared';
import { scanSql } from '@dbstudio/sql-intel';

/* ------------------------------------------------------------------ */
/* 数据安全闸门（spec §15 / 评审 H1、M4）                               */
/* ------------------------------------------------------------------ */

/** 顶层写语句关键字（去注释/字符串后匹配） */
const WRITE_RE =
  /\b(UPDATE|DELETE|INSERT|REPLACE|MERGE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|EXEC(?:UTE)?)\b/i;

function stripSqlNoise(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

/**
 * 只读连接拦截写操作（H1）。
 * - 无 sql 参数：整类操作（表编辑/DDL/传输）直接拦
 * - 有 sql 参数：仅当语句含写关键字时拦（SELECT 放行）
 */
function assertWritable(cfg: ConnConfigWithSecret | undefined, sql?: string): void {
  if (!cfg?.readOnly) return;
  if (sql && !WRITE_RE.test(stripSqlNoise(sql))) return;
  throw appError('ERR_READ_ONLY', '该连接为只读，禁止执行写操作', {
    hint: '如需修改数据，请编辑连接并取消「只读连接」',
    retriable: false,
  });
}

/** 表数据筛选框拒绝语句分隔符（M4）：`;` 会触发多语句执行 */
function assertSafeFilter(filter: string): void {
  const idx = scanSql(filter);
  if (idx.topLevelSemis.length > 0 || idx.topLevelKeywords.some((k) => k.keyword === 'UNION')) {
    throw appError('ERR_INVALID_PARAMS', '筛选条件不能包含语句分号或多语句关键字', {
      hint: '筛选框只接受 WHERE 片段，复杂查询请用查询窗口',
    });
  }
}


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
  // 通用超时兜底：防止元数据/连接类请求被锁等待挂死（默认 3 分钟）
  const timeoutMs = method === 'conn.test' ? 60_000 : DEFAULT_QUERY_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;

  const work = dispatch(id, method, params, conn);
  // race 的败者若稍后 reject，挂上兜底避免 unhandled rejection
  work.catch(() => undefined);

  try {
    const result = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              appError('ERR_TIMEOUT', `调用 ${method} 超过 ${Math.round(timeoutMs / 1000)} 秒已中断`, {
                retriable: true,
                hint: '服务器可能正被锁等待阻塞，稍后重试',
              })
            ),
          timeoutMs
        );
      }),
    ]);
    // 有返回值的方法回传结果；void 方法（如 db.cancel）也要回执，
    // 否则调用方的 invoke 永远不 resolve
    send({ kind: 'rpc', id, ok: true, result: result ?? null });
  } catch (e) {
    send({ kind: 'rpc', id, ok: false, error: toAppError(e) });
  } finally {
    if (timer) clearTimeout(timer);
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

    case 'conn.close': {
      await sessions.close(String(p['id'] ?? p['connId'] ?? ''));
      return undefined;
    }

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

    case 'meta.tableColumns': {
      const c = await requireSession(connConfig);
      const rows = await c.listColumns(
        String(p['database']),
        p['tables'] as string[]
      );
      return rows.map((r) => ({
        table: r.table,
        columns: r.columns.map((col) => ({
          name: col.name,
          type: col.rawType ?? col.dataType,
        })),
      }));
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
      // H1：只读连接拦截写语句
      assertWritable(connConfig, String(p['sql']));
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
      const dialect = c.type === 'mssql' ? 'mssql' : c.type === 'pg' ? 'pg' : 'mysql';

      // 表结构（拿列类型做精度规避 + PK）
      const detail = await c.describeTable(ref.database, ref.schema ? `${ref.schema}.${ref.table}` : ref.table);
      const filter = p['filter'] ? String(p['filter']) : undefined;
      if (filter) assertSafeFilter(filter); // M4：拒绝语句分隔符
      // 排序：方向已由 Zod 枚举约束；字段必须是真实列名（白名单）+ 引号转义
      const colSet = new Set(detail.columns.map((c) => c.name));
      const sorts = ((p['sorts'] ?? []) as { field: string; dir: 'asc' | 'desc' }[])
        .filter((s) => colSet.has(s.field))
        .slice(0, 16);
      const select = buildTableSelect(
        dialect,
        ref,
        detail.columns,
        sorts,
        filter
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
        tableComment: detail.comment || undefined,
        sql: plan.sql,
      };
    }

    case 'table.applyChanges': {
      const c = await requireSession(connConfig);
      assertWritable(connConfig); // H1：写操作整类拦截
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const dialect = c.type === 'mssql' ? 'mssql' : c.type === 'pg' ? 'pg' : 'mysql';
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
        comment: detail.comment,
        indexes: detail.indexes,
      };
      return { def: def as unknown as Record<string, unknown>, dialect: c.type === 'mssql' ? 'mssql' : c.type === 'pg' ? 'pg' : 'mysql' };
    }

    case 'table.applyDdl': {
      const c = await requireSession(connConfig);
      assertWritable(connConfig); // H1
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const dialect = c.type === 'mssql' ? 'mssql' : c.type === 'pg' ? 'pg' : 'mysql';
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
      assertWritable(connConfig); // H1
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const dialect = c.type === 'mssql' ? 'mssql' : c.type === 'pg' ? 'pg' : 'mysql';
      const def = p['def'] as unknown as TableDef;
      const stmts = generateCreateTable(def, dialect, ref);
      // 新表带的普通索引 → CREATE INDEX 语句
      const idxOps = diffTable({ columns: [], primaryKey: [] }, def).filter(
        (o) => o.kind === 'addIndex'
      );
      stmts.push(...generateDdl(idxOps, dialect, ref));

      if (p['dryRun']) return { statements: stmts, ok: true };
      if (stmts.some((s) => s.danger)) return { statements: stmts, ok: false };
      await c.executeTransaction(stmts.map((s) => s.sql));
      return { statements: stmts, ok: true };
    }

    case 'table.getDdl': {
      const c = await requireSession(connConfig);
      const ref = p['table'] as { database: string; schema?: string; table: string };
      const tableArg = ref.schema ? `${ref.schema}.${ref.table}` : ref.table;
      return await c.getCreateSql(ref.database, tableArg);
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

  // 默认 3 分钟超时：慢查询到点自动取消，防止一直卡着
  const req = p['req'] as QueryRequest;
  const timeoutMs =
    req.timeoutMs && req.timeoutMs >= 0 ? req.timeoutMs : DEFAULT_QUERY_TIMEOUT_MS;
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          ctrl.abort();
        }, timeoutMs)
      : undefined;

  // 流式任务自管连接：流结束才归还，避免长查询阻塞其他 Tab 时被提前释放
  const borrowed = cfg ? await sessions.acquire(cfg) : null;
  try {
    if (!borrowed) throw appError('ERR_INVALID_PARAMS', '缺少连接配置');
    const c = borrowed;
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

    let loaded = 0;
    let firstMeta = true;
    for await (const item of stream.events()) {
      if (ctrl.signal.aborted) break;
      if (item.type === 'meta') {
        // 多结果集：每个 meta 带 resultSetIndex，渲染层分组显示
        emit({
          streamId,
          type: 'meta',
          meta: firstMeta ? { ...item.meta, ...planMeta } : item.meta,
          resultSetIndex: item.resultSetIndex,
        });
        firstMeta = false;
      } else {
        loaded += item.batch.rowCount;
        emit({
          streamId,
          type: 'chunk',
          rows: item.batch,
          resultSetIndex: item.resultSetIndex,
        });
        emit({ streamId, type: 'progress', loaded });
      }
    }

    if (ctrl.signal.aborted) {
      // 用户主动取消（非超时）：必须回执，否则 UI 永远停在「执行中」
      if (!timedOut) {
        emit({
          streamId,
          type: 'error',
          error: appError('ERR_CANCELED', '查询已取消', { retriable: true }),
        });
      }
    } else {
      emit({
        streamId,
        type: 'end',
        summary: { rowCount: loaded, durationMs: Date.now() - t0 },
      });
    }
  } catch (e) {
    if (timedOut) {
      // 超时自动取消：给用户明确提示，而不是笼统的 Canceled
      emit({
        streamId,
        type: 'error',
        error: appError(
          'ERR_TIMEOUT',
          `查询超过 ${Math.round(timeoutMs / 1000)} 秒，已自动取消`,
          {
            retriable: true,
            hint: '可拆分查询、加索引缩小范围，或在连接配置中调整查询超时',
          }
        ),
      });
    } else if (ctrl.signal.aborted) {
      // 用户主动取消：chunks() 抛出的 Canceled 错误也统一回执
      emit({
        streamId,
        type: 'error',
        error: appError('ERR_CANCELED', '查询已取消', { retriable: true }),
      });
    } else {
      emit({ streamId, type: 'error', error: toAppError(e) });
    }
  } finally {
    if (timer) clearTimeout(timer);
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

  // 导出同样受默认 3 分钟超时保护（超大表导出可后续单独放宽）
  const timer = setTimeout(() => ctrl.abort(), DEFAULT_QUERY_TIMEOUT_MS);

  const borrowed = cfg ? await sessions.acquire(cfg) : null;
  try {
    if (!borrowed) throw appError('ERR_INVALID_PARAMS', '缺少连接配置');
    await runExport(borrowed, p as never, ctrl.signal, emit, streamId);
  } catch (e) {
    if (!ctrl.signal.aborted) emit({ streamId, type: 'error', error: toAppError(e) });
    else
      emit({
        streamId,
        type: 'error',
        error: appError('ERR_TIMEOUT', `导出超过 ${Math.round(DEFAULT_QUERY_TIMEOUT_MS / 1000)} 秒，已自动取消`, {
          retriable: true,
        }),
      });
  } finally {
    clearTimeout(timer);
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
  // H1：目标端只读则拒绝（源端只读是正常的——只读源是常见用法）
  try {
    assertWritable(targetCfg);
  } catch (e) {
    emit({ streamId, type: 'error', error: toAppError(e) });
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
