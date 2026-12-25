import { z } from 'zod';

export const DbTypeSchema = z.enum(['mysql', 'mariadb', 'mssql', 'pg']);
export type DbType = z.infer<typeof DbTypeSchema>;

export const SslConfigSchema = z.object({
  mode: z.enum(['disable', 'prefer', 'require', 'verify-full']),
  caPath: z.string().optional(),
  certPath: z.string().optional(),
  keyPath: z.string().optional(),
});
export type SslConfig = z.infer<typeof SslConfigSchema>;

export const SshTunnelConfigSchema = z.object({
  host: z.string(),
  port: z.number().int().positive().default(22),
  user: z.string(),
  authType: z.enum(['password', 'privateKey', 'agent']),
  privateKeyPath: z.string().optional(),
});
export type SshTunnelConfig = z.infer<typeof SshTunnelConfigSchema>;

export const ConnConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  color: z.string().optional(),
  groupId: z.string().optional(),
  type: DbTypeSchema,
  host: z.string().optional(),
  port: z.number().int().positive().optional(),
  user: z.string().optional(),
  database: z.string().optional(),
  ssl: SslConfigSchema.optional(),
  ssh: SshTunnelConfigSchema.optional(),
  options: z.record(z.string()).optional(),
  pool: z.object({ min: z.number().int().min(0), max: z.number().int().min(1) }).optional(),
  dedicatedWorker: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  /** 是否已设置密码（渲染进程只知道布尔值，不接触明文） */
  hasSecret: z.boolean().optional(),
});
export type ConnConfig = z.infer<typeof ConnConfigSchema>;

/** 连接配置 + 一次性传入的凭据（只在建连瞬间存在于内存） */
export interface ConnConfigWithSecret extends ConnConfig {
  password?: string;
}

export interface ServerInfo {
  version: string;
  productVersion?: string;
  edition?: string;
  /** SQL Server 当前库兼容级别（90 / 100 / 110 …） */
  compatibilityLevel?: number;
  databaseName?: string;
  latencyMs: number;
  raw?: string;
}

export interface DatabaseInfo {
  name: string;
  comment?: string;
  /** SQL Server: compatibility_level */
  compatibilityLevel?: number;
}

export interface SchemaInfo {
  name: string;
  comment?: string;
}

export type ObjectKind = 'table' | 'view' | 'function' | 'procedure' | 'index' | 'trigger' | 'sequence';

export interface DbObject {
  name: string;
  schema: string;
  kind: ObjectKind;
  comment?: string;
  rowCountEstimate?: number;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  rawType?: string;
  nullable: boolean;
  defaultValue?: string | null;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  precision?: number;
  scale?: number;
  comment?: string;
  position: number;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  type?: string;
}

export interface TableDetail {
  schema: string;
  table: string;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  comment?: string;
  engine?: string;
  charset?: string;
}

/* ---------------- ER 图（P2） ---------------- */

export interface ForeignKeyInfo {
  name: string;
  /** 外键所在表 */
  fromSchema?: string;
  fromTable: string;
  fromColumns: string[];
  /** 被引用表（主键/唯一键一侧） */
  toSchema?: string;
  toTable: string;
  toColumns: string[];
}

export interface ErTable {
  name: string;
  schema?: string;
  columns: { name: string; type: string; pk: boolean }[];
}

export interface ErGraph {
  database: string;
  tables: ErTable[];
  relations: ForeignKeyInfo[];
  /** 因数量上限被省略的表数 */
  omitted: number;
}

export function defaultPort(type: DbType): number {
  switch (type) {
    case 'mssql':
      return 1433;
    case 'mysql':
    case 'mariadb':
      return 3306;
    case 'pg':
      return 5432;
  }
}

export function displayDbType(type: DbType): string {
  switch (type) {
    case 'mssql':
      return 'SQL Server';
    case 'mysql':
      return 'MySQL';
    case 'mariadb':
      return 'MariaDB';
    case 'pg':
      return 'PostgreSQL';
  }
}
