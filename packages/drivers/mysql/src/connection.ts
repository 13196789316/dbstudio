/**
 * MySQL / MariaDB Connection（mysql2 封装）
 *
 * 目标环境（spec §5）：MySQL 5.7 / MariaDB 10.3+
 *   bigNumberStrings + decimalNumbers:false → bigint/decimal 以字符串返回（不丢精度）
 *   流式：query().stream()；取消：KILL QUERY <threadId>
 */
import { createConnection, type Connection as MysqlPromiseConn } from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2';
import { explainRowsToTree, generateCreateTable } from '@dbstudio/sql-intel';
import type {
  Capabilities,
  Connection,
  DriverContext,
  QueryHandle,
  QueryStream,
  QueryStreamChunk,
} from '@dbstudio/driver-core';
import { notImplemented } from '@dbstudio/driver-core';
import type {
  AppError,
  CellValue,
  ColumnMeta,
  ConnConfigWithSecret,
  DatabaseInfo,
  DbObject,
  ExecResult,
  ForeignKeyInfo,
  IndexInfo,
  PlanNode,
  QueryRequest,
  ResultSetMeta,
  RowBatch,
  ServerInfo,
  TableDetail,
  ColumnInfo,
} from '@dbstudio/shared';
import { convertValue, normalizeError, toColumnMeta, unifyType, lowerRows, type MysqlField } from './dialect.ts';

type Rows = RowDataPacket[];

/** mysql2 流式查询对象（底层回调连接的 query 返回） */
interface StreamableQuery {
  on(ev: string, cb: (arg?: unknown) => void): void;
  stream(opts?: { highWaterMark?: number }): NodeJS.ReadableStream & { destroy(): void };
}

interface CallbackConnection {
  query(sql: string, params?: unknown[]): StreamableQuery;
}

const BATCH_ROWS = 1000;

type QueueItem =
  | { type: 'meta'; meta: ResultSetMeta; resultSetIndex: number }
  | { type: 'chunk'; batch: RowBatch; resultSetIndex: number };

class ItemQueue {
  private buffer: QueueItem[] = [];
  private ended = false;
  private failure: AppError | null = null;
  private waiters: (() => void)[] = [];

  push(item: QueueItem): void {
    this.buffer.push(item);
    this.wake();
  }
  fail(e: AppError): void {
    this.failure = e;
    this.ended = true;
    this.wake();
  }
  end(): void {
    this.ended = true;
    this.wake();
  }
  private wake(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }
  async *events(): AsyncIterable<QueueItem> {
    while (true) {
      while (this.buffer.length > 0) yield this.buffer.shift()!;
      if (this.failure) throw this.failure;
      if (this.ended) return;
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }
  async *chunks(): AsyncIterable<QueryStreamChunk> {
    for await (const item of this.events()) {
      if (item.type === 'chunk') yield { batch: item.batch };
    }
  }
}

class ColumnAccumulator {
  private names: string[] = [];
  private types: string[] = [];
  private cols: Record<string, CellValue[]> = {};
  private rowCount = 0;
  private offset = 0;
  meta: ColumnMeta[] = [];

  setColumns(fields: MysqlField[]): void {
    this.meta = fields.map((f) => toColumnMeta(f));
    this.names = this.meta.map((m) => m.name);
    this.types = fields.map((f) => unifyType(f.type, f.flags ?? 0, f.decimals ?? 0));
    for (const n of this.names) this.cols[n] = [];
    this.rowCount = 0;
    this.offset = 0;
  }

  get pending(): number {
    return this.rowCount;
  }

  addRow(row: Record<string, unknown>): void {
    for (let i = 0; i < this.names.length; i++) {
      this.cols[this.names[i]].push(convertValue(row[this.names[i]], this.types[i] as never));
    }
    this.rowCount++;
  }

