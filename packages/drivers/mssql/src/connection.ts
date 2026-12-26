/**
 * SQL Server Connection（tedious 封装）
 *
 * 目标环境（spec §4）：
 *   引擎下限 2008 R2（10.50），方言基线 compat 90
 *   默认 encrypt:false + tdsVersion:'7_3'（兼容 2008 R2；2012 可配 '7_4'）
 *   取消：request.cancel()
 */
import tedious from 'tedious';
import { toAtParams, parseShowplanXml, generateCreateTable } from '@dbstudio/sql-intel';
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
  PlanNode,
  QueryRequest,
  RowBatch,
  ResultSetMeta,
  ServerInfo,
  TableDetail,
  ColumnInfo,
  IndexInfo,
} from '@dbstudio/shared';
import { appError } from '@dbstudio/shared';
import {
  convertValue,
  normalizeError,
  toColumnMeta,
  unifyType,
  type TediousColumn,
} from './dialect.ts';

const BATCH_ROWS = 1000;

/* ------------------------------------------------------------------ */
/* 简易异步队列：tedious row 事件 → AsyncIterable<RowBatch>              */
/* ------------------------------------------------------------------ */

/** 流式事件队列：多结果集时 meta 与 chunk 交替产出 */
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

  /** 仅 chunk（导出/传输用，向后兼容） */
  async *chunks(): AsyncIterable<QueryStreamChunk> {
    for await (const item of this.events()) {
      if (item.type === 'chunk') yield { batch: item.batch };
    }
  }
}

/* ------------------------------------------------------------------ */
/* 异步行收集器：把 row 事件汇成列式 RowBatch                            */
/* ------------------------------------------------------------------ */

class ColumnAccumulator {
  private names: string[] = [];
  private types: string[] = []; // unified type
  private cols: Record<string, CellValue[]> = {};
  private rowCount = 0;
  private offset = 0;
  meta: ColumnMeta[] = [];

  setColumns(cols: TediousColumn[]): void {
    this.meta = cols.map((c) => toColumnMeta(c));
    this.names = this.meta.map((m) => m.name);
    this.types = cols.map((c) => unifyType(c.type.name, c.dataLength));
    for (const n of this.names) this.cols[n] = [];
    this.rowCount = 0;
    this.offset = 0;
  }

  get pending(): number {
    return this.rowCount;
  }

  addRow(row: { value: unknown }[]): void {
    for (let i = 0; i < this.names.length; i++) {
      this.cols[this.names[i]].push(convertValue(row[i]?.value, this.types[i] as never));
    }
    this.rowCount++;
  }

