import { z } from 'zod';
import type { AppError } from './errors.ts';
import type {
  ConnConfig,
  ConnConfigWithSecret,
  ServerInfo,
  DatabaseInfo,
  DbObject,
  TableDetail,
} from './datasource.ts';
import { ConnConfigSchema } from './datasource.ts';
import type { ExecResult, QueryRequest, RowBatch, ResultSetMeta, ExecSummary } from './resultset.ts';

/* ------------------------------------------------------------------ */
/* 请求 / 响应信封                                                     */
/* ------------------------------------------------------------------ */

export interface RpcRequest {
  id: string;
  method: string;
  params: unknown;
  timeoutMs?: number;
}

export type RpcResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: AppError };

export type StreamEvent =
  | { streamId: string; type: 'meta'; meta: ResultSetMeta; resultSetIndex?: number }
  | { streamId: string; type: 'chunk'; rows: RowBatch; resultSetIndex?: number }
  | { streamId: string; type: 'progress'; loaded: number; done?: number }
  | {
      streamId: string;
      type: 'tableDone';
      table: string;
      rows: number;
      status: 'ok' | 'skipped' | 'failed' | 'structure-only';
      detail?: string;
    }
  | { streamId: string; type: 'end'; summary: ExecSummary }
  | { streamId: string; type: 'error'; error: AppError };

/* ------------------------------------------------------------------ */
/* 方法契约：参数 → 结果                                                */
/* ------------------------------------------------------------------ */

export interface SysPingResult {
  pong: number;
  mainPid: number;
  dbhostPid: number | null;
  dbhostAlive: boolean;
}

export interface SysInfoResult {
  appVersion: string;
  electron: string;
  node: string;
  platform: string;
  arch: string;
}

export interface SysEchoResult {
  text: string;
  pid: number;
  at: number;
  /** 标识回执来自 DbHost 子进程，用于验证四进程链路 */
  from: 'dbhost';
}

export interface QueryStreamResult {
  streamId: string;
}

export interface RpcContract {
  /* 系统 / 健康检查 */
  'sys.ping': { params: undefined; result: SysPingResult };
  'sys.info': { params: undefined; result: SysInfoResult };
  'sys.echo': { params: { text: string }; result: SysEchoResult };

  /* 连接管理 */
  'conn.list': { params: undefined; result: ConnConfig[] };
  'conn.save': { params: ConnConfig & { password?: string }; result: ConnConfig };
  'conn.remove': { params: { id: string }; result: undefined };
  /** 关闭连接池（释放服务端连接数；保留配置，下次操作自动重连） */
  'conn.close': { params: { id: string }; result: undefined };
  'conn.test': { params: ConnConfig & { password?: string }; result: ServerInfo };

  /* 连接配置导入/导出
   * passwordMode: none=不含密码 | ciphertext=本机加密密文(仅同机恢复) | plaintext=明文(跨机器) */
  'conn.export': {
    params: { path: string; passwordMode?: 'none' | 'ciphertext' | 'plaintext' };
    result: { count: number };
  };
  'conn.import': {
    params: { path: string };
    result: { added: number; skipped: number; passwordsRestored: number };
  };

  /* 元数据 */
  'meta.databases': { params: { connId: string }; result: DatabaseInfo[] };
  'meta.objects': {
    params: {
      connId: string;
      /** MySQL = 库名；MSSQL = 库名（内部展开 schema） */
      schema: string;
      kind?: string;
    };
    result: DbObject[];
  };
  'meta.tableDetail': {
    params: {
      connId: string;
      /** 同 meta.objects 的 schema 语义 */
      schema: string;
      /** MSSQL 可传 `schema.table`（如 dbo.users） */
      table: string;
    };
    result: TableDetail;
  };

  /* 批量取列（补全目录用） */
  'meta.tableColumns': {
    params: {
      connId: string;
      database: string;
      tables: string[];
    };
    result: { table: string; columns: { name: string; type: string }[] }[];
  };