  flush(): RowBatch | null {
    if (this.rowCount === 0) return null;
    const data = this.cols;
    const batch: RowBatch = {
      columns: [...this.names],
      data,
      offset: this.offset,
      rowCount: this.rowCount,
    };
    this.offset += this.rowCount;
    this.cols = {};
    for (const n of this.names) this.cols[n] = [];
    this.rowCount = 0;
    return batch;
  }
}

export class MysqlConnection implements Connection {
  readonly type = 'mysql' as const;
  readonly capabilities: Capabilities = {
    multipleStatements: true,
    schemas: false,
    streaming: true,
    serverSideCursor: false,
    transaction: true,
    explain: true,
    limitOffset: 'limit',
    identifiersQuote: ['`', '`'],
    caseSensitivity: 'mixed',
    ddlTransactional: false,
    cancelStyle: 'kill-query',
  };

  readonly id: string;
  serverInfo: ServerInfo;

  private conn: MysqlPromiseConn;
  private ctx: DriverContext;
  private closed = false;
  /** 当前会话库 */
  private currentDb: string | undefined;

  constructor(id: string, conn: MysqlPromiseConn, serverInfo: ServerInfo, ctx: DriverContext) {
    this.id = id;
    this.conn = conn;
    this.serverInfo = serverInfo;
    this.ctx = ctx;
  }

  private wrap<T>(p: Promise<T>): Promise<T> {
    return p.catch((e: unknown) => {
      throw normalizeError(e);
    });
  }

  /** 切换会话库（查询窗口顶部的库下拉） */
  private async ensureDatabase(db?: string): Promise<void> {
    if (!db || db === this.currentDb) return;
    await this.wrap(this.conn.changeUser({ database: db }));
    this.currentDb = db;
    this.ctx.log('debug', `switched database → ${db}`);
  }

  /* ---------------- 元数据 ---------------- */

  async listDatabases(): Promise<DatabaseInfo[]> {
    const [rowsRaw] = await this.wrap(
      this.conn.query<Rows>(
        `SELECT schema_name AS name
         FROM information_schema.schemata
         WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys')
         ORDER BY schema_name`
      )
    );
    const rows = lowerRows(rowsRaw as Record<string, unknown>[]);
    return rows.map((r) => ({ name: String(r['name']) }));
  }

  async listSchemas(): Promise<{ name: string }[]> {
    return (await this.listDatabases()).map((d) => ({ name: d.name }));
  }

