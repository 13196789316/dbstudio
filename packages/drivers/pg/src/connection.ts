/**
 * PostgreSQL 连接（node-postgres）
 *
 * 语义差异（与 MySQL/SQL Server 对比）：
 * - 一个连接绑定一个 database → 按需为每个库建连接池（跨库浏览靠多池，不支持三段名）
 * - schema 是真实命名空间（默认 public）；表引用用 "schema"."table"
 * - numeric 由 node-postgres 返回字符串 → 无精度风险，无需 CONVERT
 */
import pg from 'pg';
import type {
  Connection,
  DriverContext,
  QueryHandle,
  QueryStream,
  QueryStreamChunk,
} from '@dbstudio/driver-core';
import type {
  ColumnInfo,
  ConnConfigWithSecret,
  DatabaseInfo,
  DbObject,
  ExecResult,
  ForeignKeyInfo,
  PlanNode,
  QueryRequest,
  ResultSetMeta,
  RowBatch,
  SchemaInfo,
  ServerInfo,
  TableDetail,
  IndexInfo,
} from '@dbstudio/shared';
import { generateCreateTable, type ColumnDef, type TableDef } from '@dbstudio/sql-intel';

// 数值/时间全部按原始字符串返回，避免精度与时区双标（与 MySQL dateStrings 对齐）
pg.types.setTypeParser(20, (v) => v); // int8
pg.types.setTypeParser(1700, (v) => v); // numeric
pg.types.setTypeParser(1114, (v) => v); // timestamp
pg.types.setTypeParser(1184, (v) => v); // timestamptz
pg.types.setTypeParser(1082, (v) => v); // date
pg.types.setTypeParser(1083, (v) => v); // time
pg.types.setTypeParser(1186, (v) => v); // interval
pg.types.setTypeParser(114, (v) => v); // json
pg.types.setTypeParser(3802, (v) => v); // jsonb

function toCell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return { $ref: 'blob', size: v.length };
  if (Array.isArray(v)) return JSON.stringify(v);
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function unifyType(oid: number): ResultSetMeta['columns'][number]['type'] {
  switch (oid) {
    case 16: // bool
      return 'bool';
    case 20: // int8
      return 'bigint';
    case 21: // int2
    case 23: // int4
      return 'int';
    case 700:
    case 701:
      return 'float';
    case 1700:
      return 'decimal';
    case 705: // unknown
    case 1043: // varchar
    case 1042: // bpchar
    case 25: // text
    case 19: // name
      return 'string';
    case 1082:
      return 'date';
    case 1114:
    case 1184:
      return 'timestamp';
    case 114:
    case 3802:
      return 'json';
    case 17:
      return 'bytes';
    default:
      return Array.isArray(oid) ? 'array' : 'string';
  }
}