  /* ER 图 */
  'meta.erGraph': {
    params: {
      connId: string;
      database: string;
      /** 只取这些表；不传则按外键相关性自动选取 */
      tables?: string[];
      /** 表数量上限（默认 40） */
      limit?: number;
    };
    result: import('./datasource.ts').ErGraph;
  };

  /* 查询 */
  'db.query': { params: { connId: string; req: QueryRequest }; result: QueryStreamResult };
  'db.execute': {
    params: { connId: string; sql: string; params?: unknown[] };
    result: ExecResult;
  };
  'db.cancel': { params: { streamId: string }; result: undefined };

  /* 执行计划（预估，不执行查询） */
  'db.explain': {
    params: { connId: string; sql: string; database?: string };
    result: {
      nodes: import('./resultset.ts').PlanNode[];
      dialect: 'mssql' | 'mysql' | 'pg';
      durationMs: number;
    };
  };

  /* 导出：DbHost 流式写文件，进度走 StreamEvent */
  'export.start': {
    params: {
      connId: string;
      sql: string;
      format: 'csv' | 'json' | 'sql';
      path: string;
      options?: {
        delimiter?: string;
        includeHeader?: boolean;
        includeCreateTable?: boolean;
      };
    };
    result: QueryStreamResult;
  };
  'export.cancel': { params: { streamId: string }; result: undefined };

  /* 数据传输（P2）：跨连接/跨库搬表 */
  'transfer.start': {
    params: {
      sourceConnId: string;
      sourceDatabase: string;
      targetConnId: string;
      targetDatabase: string;
      tables: string[];
      mode: 'structure+data' | 'structure' | 'data';
      ifExists: 'skip' | 'replace' | 'append';
      batchSize?: number;
    };
    result: QueryStreamResult;
  };
  'transfer.cancel': { params: { streamId: string }; result: undefined };

  /* 系统对话框 */
  'app.pickSavePath': {
    params: { title: string; defaultName: string; filters: { name: string; extensions: string[] }[] };
    result: { path: string | null };
  };
  'app.pickOpenPath': {
    params: { title: string; filters: { name: string; extensions: string[] }[] };
    result: { path: string | null };
  };

  /* 表数据浏览与编辑 */
  'table.fetchRows': {
    params: {
      connId: string;
      table: { database: string; schema?: string; table: string };
      page: number;
      pageSize: number;
      /** WHERE 条件片段（用户输入的筛选表达式） */
      filter?: string;
      /** 排序条件（列头快捷排序 / 排序条），空则按主键升序 */
      sorts?: { field: string; dir: 'asc' | 'desc' }[];
    };
    result: {
      meta: ResultSetMeta;
      batch: RowBatch;
      columns: import('./datasource.ts').ColumnInfo[];
      /** 表注释（维护了才返回） */
      tableComment?: string;
      /** 实际执行的 SQL（分页改写后），供调试/预览 */
      sql: string;
    };
  };
  'table.applyChanges': {
    params: {
      connId: string;
      table: { database: string; schema?: string; table: string };
      changes: unknown[];
      /** 只生成 SQL 不执行（预览） */
      dryRun?: boolean;
    };
    result: {
      statements: { sql: string; label: string }[];
      /** dryRun 时为 null */
      counts: number[] | null;
    };
  };

  /* 表设计器 */
  'table.getDef': {
    params: { connId: string; table: { database: string; schema?: string; table: string } };
    result: { def: Record<string, unknown>; dialect: 'mssql' | 'mysql' | 'pg' };
  };
  'table.applyDdl': {
    params: {
      connId: string;
      table: { database: string; schema?: string; table: string };
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      dryRun?: boolean;
    };
    result: { statements: { sql: string; label: string; danger?: string }[]; ok: boolean };
  };
  'table.create': {
    params: {
      connId: string;
      table: { database: string; schema?: string; table: string };
      def: Record<string, unknown>;
      dryRun?: boolean;
    };
    result: { statements: { sql: string; label: string; danger?: string }[]; ok: boolean };
  };