  /** schema 参数 = 数据库名 */
  async listObjects(schema: string, filter?: { kind?: string }): Promise<DbObject[]> {
    const kind = filter?.kind;

    // 函数/存储过程在 information_schema.routines，不在 tables
    if (kind === 'function' || kind === 'procedure') {
      const [rowsRaw] = await this.wrap(
        this.conn.query<Rows>(
          `SELECT routine_schema, routine_name, routine_type, routine_comment
           FROM information_schema.routines
           WHERE routine_schema = ? AND routine_type = ?
           ORDER BY routine_name`,
          [schema, kind === 'function' ? 'FUNCTION' : 'PROCEDURE']
        )
      );
      const rows = lowerRows(rowsRaw as Record<string, unknown>[]);
      return rows.map((r) => ({
        name: String(r['routine_name']),
        schema: String(r['routine_schema']),
        kind: kind === 'function' ? ('function' as const) : ('procedure' as const),
        comment: r['routine_comment'] ? String(r['routine_comment']) : undefined,
      }));
    }

    const types = kind === 'table' ? `('BASE TABLE')` : kind === 'view' ? `('VIEW')` : `('BASE TABLE','VIEW')`;
    const [rowsRaw] = await this.wrap(
      this.conn.query<Rows>(
        `SELECT table_schema, table_name, table_type, table_comment
         FROM information_schema.tables
         WHERE table_schema = ? AND table_type IN ${types}
         ORDER BY table_name`,
        [schema]
      )
    );
    const rows = lowerRows(rowsRaw as Record<string, unknown>[]);
    return rows.map((r) => ({
      name: String(r['table_name']),
      schema: String(r['table_schema']),
      kind: String(r['table_type']) === 'VIEW' ? ('view' as const) : ('table' as const),
      comment: r['table_comment'] ? String(r['table_comment']) : undefined,
    }));
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const [colRowsRaw] = await this.wrap(
      this.conn.query<Rows>(
        `SELECT column_name, data_type, column_type, is_nullable, column_default,
                column_key, extra, column_comment, ordinal_position,
                numeric_precision, numeric_scale, character_maximum_length
         FROM information_schema.columns
         WHERE table_schema = ? AND table_name = ?
         ORDER BY ordinal_position`,
        [schema, table]
      )
    );
    const colRows = lowerRows(colRowsRaw as Record<string, unknown>[]);

    const columns: ColumnInfo[] = colRows.map((r) => ({
      name: String(r['column_name']),
      dataType: String(r['data_type']),
      rawType: String(r['column_type']),
      nullable: String(r['is_nullable']) === 'YES',
      defaultValue: r['column_default'] != null ? String(r['column_default']) : null,
      isPrimaryKey: String(r['column_key']) === 'PRI',
      isAutoIncrement: String(r['extra'] ?? '').includes('auto_increment'),
      precision: r['numeric_precision'] != null ? Number(r['numeric_precision']) : undefined,
      scale: r['numeric_scale'] != null ? Number(r['numeric_scale']) : undefined,
      comment: r['column_comment'] ? String(r['column_comment']) : undefined,
      position: Number(r['ordinal_position']),
    }));

    const [idxRowsRaw] = await this.wrap(
      this.conn.query<Rows>(
        `SELECT index_name, non_unique, seq_in_index, column_name
         FROM information_schema.statistics
         WHERE table_schema = ? AND table_name = ?
         ORDER BY index_name, seq_in_index`,
        [schema, table]
      )
    );
    const idxRows = lowerRows(idxRowsRaw as Record<string, unknown>[]);
    const indexMap = new Map<string, IndexInfo>();
    for (const r of idxRows) {
      const name = String(r['index_name']);
      let entry = indexMap.get(name);
      if (!entry) {
        entry = {
          name,
          columns: [],
          unique: Number(r['non_unique']) === 0,
          primary: name === 'PRIMARY',
        };
        indexMap.set(name, entry);
      }
      entry.columns.push(String(r['column_name']));
    }

    // 表/视图注释
    const [tRowsRaw] = await this.wrap(
      this.conn.query<Rows>(
        `SELECT table_comment FROM information_schema.tables
         WHERE table_schema = ? AND table_name = ?`,
        [schema, table]
      )
    );
    const tRows = lowerRows(tRowsRaw as Record<string, unknown>[]);
    const tableComment = tRows[0]?.['table_comment']
      ? String(tRows[0]['table_comment'])
      : undefined;

    return {
      schema,
      table,
      columns,
      indexes: [...indexMap.values()],
      comment: tableComment,
    };
  }

  async loadCompletionCatalog(): Promise<never> {
    throw notImplemented('loadCompletionCatalog');
  }