  flush(): RowBatch | null {
    if (this.rowCount === 0) return null;
    // 必须把 data 整个交出去后再重建，否则批次持有的引用会被清空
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

/* ------------------------------------------------------------------ */
/* MssqlConnection                                                     */
/* ------------------------------------------------------------------ */

export class MssqlConnection implements Connection {
  readonly type = 'mssql' as const;
  readonly capabilities: Capabilities = {
    multipleStatements: false,
    schemas: true,
    streaming: true,
    serverSideCursor: true,
    transaction: true,
    explain: true,
    limitOffset: 'row-number',
    identifiersQuote: ['[', ']'],
    caseSensitivity: 'mixed',
    ddlTransactional: true,
    cancelStyle: 'request-cancel',
  };

  readonly id: string;
  serverInfo: ServerInfo;

  private conn: tedious.Connection;
  private ctx: DriverContext;
  private activeRequests = new Set<tedious.Request>();
  private closed = false;
  /** 当前会话库（查询窗口顶部的库下拉） */
  private currentDb: string | undefined;

  constructor(id: string, conn: tedious.Connection, serverInfo: ServerInfo, ctx: DriverContext) {
    this.id = id;
    this.conn = conn;
    this.serverInfo = serverInfo;
    this.ctx = ctx;
    this.conn.on('error', (err) => {
      this.ctx.log('error', 'connection error', normalizeError(err));
    });
  }

  /* ---------------- 基础执行 ---------------- */

  /**
   * 切换会话库：SQL 文本里不需要 USE 语句（查询窗口顶部的库下拉控制）。
   * tedious 请求按连接串行，切换后再执行不会有竞态。
   */
  private async ensureDatabase(db?: string): Promise<void> {
    if (!db || db === this.currentDb) return;
    const safe = db.replace(/]/g, ']]');
    await this.runSql(`USE [${safe}]`);
    this.currentDb = db;
    this.ctx.log('debug', `switched database → ${db}`);
  }

  private runSql(
    sql: string,
    params?: unknown[]
  ): Promise<{ columns: TediousColumn[]; rows: unknown[][]; rowCount: number; durationMs: number }> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      let columns: TediousColumn[] = [];
      const rows: unknown[][] = [];

      // tedious 只认命名参数，把 ? 改写成 @pN
      const { sql: rewritten } = toAtParams(sql);
      const request = new tedious.Request(rewritten, (err, rowCount) => {
        this.activeRequests.delete(request);
        if (err) return reject(normalizeError(err));
        resolve({
          columns,
          rows,
          rowCount: rowCount ?? rows.length,
          durationMs: Date.now() - t0,
        });
      });

      this.bindParams(request, params);
      const ev = request as unknown as { on(ev: string, cb: (arg: unknown) => void): void };
      ev.on('columnMetadata', (cols: unknown) => {
        columns = cols as TediousColumn[];
      });
      ev.on('row', (row: unknown) => {
        rows.push((row as { value: unknown }[]).map((c) => c.value));
      });

      this.activeRequests.add(request);
      // 注意：execSql 走 sp_executesql，会让 #临时表 的作用域被吞掉
      // （tedious 源码明确建议 scoping issue 用 execSqlBatch）。
      // 无参数语句一律走 execSqlBatch；带参数的才用 execSql。
      if (params && params.length > 0) {
        this.conn.execSql(request);
      } else {
        this.conn.execSqlBatch(request);
      }
    });
  }

  /** 绑定参数（SQL 中的 `?` 已改写为 `@pN`） */
  private bindParams(request: tedious.Request, params?: unknown[]): void {
    if (!params || params.length === 0) return;
    params.forEach((v, i) => {
      const name = `p${i + 1}`;
      if (v === null || v === undefined) {
        // tedious 无 TYPES.Null，用 NVarChar 承载 NULL 值
        request.addParameter(name, tedious.TYPES.NVarChar, null);
      } else if (typeof v === 'number') {
        request.addParameter(
          name,
          Number.isInteger(v) ? tedious.TYPES.Int : tedious.TYPES.Float,
          v
        );
      } else if (typeof v === 'boolean') {
        request.addParameter(name, tedious.TYPES.Bit, v);
      } else if (typeof v === 'string') {
        request.addParameter(name, tedious.TYPES.NVarChar, v);
      } else {
        request.addParameter(name, tedious.TYPES.NVarChar, String(v));
      }
    });
  }

  /* ---------------- 元数据 ---------------- */

  async listDatabases(): Promise<DatabaseInfo[]> {
    const { rows, columns } = await this.runSql(
      `SELECT name, compatibility_level
       FROM sys.databases
       WHERE state = 0
       ORDER BY name`
    );
    const idx = Object.fromEntries(columns.map((c, i) => [c.colName, i]));
    return rows.map((r) => ({
      name: String(r[idx['name']]),
      compatibilityLevel: r[idx['compatibility_level']] as number,
    }));
  }

  async listSchemas(db?: string): Promise<{ name: string; comment?: string }[]> {
    const where = db ? `AND s.name NOT IN ('sys','INFORMATION_SCHEMA','guest')` : '';
    const { rows, columns } = await this.runSql(
      `SELECT s.name AS name
       FROM sys.schemas s
       WHERE s.schema_id < 16384 ${where}
       ORDER BY s.name`
    );
    const idx = columns.findIndex((c) => c.colName === 'name');
    return rows.map((r) => ({ name: String(r[idx]) }));
  }

  /**
   * schema 参数 = 数据库名（spec：MSSQL 内部展开 schema）。
   * 返回的 DbObject.schema 携带真实 T-SQL schema（如 dbo）。
   *
   * 注意：必须查 sys.objects（含表/视图/存储过程/函数），
   * sys.tables 只有表 —— 之前查它导致视图/函数恒为空。
   */
  async listObjects(schema: string, filter?: { kind?: string }): Promise<DbObject[]> {
    const kind = filter?.kind;
    let kindFilter = '';
    if (kind === 'table') kindFilter = "AND o.type = 'U'";
    else if (kind === 'view') kindFilter = "AND o.type = 'V'";
    else if (kind === 'function') kindFilter = "AND o.type IN ('FN','IF','TF')";
    else if (kind === 'procedure') kindFilter = "AND o.type = 'P'";
    else kindFilter = "AND o.type IN ('U','V','P','FN','IF','TF')";

    // 三部分名，避免 USE 切换破坏同连接上的其他请求
    const sql = `
      SELECT
        s.name AS schema_name,
        o.name AS object_name,
        o.type AS object_type,
        CAST(ep.value AS nvarchar(4000)) AS comment
      FROM ${quote3(schema, 'sys.objects')} o
      INNER JOIN ${quote3(schema, 'sys.schemas')} s ON o.schema_id = s.schema_id
      LEFT JOIN ${quote3(schema, 'sys.extended_properties')} ep
        ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
      WHERE o.is_ms_shipped = 0 ${kindFilter}
      ORDER BY s.name, o.name`;

    const { rows, columns } = await this.runSql(sql);
    const idx = Object.fromEntries(columns.map((c, i) => [c.colName, i]));
    return rows.map((r) => {
      const t = String(r[idx['object_type']]).trim();
      return {
        name: String(r[idx['object_name']]),
        schema: String(r[idx['schema_name']]),
        kind: mapObjectType(t),
        comment: r[idx['comment']] ? String(r[idx['comment']]) : undefined,
      };
    });
  }

  /** table 支持 `schema.table` 或裸表名（取 dbo） */
  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const [tschema, tname] = table.includes('.') ? table.split('.') : ['dbo', table];
    const db = schema;

    const colSql = `
      SELECT
        c.column_name, c.data_type, c.character_maximum_length,
        c.numeric_precision, c.numeric_scale, c.is_nullable,
        c.column_default, c.ordinal_position,
        COLUMNPROPERTY(OBJECT_ID(QUOTENAME('${escapeSqlLiteral(db)}') + '.' + QUOTENAME('${escapeSqlLiteral(tschema)}') + '.' + QUOTENAME('${escapeSqlLiteral(tname)}')), c.column_name, 'IsIdentity') AS is_identity
      FROM ${quote3(db, 'INFORMATION_SCHEMA.COLUMNS')} c
      INNER JOIN ${quote3(db, 'INFORMATION_SCHEMA.TABLES')} t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = '${escapeSqlLiteral(tschema)}'
        AND c.table_name = '${escapeSqlLiteral(tname)}'
      ORDER BY c.ordinal_position`;

    const { rows, columns } = await this.runSql(colSql);
    const idx = Object.fromEntries(columns.map((c, i) => [c.colName, i]));

    const cols: ColumnInfo[] = rows.map((r) => {
      const dataType = String(r[idx['data_type']]);
      const len = r[idx['character_maximum_length']] as number | null;
      const prec = r[idx['numeric_precision']] as number | null;
      const scale = r[idx['numeric_scale']] as number | null;
      const rawType =
        len !== null
          ? `${dataType}(${len === -1 ? 'max' : len})`
          : prec !== null
            ? `${dataType}(${prec},${scale ?? 0})`
            : dataType;
      return {
        name: String(r[idx['column_name']]),
        dataType,
        rawType,
        nullable: String(r[idx['is_nullable']]) === 'YES',
        defaultValue: r[idx['column_default']] != null ? String(r[idx['column_default']]) : null,
        isPrimaryKey: false,
        isAutoIncrement: r[idx['is_identity']] === 1,
        precision: prec ?? undefined,
        scale: scale ?? undefined,
        position: Number(r[idx['ordinal_position']]),
      };
    });

    const idxSql = `
      SELECT
        i.name AS index_name, i.is_primary_key, i.is_unique, i.type_desc,
        c.name AS column_name, ic.key_ordinal
      FROM ${quote3(db, 'sys.indexes')} i
      INNER JOIN ${quote3(db, 'sys.index_columns')} ic
        ON i.object_id = ic.object_id AND i.index_id = ic.index_id
      INNER JOIN ${quote3(db, 'sys.columns')} c
        ON ic.object_id = c.object_id AND ic.column_id = c.column_id
      INNER JOIN ${quote3(db, 'sys.tables')} t ON i.object_id = t.object_id
      INNER JOIN ${quote3(db, 'sys.schemas')} s ON t.schema_id = s.schema_id
      WHERE t.name = '${escapeSqlLiteral(tname)}' AND s.name = '${escapeSqlLiteral(tschema)}'
      ORDER BY i.name, ic.key_ordinal`;

    const idxRes = await this.runSql(idxSql);
    const idxIdx = Object.fromEntries(idxRes.columns.map((c, i) => [c.colName, i]));
    const indexMap = new Map<string, IndexInfo>();
    for (const r of idxRes.rows) {
      const name = String(r[idxIdx['index_name']]);
      let entry = indexMap.get(name);
      if (!entry) {
        entry = {
          name,
          columns: [],
          unique: r[idxIdx['is_unique']] === true,
          primary: r[idxIdx['is_primary_key']] === true,
          type: String(r[idxIdx['type_desc']]),
        };
        indexMap.set(name, entry);
      }
      entry.columns.push(String(r[idxIdx['column_name']]));
    }

    const pkSql = `
      SELECT ku.column_name
      FROM ${quote3(db, 'INFORMATION_SCHEMA.TABLE_CONSTRAINTS')} tc
      INNER JOIN ${quote3(db, 'INFORMATION_SCHEMA.KEY_COLUMN_USAGE')} ku
        ON tc.constraint_name = ku.constraint_name AND tc.table_schema = ku.table_schema
      WHERE tc.constraint_type = 'PRIMARY KEY'
        AND tc.table_schema = '${escapeSqlLiteral(tschema)}'
        AND tc.table_name = '${escapeSqlLiteral(tname)}'`;
    const pkRes = await this.runSql(pkSql);
    const pkCols = new Set(pkRes.rows.map((r) => String(r[0])));
    for (const c of cols) if (pkCols.has(c.name)) c.isPrimaryKey = true;

    // 表/视图注释（MS_Description 扩展属性）
    const commentSql = `
      SELECT CAST(ep.value AS nvarchar(4000)) AS comment
      FROM ${quote3(db, 'sys.extended_properties')} ep
      INNER JOIN ${quote3(db, 'sys.objects')} o ON ep.major_id = o.object_id
      INNER JOIN ${quote3(db, 'sys.schemas')} s ON o.schema_id = s.schema_id
      WHERE ep.minor_id = 0 AND ep.name = 'MS_Description'
        AND s.name = '${escapeSqlLiteral(tschema)}' AND o.name = '${escapeSqlLiteral(tname)}'`;
    const tcRes = await this.runSql(commentSql);
    const tableComment =
      tcRes.rows.length > 0 && tcRes.rows[0][0] != null ? String(tcRes.rows[0][0]) : undefined;

    // 列注释
    const colCommentSql = `
      SELECT c.name AS column_name, CAST(ep.value AS nvarchar(4000)) AS comment
      FROM ${quote3(db, 'sys.columns')} c
      INNER JOIN ${quote3(db, 'sys.objects')} o ON c.object_id = o.object_id
      INNER JOIN ${quote3(db, 'sys.schemas')} s ON o.schema_id = s.schema_id
      LEFT JOIN ${quote3(db, 'sys.extended_properties')} ep
        ON ep.major_id = o.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
      WHERE s.name = '${escapeSqlLiteral(tschema)}' AND o.name = '${escapeSqlLiteral(tname)}'`;
    const ccRes = await this.runSql(colCommentSql);
    const ccIdx = Object.fromEntries(ccRes.columns.map((c, i) => [c.colName, i]));
    const colCommentMap = new Map<string, string>();
    for (const r of ccRes.rows) {
      const v = r[ccIdx['comment']];
      if (v != null) colCommentMap.set(String(r[ccIdx['column_name']]), String(v));
    }
    for (const c of cols) {
      const cm = colCommentMap.get(c.name);
      if (cm) c.comment = cm;
    }

    return {
      schema: tschema,
      table: tname,
      columns: cols,
      indexes: [...indexMap.values()],
      comment: tableComment,
    };
  }

  async loadCompletionCatalog(): Promise<never> {
    throw notImplemented('loadCompletionCatalog');
  }

  /** ER 图用：库内全部外键（一次查询，按约束聚合列） */
  /**
   * 对象 DDL：优先 OBJECT_DEFINITION（服务端原生定义），
   * NULL 时按结构生成（老表/系统对象常见）。
   */
  async getCreateSql(
    schema: string,
    table: string
  ): Promise<{ ddl: string; source: 'server' | 'generated' }> {
    const [tschema, tname] = table.includes('.') ? table.split('.') : ['dbo', table];

    // 取模块定义（视图/存储过程/函数/触发器）。
    // 必须用 [库].sys.sql_modules 三段名而不是 OBJECT_ID + OBJECT_DEFINITION：
    // 对象 ID 只在本库有效，连接默认库 ≠ 目标库时 OBJECT_DEFINITION 恒返回 NULL
    // （曾导致跨库视图全部退回生成的假 CREATE TABLE）。
    const modSql = `
      SELECT CAST(m.definition AS nvarchar(max)) AS definition
      FROM ${quote3(schema, 'sys.sql_modules')} m
      INNER JOIN ${quote3(schema, 'sys.objects')} o ON m.object_id = o.object_id
      INNER JOIN ${quote3(schema, 'sys.schemas')} s ON o.schema_id = s.schema_id
      WHERE s.name = '${escapeSqlLiteral(tschema)}' AND o.name = '${escapeSqlLiteral(tname)}'`;
    try {
      const { rows } = await this.runSql(modSql);
      if (rows.length > 0) {
        const def = rows[0][0];
        if (def && String(def).trim()) {
          return { ddl: String(def).trim(), source: 'server' };
        }
        // 有模块行但 definition 为 NULL → WITH ENCRYPTION 加密
        throw new Error(`对象定义已加密（WITH ENCRYPTION），无法查看或修改：${tschema}.${tname}`);
      }
      // 无模块行 → 表（等非模块对象）→ 走结构生成
    } catch (e) {
      if (e instanceof Error && e.message.includes('WITH ENCRYPTION')) throw e;
      /* 查询失败 → 走生成 */
    }

    // 回退：按结构生成
    const detail = await this.describeTable(schema, `${tschema}.${tname}`);
    const columns = detail.columns.map((c) => ({
      name: c.name,
      type: c.dataType,
      length: typeof c.rawType === 'string' && /\((\d+|max)\)/.test(c.rawType)
        ? (/\(max\)/.test(c.rawType) ? ('max' as const) : Number(c.rawType.match(/\((\d+)\)/)![1]))
        : undefined,
      precision: c.precision,
      scale: c.scale,
      nullable: c.nullable,
      isPrimaryKey: c.isPrimaryKey,
      isAutoIncrement: c.isAutoIncrement,
    }));
    // 拿不到列的对象（过程/函数等且 OBJECT_DEFINITION 为 NULL）→ 报错而非生成空表
    if (columns.length === 0) {
      throw new Error(`无法获取对象定义：${schema}.${tschema}.${tname}（可能无权限或对象类型不支持）`);
    }
    const stmts = generateCreateTable(
      {
        columns,
        primaryKey: detail.columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
        comment: detail.comment,
      },
      'mssql',
      { database: schema, schema: tschema, table: tname }
    );
    return { ddl: stmts.map((s) => s.sql).join('\n'), source: 'generated' };
  }

  async listForeignKeys(database: string): Promise<ForeignKeyInfo[]> {
    const sql = `
      SELECT
        fk.name AS fk_name,
        sch_p.name AS from_schema, tp.name AS from_table,
        sch_r.name AS to_schema, tr.name AS to_table,
        cp.name AS from_column, cr.name AS to_column
      FROM ${quote3(database, 'sys.foreign_keys')} fk
      INNER JOIN ${quote3(database, 'sys.foreign_key_columns')} fkc
        ON fk.object_id = fkc.constraint_object_id
      INNER JOIN ${quote3(database, 'sys.tables')} tp ON fkc.parent_object_id = tp.object_id
      INNER JOIN ${quote3(database, 'sys.schemas')} sch_p ON tp.schema_id = sch_p.schema_id
      INNER JOIN ${quote3(database, 'sys.columns')} cp
        ON fkc.parent_object_id = cp.object_id AND fkc.parent_column_id = cp.column_id
      INNER JOIN ${quote3(database, 'sys.tables')} tr ON fkc.referenced_object_id = tr.object_id
      INNER JOIN ${quote3(database, 'sys.schemas')} sch_r ON tr.schema_id = sch_r.schema_id
      INNER JOIN ${quote3(database, 'sys.columns')} cr
        ON fkc.referenced_object_id = cr.object_id AND fkc.referenced_column_id = cr.column_id
      ORDER BY fk.name, fkc.constraint_column_id`;

    const { rows, columns } = await this.runSql(sql);
    const idx = Object.fromEntries(columns.map((c, i) => [c.colName, i]));
    const map = new Map<string, ForeignKeyInfo>();
    for (const r of rows) {
      const name = String(r[idx['fk_name']]);
      let e = map.get(name);
      if (!e) {
        e = {
          name,
          fromSchema: String(r[idx['from_schema']]),
          fromTable: String(r[idx['from_table']]),
          fromColumns: [],
          toSchema: String(r[idx['to_schema']]),
          toTable: String(r[idx['to_table']]),
          toColumns: [],
        };
        map.set(name, e);
      }
      e.fromColumns.push(String(r[idx['from_column']]));
      e.toColumns.push(String(r[idx['to_column']]));
    }
    return [...map.values()];
  }

  /** ER 图用：批量取多表的列（一次查询） */
  async listColumns(
    database: string,
    tables: string[]
  ): Promise<{ schema: string; table: string; columns: ColumnInfo[] }[]> {
    if (tables.length === 0) return [];
    const inList = tables.map((t) => `'${escapeSqlLiteral(t)}'`).join(',');
    const sql = `
      SELECT
        s.name AS schema_name, t.name AS table_name, c.name AS column_name,
        ty.name AS type_name, c.max_length, c.precision, c.scale,
        c.is_nullable, c.is_identity, c.column_id,
        CASE WHEN pk.column_id IS NOT NULL THEN 1 ELSE 0 END AS is_pk
      FROM ${quote3(database, 'sys.tables')} t
      INNER JOIN ${quote3(database, 'sys.schemas')} s ON t.schema_id = s.schema_id
      INNER JOIN ${quote3(database, 'sys.columns')} c ON t.object_id = c.object_id
      INNER JOIN ${quote3(database, 'sys.types')} ty ON c.user_type_id = ty.user_type_id
      LEFT JOIN (
        SELECT ic.object_id, ic.column_id
        FROM ${quote3(database, 'sys.indexes')} i
        INNER JOIN ${quote3(database, 'sys.index_columns')} ic
          ON i.object_id = ic.object_id AND i.index_id = ic.index_id
        WHERE i.is_primary_key = 1
      ) pk ON pk.object_id = t.object_id AND pk.column_id = c.column_id
      WHERE t.name IN (${inList})
      ORDER BY t.name, c.column_id`;

    const { rows, columns } = await this.runSql(sql);
    const idx = Object.fromEntries(columns.map((c, i) => [c.colName, i]));
    const byTable = new Map<string, { schema: string; table: string; columns: ColumnInfo[] }>();
    for (const r of rows) {
      const table = String(r[idx['table_name']]);
      let e = byTable.get(table);
      if (!e) {
        e = { schema: String(r[idx['schema_name']]), table, columns: [] };
        byTable.set(table, e);
      }
      const typeName = String(r[idx['type_name']]);
      const maxLen = Number(r[idx['max_length']] ?? 0);
      const prec = r[idx['precision']] != null ? Number(r[idx['precision']]) : undefined;
      const scale = r[idx['scale']] != null ? Number(r[idx['scale']]) : undefined;
      e.columns.push({
        name: String(r[idx['column_name']]),
        dataType: typeName,
        rawType:
          ['varchar', 'nvarchar', 'char', 'nchar', 'varbinary', 'binary'].includes(typeName)
            ? `${typeName}(${maxLen === -1 ? 'max' : typeName.startsWith('n') ? maxLen / 2 : maxLen})`
            : ['decimal', 'numeric'].includes(typeName)
              ? `${typeName}(${prec},${scale})`
              : typeName,
        nullable: Number(r[idx['is_nullable']]) === 1,
        isPrimaryKey: Number(r[idx['is_pk']]) === 1,
        isAutoIncrement: Number(r[idx['is_identity']]) === 1,
        precision: prec,
        scale,
        position: Number(r[idx['column_id']]),
      });
    }
    return [...byTable.values()];
  }

  /* ---------------- 查询 ---------------- */

  async query(req: QueryRequest, signal: AbortSignal): Promise<QueryStream> {
    await this.ensureDatabase(req.database);
    const { sql: rewritten } = toAtParams(req.sql);
    const queue = new ItemQueue();
    const acc = new ColumnAccumulator();
    let totalRows = 0;
    let resultSetIndex = -1; // 当前结果集编号
    let seenMeta = false;

    let failErr: ReturnType<typeof normalizeError> | null = null;
    const request = new tedious.Request(rewritten, (err) => {
      this.activeRequests.delete(request);
      if (err) {
        failErr = normalizeError(err);
        queue.fail(failErr);
        return;
      }
      // 收尾：最后一个结果集的剩余行
      const tail = acc.flush();
      if (tail) {
        queue.push({ type: 'chunk', batch: tail, resultSetIndex });
        totalRows += tail.rowCount;
      }
      queue.end();
    });

    this.bindParams(request, req.params);

    let meta: ResultSetMeta | null = null;
    const ev = request as unknown as { on(ev: string, cb: (arg: unknown) => void): void };
    ev.on('columnMetadata', (cols: unknown) => {
      // 多结果集：新的 columnMetadata = 上一个结果集结束，切换索引
      if (seenMeta) {
        const prev = acc.flush();
        if (prev) {
          queue.push({ type: 'chunk', batch: prev, resultSetIndex });
          totalRows += prev.rowCount;
        }
      }
      seenMeta = true;
      resultSetIndex++;
      acc.setColumns(cols as TediousColumn[]);
      const m: ResultSetMeta = {
        columns: acc.meta,
        pagingStrategy: 'stream-all',
      };
      meta = m;
      queue.push({ type: 'meta', meta: m, resultSetIndex });
    });

    ev.on('row', (row: unknown) => {
      acc.addRow(row as { value: unknown }[]);
      totalRows++;
      if (acc.pending >= BATCH_ROWS) {
        const batch = acc.flush();
        if (batch) queue.push({ type: 'chunk', batch, resultSetIndex });
      }
    });

    const onAbort = () => {
      void this.cancelRequest(request);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    this.activeRequests.add(request);
    this.conn.execSql(request);

    // 等首个 columnMetadata 以拿到 meta；报错时永远等不到 → 必须随失败退出，
    // 否则 query() 挂死、错误事件发不出，UI 一直停在「查询中」
    while (!meta && !failErr) {
      await new Promise((r) => setTimeout(r, 5));
      if (signal.aborted) break;
    }
    if (failErr) throw failErr;

    return {
      meta: meta ?? { columns: [], pagingStrategy: 'stream-all' },
      events: () => queue.events(),
      chunks: () => queue.chunks(),
      cancel: async () => {
        signal.removeEventListener('abort', onAbort);
        await this.cancelRequest(request);
      },
    };
  }

  private cancelRequest(request: tedious.Request): Promise<void> {
    return new Promise((resolve) => {
      try {
        request.cancel();
      } catch {
        /* 已完成 */
      }
      // 不等待回调，给 2s 兜底
      setTimeout(() => resolve(), 2000);
    });
  }

  async execute(req: { sql: string; params?: unknown[]; database?: string }, signal: AbortSignal): Promise<ExecResult> {
    if (signal.aborted) throw { code: 'ERR_CANCELED', message: '已取消', retriable: false };
    await this.ensureDatabase(req.database);
    const { rows, columns, rowCount, durationMs } = await this.runSql(req.sql, req.params);
    const acc = new ColumnAccumulator();
    if (columns.length > 0) {
      acc.setColumns(columns);
      for (const r of rows) acc.addRow(r.map((v) => ({ value: v })));
    }
    return {
      affectedRows: rowCount,
      durationMs,
      meta: columns.length > 0 ? { columns: acc.meta } : undefined,
      rows: columns.length > 0 ? [acc.flush()!].filter(Boolean) : undefined,
    };
  }

  async cancel(_handle: QueryHandle): Promise<void> {
    for (const r of this.activeRequests) await this.cancelRequest(r);
  }

  /**
   * 事务执行（spec §9.4）：逐条执行并收集影响行数，任一失败整体 ROLLBACK。
   * 用 tedious 的事务 API 而非 T-SQL 批包裹，才能拿到每条的 @@ROWCOUNT
   * 供冲突检测（影响行数为 0 = 乐观锁冲突）。
   */
  async executeTransaction(statements: string[]): Promise<number[]> {
    if (statements.length === 0) return [];

    await new Promise<void>((resolve, reject) => {
      this.conn.beginTransaction((err) => (err ? reject(normalizeError(err)) : resolve()));
    });

    const counts: number[] = [];
    try {
      for (const sql of statements) {
        const { rowCount } = await this.runSql(sql);
        counts.push(rowCount ?? 0);
      }
      await new Promise<void>((resolve, reject) => {
        this.conn.commitTransaction((err) => (err ? reject(normalizeError(err)) : resolve()));
      });
      return counts;
    } catch (e) {
      await new Promise<void>((resolve) => {
        this.conn.rollbackTransaction(() => resolve());
      });
      throw e;
    }
  }

  async ping(): Promise<number> {
    const t0 = Date.now();
    await this.runSql('SELECT 1');
    return Date.now() - t0;
  }

  /**
   * 预估执行计划（P1）：SHOWPLAN_XML 三批式 —— 开启 / 查询(返回计划) / 关闭。
   * 注意 SET SHOWPLAN_XML 必须独占一个 batch。
   * 2008 R2 实测可用，计划以 nvarchar(65535) 列返回。
   */
  async explain(sql: string, opts?: { database?: string }): Promise<PlanNode[]> {
    await this.ensureDatabase(opts?.database);
    await this.runSql('SET SHOWPLAN_XML ON;');
    let xml = '';
    try {
      const r = await this.runSql(sql);
      const first = r.rows[0];
      if (first && first.length > 0) xml = String(first[0] ?? '');
    } finally {
      await this.runSql('SET SHOWPLAN_XML OFF;').catch(() => undefined);
    }
    if (!xml.includes('ShowPlanXML')) {
      throw appError('ERR_INTERNAL', '未获取到执行计划', {
        hint: '该语句可能不支持 SHOWPLAN（如存储过程调用），或结果为空',
      });
    }
    return parseShowplanXml(xml);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolve) => {
      this.conn.close();
      this.conn.on('end', () => resolve());
      setTimeout(resolve, 2000);
    });
  }
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function quote3(db: string, sysView: string): string {
  return `[${db.replace(/]/g, ']]')}].${sysView}`;
}