  /* 对象 DDL */
  'table.getDdl': {
    params: {
      connId: string;
      table: { database: string; schema?: string; table: string };
    };
    result: { ddl: string; source: 'server' | 'generated' };
  };
}

export type RpcMethod = keyof RpcContract;
export type RpcParamsOf<M extends RpcMethod> = RpcContract[M]['params'];
export type RpcResultOf<M extends RpcMethod> = RpcContract[M]['result'];

/* ------------------------------------------------------------------ */
/* Zod 运行时校验（IPC 边界）                                          */
/* ------------------------------------------------------------------ */

export const RpcParamSchemas: { [M in RpcMethod]?: z.ZodTypeAny } = {
  'sys.echo': z.object({ text: z.string() }),
  'conn.save': ConnConfigSchema.extend({ password: z.string().optional() }),
  'conn.remove': z.object({ id: z.string().min(1) }),
  'conn.close': z.object({ id: z.string().min(1) }),
  'conn.test': ConnConfigSchema.extend({ password: z.string().optional() }),
  'conn.export': z.object({
    path: z.string().min(1),
    passwordMode: z.enum(['none', 'ciphertext', 'plaintext']).optional(),
  }),
  'conn.import': z.object({ path: z.string().min(1) }),
  'meta.databases': z.object({ connId: z.string().min(1) }),
  'meta.objects': z.object({
    connId: z.string().min(1),
    schema: z.string().min(1),
    kind: z.string().optional(),
  }),
  'meta.tableDetail': z.object({
    connId: z.string().min(1),
    schema: z.string().min(1),
    table: z.string().min(1),
  }),
  'meta.tableColumns': z.object({
    connId: z.string().min(1),
    database: z.string().min(1),
    tables: z.array(z.string()).min(1).max(500),
  }),
  'meta.erGraph': z.object({
    connId: z.string().min(1),
    database: z.string().min(1),
    tables: z.array(z.string()).optional(),
    limit: z.number().int().positive().max(500).optional(),
  }),
  'db.query': z.object({
    connId: z.string().min(1),
    req: z.object({
      sql: z.string().min(1),
      params: z.array(z.unknown()).optional(),
      database: z.string().optional(),
      prefetch: z.number().int().positive().optional(),
      timeoutMs: z.number().int().nonnegative().optional(),
      paging: z
        .object({ limit: z.number().int().positive(), offset: z.number().int().nonnegative() })
        .optional(),
    }),
  }),
  'db.execute': z.object({
    connId: z.string().min(1),
    sql: z.string().min(1),
    params: z.array(z.unknown()).optional(),
  }),
  'db.cancel': z.object({ streamId: z.string().min(1) }),
  'db.explain': z.object({
    connId: z.string().min(1),
    sql: z.string().min(1),
    database: z.string().optional(),
  }),
  'export.start': z.object({
    connId: z.string().min(1),
    sql: z.string().min(1),
    format: z.enum(['csv', 'json', 'sql']),
    path: z.string().min(1),
    options: z
      .object({
        delimiter: z.string().optional(),
        includeHeader: z.boolean().optional(),
        includeCreateTable: z.boolean().optional(),
      })
      .optional(),
  }),
  'export.cancel': z.object({ streamId: z.string().min(1) }),
  'transfer.start': z.object({
    sourceConnId: z.string().min(1),
    sourceDatabase: z.string().min(1),
    targetConnId: z.string().min(1),
    targetDatabase: z.string().min(1),
    tables: z.array(z.string()).min(1),
    mode: z.enum(['structure+data', 'structure', 'data']),
    ifExists: z.enum(['skip', 'replace', 'append']),
    batchSize: z.number().int().positive().max(2000).optional(),
  }),
  'transfer.cancel': z.object({ streamId: z.string().min(1) }),
  'app.pickSavePath': z.object({
    title: z.string(),
    defaultName: z.string(),
    filters: z.array(z.object({ name: z.string(), extensions: z.array(z.string()) })),
  }),
  'app.pickOpenPath': z.object({
    title: z.string(),
    filters: z.array(z.object({ name: z.string(), extensions: z.array(z.string()) })),
  }),
  'table.fetchRows': z.object({
    connId: z.string().min(1),
    table: z.object({
      database: z.string().min(1),
      schema: z.string().optional(),
      table: z.string().min(1),
    }),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive().max(5000),
    filter: z.string().max(2000).optional(),
    sorts: z
      .array(z.object({ field: z.string().min(1).max(128), dir: z.enum(['asc', 'desc']) }))
      .max(16)
      .optional(),
  }),
  'table.applyChanges': z.object({
    connId: z.string().min(1),
    table: z.object({
      database: z.string().min(1),
      schema: z.string().optional(),
      table: z.string().min(1),
    }),
    changes: z.array(z.record(z.unknown())),
    dryRun: z.boolean().optional(),
  }),
  'table.getDef': z.object({
    connId: z.string().min(1),
    table: z.object({
      database: z.string().min(1),
      schema: z.string().optional(),
      table: z.string().min(1),
    }),
  }),
  'table.applyDdl': z.object({
    connId: z.string().min(1),
    table: z.object({
      database: z.string().min(1),
      schema: z.string().optional(),
      table: z.string().min(1),
    }),
    before: z.record(z.unknown()),
    after: z.record(z.unknown()),
    dryRun: z.boolean().optional(),
  }),
  'table.create': z.object({
    connId: z.string().min(1),
    table: z.object({
      database: z.string().min(1),
      schema: z.string().optional(),
      table: z.string().min(1),
    }),
    def: z.record(z.unknown()),
    dryRun: z.boolean().optional(),
  }),
  'table.getDdl': z.object({
    connId: z.string().min(1),
    table: z.object({
      database: z.string().min(1),
      schema: z.string().optional(),
      table: z.string().min(1),
    }),
  }),
};