  /** 对象 DDL：SHOW CREATE TABLE/VIEW 原生返回；过程/函数走 SHOW CREATE PROCEDURE/FUNCTION */
  async getCreateSql(
    schema: string,
    table: string
  ): Promise<{ ddl: string; source: 'server' | 'generated' }> {
    const tname = table.includes('.') ? table.split('.').pop()! : table;
    const quoted = `\`${schema.replace(/`/g, '``')}\`.\`${tname.replace(/`/g, '``')}\``;

    // 表 / 视图（SHOW CREATE TABLE 对视图也返回 Create View 列）
    try {
      const [rowsRaw] = await this.wrap(this.conn.query<Rows>(`SHOW CREATE TABLE ${quoted}`));
      const rows = lowerRows(rowsRaw as Record<string, unknown>[]);
      const ddl = rows[0]?.['create table'] ?? rows[0]?.['create view'];
      if (ddl && String(ddl).trim()) {
        return { ddl: String(ddl).trim(), source: 'server' };
      }
    } catch {
      /* 不是表/视图 → 继续尝试过程/函数 */
    }

    // 存储过程
    try {
      const [rowsRaw] = await this.wrap(this.conn.query<Rows>(`SHOW CREATE PROCEDURE ${quoted}`));
      const rows = lowerRows(rowsRaw as Record<string, unknown>[]);
      const ddl = rows[0]?.['create procedure'];
      if (ddl && String(ddl).trim()) {
        return { ddl: String(ddl).trim(), source: 'server' };
      }
    } catch {
      /* 不是存储过程 → 继续 */
    }

    // 函数
    try {
      const [rowsRaw] = await this.wrap(this.conn.query<Rows>(`SHOW CREATE FUNCTION ${quoted}`));
      const rows = lowerRows(rowsRaw as Record<string, unknown>[]);
      const ddl = rows[0]?.['create function'];
      if (ddl && String(ddl).trim()) {
        return { ddl: String(ddl).trim(), source: 'server' };
      }
    } catch {
      /* 落到生成路径 */
    }

    const detail = await this.describeTable(schema, tname);
    const columns = detail.columns.map((c) => ({
      name: c.name,
      type: c.dataType,
      length:
        typeof c.rawType === 'string' && /\((\d+)\)/.test(c.rawType)
          ? Number(c.rawType.match(/\((\d+)\)/)![1])
          : undefined,
      precision: c.precision,
      scale: c.scale,
      nullable: c.nullable,
      isPrimaryKey: c.isPrimaryKey,
      isAutoIncrement: c.isAutoIncrement,
    }));
    // 非表对象（过程/函数等）拿不到列时，宁可报错也不生成空 CREATE TABLE
    if (columns.length === 0) {
      throw new Error(`无法获取对象定义：${schema}.${tname}（可能无权限或对象类型不支持）`);
    }
    const stmts = generateCreateTable(
      {
        columns,
        primaryKey: detail.columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
        comment: detail.comment,
      },
      'mysql',
      { database: schema, table: tname }
    );
    return { ddl: stmts.map((s) => s.sql).join('\n'), source: 'generated' };
  }

  /** ER 图用：库内全部外键 */
  async listForeignKeys(database: string): Promise<ForeignKeyInfo[]> {
    const [rowsRaw] = await this.wrap(
      this.conn.query<Rows>(
        `SELECT constraint_name, table_schema, table_name, column_name,
                referenced_table_name, referenced_column_name
         FROM information_schema.key_column_usage
         WHERE table_schema = ? AND referenced_table_name IS NOT NULL
         ORDER BY constraint_name, ordinal_position`,
        [database]
      )
    );
    const rows = lowerRows(rowsRaw as Record<string, unknown>[]);
    const map = new Map<string, ForeignKeyInfo>();
    for (const r of rows) {
      const name = String(r['constraint_name']);
      let e = map.get(name);
      if (!e) {
        e = {
          name,
          fromSchema: String(r['table_schema']),
          fromTable: String(r['table_name']),
          fromColumns: [],
          toSchema: database,
          toTable: String(r['referenced_table_name']),
          toColumns: [],
        };
        map.set(name, e);
      }
      e.fromColumns.push(String(r['column_name']));
      e.toColumns.push(String(r['referenced_column_name']));
    }
    return [...map.values()];
  }

  /** ER 图用：批量取多表的列 */
  async listColumns(
    database: string,
    tables: string[]
  ): Promise<{ schema: string; table: string; columns: ColumnInfo[] }[]> {
    if (tables.length === 0) return [];
    const inList = tables.map(() => '?').join(',');
    const [rowsRaw] = await this.wrap(
      this.conn.query<Rows>(
        `SELECT table_schema, table_name, column_name, column_type, data_type,
                is_nullable, column_key, extra, ordinal_position
         FROM information_schema.columns
         WHERE table_schema = ? AND table_name IN (${inList})
         ORDER BY table_name, ordinal_position`,
        [database, ...tables]
      )
    );
    const rows = lowerRows(rowsRaw as Record<string, unknown>[]);
    const byTable = new Map<string, { schema: string; table: string; columns: ColumnInfo[] }>();
    for (const r of rows) {
      const table = String(r['table_name']);
      let e = byTable.get(table);
      if (!e) {
        e = { schema: String(r['table_schema']), table, columns: [] };
        byTable.set(table, e);
      }
      e.columns.push({
        name: String(r['column_name']),
        dataType: String(r['data_type']),
        rawType: String(r['column_type']),
        nullable: String(r['is_nullable']) === 'YES',
        isPrimaryKey: String(r['column_key']) === 'PRI',
        isAutoIncrement: String(r['extra'] ?? '').includes('auto_increment'),
        position: Number(r['ordinal_position']),
      });
    }
    return [...byTable.values()];
  }

  /* ---------------- 查询 ---------------- */

  /** 底层回调连接：流式查询要用它 */
  private raw(): CallbackConnection {
    return (this.conn as unknown as { connection: CallbackConnection }).connection;
  }

  async query(req: QueryRequest, signal: AbortSignal): Promise<QueryStream> {
    await this.ensureDatabase(req.database);
    const queue = new ItemQueue();
    const acc = new ColumnAccumulator();
    let meta: ResultSetMeta | null = null;

    let failErr: ReturnType<typeof normalizeError> | null = null;
    const q = this.raw().query(req.sql, req.params ?? []);
    let resultSetIndex = -1;
    let seenMeta = false;
    q.on('fields', (fields?: unknown) => {
      // 多结果集：新的 fields = 上一个结果集结束
      if (seenMeta) {
        const prev = acc.flush();
        if (prev) queue.push({ type: 'chunk', batch: prev, resultSetIndex });
      }
      seenMeta = true;
      resultSetIndex++;
      acc.setColumns((fields ?? []) as MysqlField[]);
      const m: ResultSetMeta = { columns: acc.meta, pagingStrategy: 'limit-offset' };
      meta = m;
      queue.push({ type: 'meta', meta: m, resultSetIndex });
    });

    const stream = q.stream({ highWaterMark: 500 });
    const onAbort = () => {
      stream.destroy();
      void this.cancelActive();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    stream.on('data', (row?: unknown) => {
      acc.addRow((row ?? {}) as Record<string, unknown>);
      if (acc.pending >= BATCH_ROWS) {
        const b = acc.flush();
        if (b) queue.push({ type: 'chunk', batch: b, resultSetIndex });
      }
    });
    stream.on('error', (e: unknown) => {
      signal.removeEventListener('abort', onAbort);
      failErr = normalizeError(e);
      queue.fail(failErr);
    });
    stream.on('end', () => {
      signal.removeEventListener('abort', onAbort);
      const tail = acc.flush();
      if (tail) queue.push({ type: 'chunk', batch: tail, resultSetIndex });
      queue.end();
    });

    // 等字段元数据就绪；报错时随失败退出，避免 query() 挂死
    while (!meta && !failErr) {
      await new Promise((r) => setTimeout(r, 5));
      if (signal.aborted) break;
    }
    if (failErr) throw failErr;

    return {
      meta: meta ?? { columns: [] },
      events: () => queue.events(),
      chunks: () => queue.chunks(),
      cancel: async () => {
        signal.removeEventListener('abort', onAbort);
        stream.destroy();
        await this.cancelActive();
      },
    };
  }

  /** KILL QUERY 不断开连接 */
  private async cancelActive(): Promise<void> {
    try {
      const threadId = (this.conn as unknown as { threadId?: number }).threadId;
      if (threadId) {
        await this.conn.query(`KILL QUERY ${Number(threadId)}`);
      }
    } catch (e) {
      this.ctx.log('warn', 'KILL QUERY failed', e);
    }
  }

  async execute(req: { sql: string; params?: unknown[]; database?: string }): Promise<ExecResult> {
    await this.ensureDatabase(req.database);
    const t0 = Date.now();
    const [rowsOrResult, fields] = await this.wrap(
      this.conn.query(req.sql, req.params ?? [])
    );

    // SELECT 返回行数组；DML 返回 ResultSetHeader
    if (Array.isArray(rowsOrResult)) {
      const rows = rowsOrResult as Rows;
      const acc = new ColumnAccumulator();
      const hasFields = fields && fields.length > 0;
      if (hasFields) {
        acc.setColumns(fields as unknown as MysqlField[]);
        for (const r of rows) acc.addRow(r as Record<string, unknown>);
      }
      return {
        affectedRows: rows.length,
        durationMs: Date.now() - t0,
        meta: hasFields ? { columns: acc.meta } : undefined,
        rows: hasFields ? [acc.flush()!].filter(Boolean) : undefined,
      };
    }

    const header = rowsOrResult as unknown as { affectedRows?: number };
    return {
      affectedRows: header.affectedRows ?? 0,
      durationMs: Date.now() - t0,
    };
  }

  async cancel(_handle: QueryHandle): Promise<void> {
    await this.cancelActive();
  }

  /**
   * 事务执行：逐条执行并收集影响行数，任一失败整体 ROLLBACK。
   */
  async executeTransaction(statements: string[]): Promise<number[]> {
    if (statements.length === 0) return [];
    await this.wrap(this.conn.beginTransaction());
    const counts: number[] = [];
    try {
      for (const sql of statements) {
        const [res] = await this.wrap(this.conn.query(sql));
        const header = res as unknown as { affectedRows?: number };
        counts.push(
          Array.isArray(res) ? (res as unknown[]).length : (header.affectedRows ?? 0)
        );
      }
      await this.wrap(this.conn.commit());
      return counts;
    } catch (e) {
      await this.conn.rollback().catch(() => undefined);
      throw e;
    }
  }

  async ping(): Promise<number> {
    const t0 = Date.now();
    await this.wrap(this.conn.query('SELECT 1'));
    return Date.now() - t0;
  }

  /** 预估执行计划：EXPLAIN（不执行查询） */
  async explain(sql: string, opts?: { database?: string }): Promise<PlanNode[]> {
    await this.ensureDatabase(opts?.database);
    const [rows] = await this.wrap(this.conn.query(`EXPLAIN ${sql}`));
    return explainRowsToTree(rows as unknown as Record<string, unknown>[]);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.wrap(this.conn.end()).catch(() => this.conn.destroy());
  }
}

