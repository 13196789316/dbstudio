/**
 * SQL Server 驱动（tedious）
 *
 * 目标环境（spec §0/§4）：
 *   引擎下限 SQL Server 2008 R2（10.50），方言基线 compat 90
 *   tedious 配置：encrypt:false + tdsVersion:'7_3'
 *   取消：request.cancel()
 */
import type { Capabilities, Connection, Driver, DriverContext } from '@dbstudio/driver-core';
import type { ConnConfigWithSecret, DbType, ServerInfo } from '@dbstudio/shared';
import { connectMssql } from './connection.ts';

export const mssqlCapabilities: Capabilities = {
  multipleStatements: false,
  schemas: true,
  streaming: true,
  serverSideCursor: true,
  transaction: true,
  explain: true,
  // 内部再按 compatibility_level 三分支（spec §4.2）
  limitOffset: 'row-number',
  identifiersQuote: ['[', ']'],
  caseSensitivity: 'mixed',
  ddlTransactional: true,
  cancelStyle: 'request-cancel',
};

export const mssqlDriver: Driver = {
  type: 'mssql' satisfies DbType,
  displayName: 'SQL Server',
  capabilities: mssqlCapabilities,
  connect(config: ConnConfigWithSecret, ctx: DriverContext): Promise<Connection> {
    return connectMssql(config.id, config, ctx);
  },
};

export function describeServerInfo(raw: {
  version: string;
  productVersion?: string;
  edition?: string;
  compatibilityLevel?: number;
  databaseName?: string;
  latencyMs: number;
}): ServerInfo {
  return {
    version: raw.version,
    productVersion: raw.productVersion,
    edition: raw.edition,
    compatibilityLevel: raw.compatibilityLevel,
    databaseName: raw.databaseName,
    latencyMs: raw.latencyMs,
    raw: raw.version,
  };
}

export { connectMssql, MssqlConnection } from './connection.ts';
export * from './dialect.ts';
