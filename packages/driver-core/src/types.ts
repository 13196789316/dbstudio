import type {
  AppError,
  ConnConfigWithSecret,
  DbType,
  ServerInfo,
  DatabaseInfo,
  SchemaInfo,
  DbObject,
  TableDetail,
  QueryRequest,
  ExecResult,
  RowBatch,
} from '@dbstudio/shared';

/* ------------------------------------------------------------------ */
/* 能力声明：UI 按能力渲染，SQL 生成按能力分派                           */
/* ------------------------------------------------------------------ */

export interface Capabilities {
  multipleStatements: boolean;
  /** 是否有 schema 层（SQL Server/PG 有；MySQL 用 database 当 schema） */
  schemas: boolean;
  streaming: boolean;
  serverSideCursor: boolean;
  transaction: boolean;
  explain: boolean;
  /** 分页语法族；mssql 内部再按 compatibility_level 三分支 */
  limitOffset: 'limit' | 'offset-fetch' | 'row-number' | 'none';
  identifiersQuote: [string, string];
  caseSensitivity: 'lower' | 'upper' | 'mixed';
  ddlTransactional: boolean;
  /** 取消语句的实现方式（供 DbHost 选择） */
  cancelStyle: 'kill-query' | 'request-cancel' | 'terminate-process';
}

/* ------------------------------------------------------------------ */
/* Driver / Connection                                                 */
/* ------------------------------------------------------------------ */

export interface DriverContext {
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, extra?: unknown) => void;
  /** 连接建立后回调，用于上报 serverInfo */
  onServerInfo?: (info: ServerInfo) => void;
}

export interface QueryHandle {
  id: string;
}

export interface QueryStreamChunk {
  batch: RowBatch;
}

/** 流式结果：DbHost 消费它生成 StreamEvent */
export interface QueryStream {
  /** 首个结果集的 meta（多结果集请用 events()） */
  meta: import('@dbstudio/shared').ResultSetMeta;
  /**
   * 逐事件产出：多结果集时会出现多个 meta（resultSetIndex 递增），
   * 每个 meta 后跟该结果集的 chunk。
   */
  events(): AsyncIterable<
    | { type: 'meta'; meta: import('@dbstudio/shared').ResultSetMeta; resultSetIndex: number }
    | { type: 'chunk'; batch: QueryStreamChunk['batch']; resultSetIndex: number }
  >;
  /** 仅 chunk（向后兼容：导出/传输只关心数据） */
  chunks(): AsyncIterable<QueryStreamChunk>;
  cancel(): Promise<void>;
}

export interface Connection {
  readonly id: string;
  readonly type: DbType;
  readonly serverInfo: ServerInfo;
  readonly capabilities: Capabilities;

  query(req: QueryRequest, signal: AbortSignal): Promise<QueryStream>;
  execute(req: { sql: string; params?: unknown[] }, signal: AbortSignal): Promise<ExecResult>;

  /**
   * 在事务中执行多条语句：任一失败整体回滚。
   * 返回每条语句的影响行数（与入参顺序一致）。
   */
  executeTransaction(statements: string[]): Promise<number[]>;

  /** 预估执行计划（不执行查询） */
  explain(sql: string, opts?: { database?: string }): Promise<import('@dbstudio/shared').PlanNode[]>;

  listDatabases(): Promise<DatabaseInfo[]>;
  listSchemas(db?: string): Promise<SchemaInfo[]>;
  listObjects(schema: string, filter?: { kind?: string }): Promise<DbObject[]>;
  describeTable(schema: string, table: string): Promise<TableDetail>;

  /**
   * 对象的 CREATE 语句（DDL）。
   * 优先取服务端原生定义（OBJECT_DEFINITION / SHOW CREATE TABLE），
   * 取不到时由驱动按结构生成。
   */
  getCreateSql(schema: string, table: string): Promise<{ ddl: string; source: 'server' | 'generated' }>;

  /** ER 图用：库内全部外键关系 */
  listForeignKeys(database: string): Promise<import('@dbstudio/shared').ForeignKeyInfo[]>;
  /** ER 图用：批量取多表的列（一次查询，避免 N 次往返） */
  listColumns(
    database: string,
    tables: string[]
  ): Promise<{ schema: string; table: string; columns: import('@dbstudio/shared').ColumnInfo[] }[]>;

  cancel(handle: QueryHandle): Promise<void>;
  ping(): Promise<number>;
  close(): Promise<void>;
}

export interface Driver {
  readonly type: DbType;
  readonly displayName: string;
  readonly capabilities: Capabilities;
  connect(config: ConnConfigWithSecret, ctx: DriverContext): Promise<Connection>;
}

/* ------------------------------------------------------------------ */
/* 注册表                                                              */
/* ------------------------------------------------------------------ */

export class DriverRegistry {
  private drivers = new Map<DbType, Driver>();

  register(driver: Driver): void {
    this.drivers.set(driver.type, driver);
  }

  get(type: DbType): Driver {
    const d = this.drivers.get(type);
    if (!d) {
      throw new Error(`No driver registered for DbType: ${type}`);
    }
    return d;
  }

  has(type: DbType): boolean {
    return this.drivers.has(type);
  }

  list(): Driver[] {
    return [...this.drivers.values()];
  }
}

export function notImplemented(what: string): AppError {
  return {
    code: 'ERR_INTERNAL',
    message: `${what} 尚未实现`,
    retriable: false,
  };
}