function escapeSqlLiteral(s: string): string {
  return s.replace(/'/g, "''");
}

function mapObjectType(t: string): DbObject['kind'] {
  switch (t) {
    case 'U':
      return 'table';
    case 'V':
      return 'view';
    case 'P':
      return 'procedure';
    case 'FN':
    case 'IF':
    case 'TF':
      return 'function';
    default:
      return 'table';
  }
}

export async function connectMssql(
  id: string,
  config: ConnConfigWithSecret,
  ctx: DriverContext
): Promise<MssqlConnection> {
  const options: Record<string, unknown> = {
    encrypt: config.ssl?.mode === 'require' || config.ssl?.mode === 'verify-full',
    trustServerCertificate: true,
    // 实测（2026-02）：tedious 18 显式指定 '7_3' 会被 2008 R2/2012 掐断连接；
    // 不设（自动协商）或 '7_4' 均可正常连 2008 R2（10.50）与 2012。仅在用户显式配置时才设置。
    ...(config.options?.tdsVersion ? { tdsVersion: config.options.tdsVersion } : {}),
    useColumnNames: false,
    appName: 'dbstudio',
    connectTimeout: 10_000,
    requestTimeout: config.options?.queryTimeout ? Number(config.options.queryTimeout) : 0,
    enableAnsiNullDefault: true,
    fallbackToDefaultDb: true,
    rowCollectionOnRequestCompletion: false,
  };

  const conn = new tedious.Connection({
    server: config.host ?? 'localhost',
    authentication: {
      type: 'default',
      options: {
        userName: config.user ?? '',
        password: config.password ?? '',
      },
    },
    options: {
      port: config.port ?? 1433,
      database: config.database || undefined,
      ...options,
    } as never,
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      reject(normalizeError(e));
    };
    conn.on('error', fail);
    conn.connect((err) => {
      if (err) return fail(err);
      settled = true;
      // 常驻错误监听：连接期间掉线要报出来，而不是变成 unhandled 'error'
      conn.on('error', (e) => {
        ctx.log('error', 'connection error', normalizeError(e));
      });
      resolve();
    });
  });

  // 连接后立即探测版本与兼容级别（spec §4.1）
  const probeSql = `
    SELECT
      @@VERSION AS version,
      CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS product_version,
      CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS edition,
      DB_NAME() AS database_name,
      (SELECT compatibility_level FROM sys.databases WHERE name = DB_NAME()) AS compatibility_level`;

  let serverInfo: ServerInfo = { version: 'unknown', latencyMs: 0 };
  try {
    const req = new tedious.Request(probeSql, (err) => {
      if (err) ctx.log('warn', 'version probe failed', err);
    });
    const t0 = Date.now();
    req.on('row', (row: { value: unknown }[]) => {
      const [version, productVersion, edition, databaseName, compat] = row.map((c) => c.value);
      serverInfo = {
        version: String(version ?? ''),
        productVersion: productVersion ? String(productVersion) : undefined,
        edition: edition ? String(edition) : undefined,
        databaseName: databaseName ? String(databaseName) : undefined,
        compatibilityLevel: compat != null ? Number(compat) : undefined,
        latencyMs: Date.now() - t0,
        raw: String(version ?? ''),
      };
    });
    await new Promise<void>((resolve) => {
      req.on('requestCompleted', () => resolve());
      conn.execSql(req);
    });
    ctx.onServerInfo?.(serverInfo);
    ctx.log('info', `connected: ${serverInfo.version.split('\n')[0]} compat=${serverInfo.compatibilityLevel}`);
  } catch (e) {
    ctx.log('warn', 'probe failed', e);
  }

  return new MssqlConnection(id, conn, serverInfo, ctx);
}

export { unifyType };