/** 需要转发到 DbHost 的方法（主进程不自己执行） */
const DBHOST_METHODS: ReadonlySet<string> = new Set([
  'sys.echo',
  'conn.test',
  'conn.close',
  'meta.databases',
  'meta.objects',
  'meta.tableDetail',
  'meta.tableColumns',
  'meta.erGraph',
  'db.query',
  'db.execute',
  'db.cancel',
  'db.explain',
  'export.start',
  'export.cancel',
  'transfer.start',
  'transfer.cancel',
  'table.fetchRows',
  'table.applyChanges',
  'table.getDef',
  'table.applyDdl',
  'table.create',
  'table.getDdl',
]);

export function isDbHostMethod(method: string): boolean {
  return DBHOST_METHODS.has(method);
}

/** 流式方法：返回 streamId，结果走 StreamEvent */
const STREAM_METHODS: ReadonlySet<string> = new Set(['db.query', 'export.start', 'transfer.start']);

export function isStreamMethod(method: string): boolean {
  return STREAM_METHODS.has(method);
}

/* ------------------------------------------------------------------ */
/* Main ↔ DbHost 传输协议                                              */
/* ------------------------------------------------------------------ */

export type DbHostInbound =
  | { kind: 'rpc'; id: string; method: string; params: unknown; conn?: ConnConfigWithSecret }
  | { kind: 'cancel'; streamId: string }
  | { kind: 'shutdown' };

export type DbHostOutbound =
  | { kind: 'ready'; pid: number }
  | { kind: 'rpc'; id: string; ok: true; result: unknown }
  | { kind: 'rpc'; id: string; ok: false; error: AppError }
  | { kind: 'stream'; event: StreamEvent };