/**
 * `?` 占位符 → PG 的 `$n`（跳过字符串/注释）。
 * 上层 SQL 生成统一用 ? 风格，由驱动适配。
 */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let n = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      // 字符串（'' 转义）
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") { j += 2; continue; }
        if (sql[j] === "'") { j++; break; }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const j = sql.indexOf('\n', i);
      const end = j < 0 ? sql.length : j + 1;
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const j = sql.indexOf('*/', i + 2);
      const end = j < 0 ? sql.length : j + 2;
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '?') {
      n++;
      out += `$${n}`;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function errOf(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

/** 结果 → 列式 RowBatch */
function toBatch(columns: string[], rows: Record<string, unknown>[]): RowBatch {
  const data: Record<string, unknown[]> = {};
  for (const c of columns) data[c] = [];
  for (const r of rows) {
    for (const c of columns) data[c].push(toCell(r[c]));
  }
  return { columns, data, offset: 0, rowCount: rows.length } as RowBatch;
}

export class PgConnection implements Connection {
  readonly id: string;
  readonly type = 'pg' as const;
  readonly capabilities = {
    multipleStatements: true,
    schemas: true,
    streaming: true,
    serverSideCursor: false,
    transaction: true,
    explain: true,
    limitOffset: 'limit' as const,
    identifiersQuote: ['"', '"'] as [string, string],
    caseSensitivity: 'lower' as const,
    ddlTransactional: true,
    cancelStyle: 'request-cancel' as const,
  };
  serverInfo: ServerInfo = { version: 'unknown', latencyMs: 0 };

  private config: ConnConfigWithSecret;
  private ctx: DriverContext;
  /** 每个 database 一个连接池（PG 连接绑定单库） */
  private pools = new Map<string, pg.Pool>();
  /** 活跃查询的后端 pid（供 pg_cancel_backend） */
  private activePids = new Set<number>();

  constructor(id: string, config: ConnConfigWithSecret, ctx: DriverContext) {
    this.id = id;
    this.config = config;
    this.ctx = ctx;
  }

  private pool(db?: string): pg.Pool {
    const database = db || this.config.database || 'postgres';
    let p = this.pools.get(database);
    if (!p) {
      p = new pg.Pool({
        host: this.config.host ?? 'localhost',
        port: this.config.port ?? 5432,
        user: this.config.user,
        password: this.config.password,
        database,
        max: 5,
        ssl:
          this.config.ssl && this.config.ssl.mode !== 'disable'
            ? { rejectUnauthorized: false }
            : undefined,
      });
      p.on('error', (e) => this.ctx.log('error', `pg pool error: ${e.message}`));
      this.pools.set(database, p);
    }
    return p;
  }

  /** 简单查询（结果行数组） */
  async sql(
    text: string,
    values: unknown[] = [],
    db?: string
  ): Promise<{ fields: pg.FieldDef[]; rows: Record<string, unknown>[] }> {
    const client = await this.pool(db).connect();
    try {
      const res = await client.query(text, values);
      const r = Array.isArray(res) ? res[res.length - 1] : res;
      return { fields: r.fields ?? [], rows: (r.rows ?? []) as Record<string, unknown>[] };
    } finally {
      client.release();
    }
  }

  async query(req: QueryRequest, signal: AbortSignal): Promise<QueryStream> {
    const started = Date.now();
    const client = await this.pool(req.database).connect();
    const pid = (client as unknown as { processID?: number }).processID;
    if (pid) this.activePids.add(pid);

    const finish = () => {
      if (pid) this.activePids.delete(pid);
      client.release();
    };

    const doQuery = async (): Promise<QueryStream> => {
      const res = req.params?.length
        ? await client.query(toPgPlaceholders(req.sql), req.params)
        : await client.query(req.sql);
      const results = Array.isArray(res) ? res : [res];

      const metas: ResultSetMeta[] = results.map((r) => ({
        columns: ((r.fields ?? []) as pg.FieldDef[]).map((f) => ({
          name: f.name,
          type: unifyType(f.dataTypeID),
          rawType: String(f.dataTypeID),
        })),
        pagingStrategy: 'limit-offset' as const,
      }));

      const batches: RowBatch[] = results.map((r) =>
        toBatch(((r.fields ?? []) as pg.FieldDef[]).map((f) => f.name), (r.rows ?? []) as Record<string, unknown>[])
      );

      return {
        meta: metas[0] ?? { columns: [] },
        events: async function* () {
          for (let i = 0; i < results.length; i++) {
            yield { type: 'meta' as const, meta: metas[i], resultSetIndex: i };
            yield { type: 'chunk' as const, batch: batches[i], resultSetIndex: i };
          }
        },
        chunks: async function* (): AsyncIterable<QueryStreamChunk> {
          for (const b of batches) yield { batch: b };
        },
        cancel: async () => {
          await this.cancel({ id: 'active' });
        },
      };
    };

    const p = doQuery();
    const onAbort = () => void this.cancel({ id: 'active' });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const stream = await p;
      this.ctx.log('debug', `pg query ok in ${Date.now() - started}ms`);
      // 查询已同步完成（单批），立即释放连接
      signal.removeEventListener('abort', onAbort);
      finish();
      return stream;
    } catch (e) {
      signal.removeEventListener('abort', onAbort);
      finish();
      throw errOf(e);
    }
  }

  async execute(req: { sql: string; params?: unknown[] }, signal: AbortSignal): Promise<ExecResult> {
    const started = Date.now();
    const client = await this.pool().connect();
    const pid = (client as unknown as { processID?: number }).processID;
    if (pid) this.activePids.add(pid);
    const onAbort = () => void this.cancel({ id: 'active' });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const res = req.params?.length
        ? await client.query(toPgPlaceholders(req.sql), req.params)
        : await client.query(req.sql);
      const r = Array.isArray(res) ? res[res.length - 1] : res;
      return {
        affectedRows: r.rowCount ?? undefined,
        durationMs: Date.now() - started,
        message: r.command,
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (pid) this.activePids.delete(pid);
      client.release();
    }
  }

  async executeTransaction(statements: string[]): Promise<number[]> {
    const client = await this.pool().connect();
    const counts: number[] = [];
    try {
      await client.query('BEGIN');
      for (const s of statements) {
        const r = await client.query(s);
        counts.push(r.rowCount ?? 0);
      }
      await client.query('COMMIT');
      return counts;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw errOf(e);
    } finally {
      client.release();
    }
  }

  async explain(sql: string): Promise<PlanNode[]> {
    const { rows } = await this.sql(`EXPLAIN (FORMAT JSON) ${sql}`);
    const raw = rows[0]?.['QUERY PLAN'] ?? rows[0]?.['query plan'];
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const root = Array.isArray(parsed) ? parsed[0]?.Plan : parsed?.Plan;
    return root ? [mapPlan(root)] : [];
  }

  async listDatabases(): Promise<DatabaseInfo[]> {
    const { rows } = await this.sql(
      `SELECT datname AS name, obj_description(oid, 'pg_database') AS comment
       FROM pg_database WHERE NOT datistemplate ORDER BY datname`
    );
    return rows.map((r) => ({
      name: String(r['name']),
      comment: r['comment'] ? String(r['comment']) : undefined,
    }));
  }

  async listSchemas(db?: string): Promise<SchemaInfo[]> {
    const { rows } = await this.sql(
      `SELECT nspname AS name, obj_description(oid, 'pg_namespace') AS comment
       FROM pg_namespace
       WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
       ORDER BY nspname`,
      [],
      db
    );
    return rows.map((r) => ({
      name: String(r['name']),
      comment: r['comment'] ? String(r['comment']) : undefined,
    }));
  }

  async listObjects(schema: string, filter?: { kind?: string }): Promise<DbObject[]> {
    const db = schema; // 树语义：schema 参数 = 库名
    const notSys = `NOT IN ('pg_catalog','information_schema')`;
    const queries: string[] = [];
    const want = (k: string) => !filter?.kind || filter.kind === k;
    if (want('table')) {
      queries.push(
        `SELECT schemaname AS schema_name, tablename AS name, 'table' AS kind,
                obj_description((quote_ident(schemaname)||'.'||quote_ident(tablename))::regclass) AS comment
         FROM pg_tables WHERE schemaname ${notSys}`
      );
    }
    if (want('view')) {
      queries.push(
        `SELECT schemaname AS schema_name, viewname AS name, 'view' AS kind,
                obj_description((quote_ident(schemaname)||'.'||quote_ident(viewname))::regclass) AS comment
         FROM pg_views WHERE schemaname ${notSys}`
      );
    }
    if (want('function') || want('procedure')) {
      const kinds = [want('function') ? "'f'" : '', want('procedure') ? "'p'" : '']
        .filter(Boolean)
        .join(',');
      queries.push(
        `SELECT n.nspname AS schema_name, p.proname AS name,
                CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END AS kind,
                obj_description(p.oid, 'pg_proc') AS comment
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname ${notSys} AND p.prokind IN (${kinds})`
      );
    }
    if (queries.length === 0) return [];
    const sqlText = queries.join('\nUNION ALL\n') + '\nORDER BY schema_name, kind, name';
    const { rows } = await this.sql(sqlText, [], db);
    return rows.map((r) => ({
      name: String(r['name']),
      schema: String(r['schema_name']),
      kind: String(r['kind']) as DbObject['kind'],
      comment: r['comment'] ? String(r['comment']) : undefined,
    }));
  }

  async describeTable(schema: string, table: string): Promise<TableDetail> {
    const [tschema, tname] = table.includes('.') ? (table.split('.') as [string, string]) : ['public', table];
    const db = schema;
    const regclass = `format('%I.%I', $1::text, $2::text)::regclass`;

    const { rows: colRows } = await this.sql(
      `SELECT c.column_name, c.data_type, c.character_maximum_length,
              c.numeric_precision, c.numeric_scale, c.is_nullable, c.column_default,
              c.ordinal_position, c.is_identity,
              col_description(${regclass}, c.ordinal_position) AS comment
       FROM information_schema.columns c
       WHERE c.table_schema = $1::text AND c.table_name = $2::text
       ORDER BY c.ordinal_position`,
      [tschema, tname],
      db
    );

    const { rows: pkRows } = await this.sql(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1::text AND tc.table_name = $2::text`,
      [tschema, tname],
      db
    );
    const pkSet = new Set(pkRows.map((r) => String(r['column_name'])));

    const { rows: tcRows } = await this.sql(
      `SELECT obj_description(${regclass}) AS comment`,
      [tschema, tname],
      db
    );

    const columns: ColumnInfo[] = colRows.map((r) => {
      const len = r['character_maximum_length'] as number | null;
      const prec = r['numeric_precision'] as number | null;
      const scale = r['numeric_scale'] as number | null;
      const dataType = String(r['data_type']);
      return {
        name: String(r['column_name']),
        dataType,
        rawType:
          len != null
            ? `${dataType}(${len})`
            : prec != null
              ? `${dataType}(${prec},${scale ?? 0})`
              : dataType,
        nullable: String(r['is_nullable']) === 'YES',
        defaultValue: r['column_default'] != null ? String(r['column_default']) : null,
        isPrimaryKey: pkSet.has(String(r['column_name'])),
        isAutoIncrement:
          String(r['is_identity'] ?? '') === 'YES' || /^nextval\(/i.test(String(r['column_default'] ?? '')),
        precision: prec ?? undefined,
        scale: scale ?? undefined,
        comment: r['comment'] ? String(r['comment']) : undefined,
        position: Number(r['ordinal_position']),
      };
    });

    // 索引（information_schema.statistics，与 MySQL 形状一致）
    const { rows: ixRows } = await this.sql(
      `SELECT index_name, non_unique, seq_in_index, column_name
       FROM information_schema.statistics
       WHERE table_schema = $1::text AND table_name = $2::text
       ORDER BY index_name, seq_in_index`,
      [tschema, tname],
      db
    );
    const ixMap = new Map<string, IndexInfo>();
    for (const r of ixRows) {
      const name = String(r['index_name']);
      let entry = ixMap.get(name);
      if (!entry) {
        entry = {
          name,
          columns: [],
          unique: Number(r['non_unique']) === 0,
          primary: name === 'pkey',
        };
        ixMap.set(name, entry);
      }
      entry.columns.push(String(r['column_name']));
    }

    return {
      schema: tschema,
      table: tname,
      columns,
      indexes: [...ixMap.values()],
      comment: tcRows[0]?.['comment'] ? String(tcRows[0]['comment']) : undefined,
    };
  }

  async getCreateSql(schema: string, table: string): Promise<{ ddl: string; source: 'server' | 'generated' }> {
    const [tschema, tname] = table.includes('.') ? (table.split('.') as [string, string]) : ['public', table];
    const db = schema;

    // 存储过程 / 函数：pg_get_functiondef
    const { rows: fnRows } = await this.sql(
      `SELECT pg_get_functiondef(p.oid) AS ddl
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = $1::text AND p.proname = $2::text
       ORDER BY p.oid LIMIT 1`,
      [tschema, tname],
      db
    );
    if (fnRows[0]?.['ddl']) {
      return { ddl: String(fnRows[0]['ddl']).trim(), source: 'server' };
    }

    // 视图：pg_get_viewdef
    const { rows: vRows } = await this.sql(
      `SELECT pg_get_viewdef((quote_ident($1::text)||'.'||quote_ident($2::text))::regclass, true) AS ddl`,
      [tschema, tname],
      db
    );
    if (vRows[0]?.['ddl']) {
      return {
        ddl: `CREATE VIEW "${tschema.replace(/"/g, '""')}"."${tname.replace(/"/g, '""')}" AS\n${String(vRows[0]['ddl']).trim()};`,
        source: 'server',
      };
    }

    // 表：按结构生成
    const detail = await this.describeTable(schema, `${tschema}.${tname}`);
    if (detail.columns.length === 0) {
      throw new Error(`无法获取对象定义：${tschema}.${tname}（可能无权限或对象类型不支持）`);
    }
    const def: TableDef = {
      columns: detail.columns.map<ColumnDef>((c) => ({
        name: c.name,
        type: c.dataType,
        length: typeof c.rawType === 'string' && /\((\d+)\)/.test(c.rawType)
          ? Number(c.rawType.match(/\((\d+)\)/)![1])
          : undefined,
        precision: c.precision,
        scale: c.scale,
        nullable: c.nullable,
        defaultValue: c.defaultValue,
        autoIncrement: c.isAutoIncrement,
        comment: c.comment,
      })),
      primaryKey: detail.columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
      comment: detail.comment,
    };
    const stmts = generateCreateTable(def, 'pg', { database: db, schema: tschema, table: tname });
    return { ddl: stmts.map((s) => s.sql).join('\n'), source: 'generated' };
  }

  async listForeignKeys(database: string): Promise<ForeignKeyInfo[]> {
    const { rows } = await this.sql(
      `SELECT tc.constraint_name, kcu.table_schema, kcu.table_name, kcu.column_name,
              ccu.table_schema AS ref_schema, ccu.table_name AS ref_table, ccu.column_name AS ref_column
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
       WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema NOT IN ('pg_catalog','information_schema')
       ORDER BY tc.constraint_name, kcu.ordinal_position`,
      [],
      database
    );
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
          toSchema: String(r['ref_schema']),
          toTable: String(r['ref_table']),
          toColumns: [],
        };
        map.set(name, e);
      }
      e.fromColumns.push(String(r['column_name']));
      e.toColumns.push(String(r['ref_column']));
    }
    return [...map.values()];
  }

  async listColumns(
    database: string,
    tables: string[]
  ): Promise<{ schema: string; table: string; columns: ColumnInfo[] }[]> {
    if (tables.length === 0) return [];
    const { rows } = await this.sql(
      `SELECT table_schema, table_name, column_name, data_type, character_maximum_length,
              numeric_precision, numeric_scale, is_nullable, column_default, ordinal_position, is_identity
       FROM information_schema.columns
       WHERE table_name = ANY($1) AND table_schema NOT IN ('pg_catalog','information_schema')
       ORDER BY table_schema, table_name, ordinal_position`,
      [tables],
      database
    );
    const groups = new Map<string, { schema: string; table: string; columns: ColumnInfo[] }>();
    for (const r of rows) {
      const schema = String(r['table_schema']);
      const table = String(r['table_name']);
      const key = `${schema}.${table}`;
      let g = groups.get(key);
      if (!g) {
        g = { schema, table, columns: [] };
        groups.set(key, g);
      }
      const len = r['character_maximum_length'] as number | null;
      const prec = r['numeric_precision'] as number | null;
      g.columns.push({
        name: String(r['column_name']),
        dataType: String(r['data_type']),
        rawType: len != null ? `${String(r['data_type'])}(${len})` : undefined,
        nullable: String(r['is_nullable']) === 'YES',
        defaultValue: r['column_default'] != null ? String(r['column_default']) : null,
        isPrimaryKey: false,
        isAutoIncrement: /^nextval\(/i.test(String(r['column_default'] ?? '')),
        precision: prec ?? undefined,
        scale: (r['numeric_scale'] as number | null) ?? undefined,
        position: Number(r['ordinal_position']),
      });
    }
    return [...groups.values()];
  }

  async cancel(_handle: QueryHandle): Promise<void> {
    for (const pid of [...this.activePids]) {
      await this.sql('SELECT pg_cancel_backend($1)', [pid]).catch(() => undefined);
      this.activePids.delete(pid);
    }
  }

  async ping(): Promise<number> {
    const t0 = Date.now();
    await this.sql('SELECT 1');
    return Date.now() - t0;
  }

  async close(): Promise<void> {
    await Promise.all([...this.pools.values()].map((p) => p.end().catch(() => undefined)));
    this.pools.clear();
  }
}

/** PG EXPLAIN (FORMAT JSON) 节点 → PlanNode */
function mapPlan(p: Record<string, unknown>): PlanNode {
  const rel = [p['Relation Name'], p['Index Name'], p['Alias'], p['Function Name']]
    .filter(Boolean)
    .join(' ');
  return {
    label: String(p['Node Type'] ?? '?'),
    detail: rel || undefined,
    metrics: [
      { name: 'rows', value: String(p['Plan Rows'] ?? '') },
      { name: 'cost', value: `${p['Startup Cost'] ?? 0}..${p['Total Cost'] ?? 0}` },
    ],
    children: ((p['Plans'] as Record<string, unknown>[]) ?? []).map(mapPlan),
  };
}

export async function connectPg(
  id: string,
  config: ConnConfigWithSecret,
  ctx: DriverContext
): Promise<PgConnection> {
  const conn = new PgConnection(id, config, ctx);
  const t0 = Date.now();
  const { rows } = await conn.sql(
    'SELECT version() AS version, current_database() AS db, current_setting(\'server_version\') AS sv'
  );
  const raw = String(rows[0]?.['version'] ?? 'PostgreSQL');
  const info: ServerInfo = {
    version: raw,
    productVersion: String(rows[0]?.['sv'] ?? ''),
    databaseName: String(rows[0]?.['db'] ?? ''),
    latencyMs: Date.now() - t0,
    raw,
  };
  conn.serverInfo = info;
  ctx.onServerInfo?.(info);
  ctx.log('info', `connected: ${raw.slice(0, 80)}`);
  return conn;
}