export async function connectMysql(
  id: string,
  config: ConnConfigWithSecret,
  ctx: DriverContext
): Promise<MysqlConnection> {
  const conn = await createConnection({
      host: config.host ?? 'localhost',
      port: config.port ?? 3306,
      user: config.user,
      password: config.password ?? '',
      database: config.database || undefined,
      // 关键：bigNumberStrings + decimalNumbers:false 保证数值不丢精度
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      charset: config.options?.charset ?? 'utf8mb4',
      // 时间列以字符串原样返回，避免 Date 构造/时区转换造成串值
      dateStrings: true,
      multipleStatements: true,
      connectTimeout: 10_000,
      // MySQL 8 默认 caching_sha2_password：非 TLS 下需允许取服务端公钥
      // （与本工具「老环境默认可用」策略一致，等价于 Navicat 的默认行为）
      allowPublicKeyRetrieval: true,
      ssl:
        config.ssl && config.ssl.mode !== 'disable' ? { rejectUnauthorized: false } : undefined,
    })
    .catch((e: unknown) => {
      throw normalizeError(e);
    });

  // 版本探测
  let serverInfo: ServerInfo = { version: 'unknown', latencyMs: 0 };
  try {
    const t0 = Date.now();
    const [rows] = await conn.query<Rows>('SELECT VERSION() AS v');
    serverInfo = {
      version: String(rows[0]['v']),
      productVersion: String(rows[0]['v']),
      databaseName: config.database,
      latencyMs: Date.now() - t0,
    };
    ctx.onServerInfo?.(serverInfo);
    ctx.log('info', `connected: MySQL ${serverInfo.version}`);
  } catch (e) {
    ctx.log('warn', 'version probe failed', e);
  }

  return new MysqlConnection(id, conn, serverInfo, ctx);
}
