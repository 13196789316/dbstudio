/**
 * PostgreSQL 驱动（node-postgres）
 *
 * 目标环境：PostgreSQL 9.6+（主链路：连接/浏览/查询/表数据/DDL/注释读取）
 *   numeric 按字符串返回 → 数值不丢精度；时间按原始字符串返回（与 MySQL dateStrings 一致）
 *   取消：pg_cancel_backend(pid)
 */
import type { Capabilities, Connection, Driver, DriverContext } from '@dbstudio/driver-core';
import type { ConnConfigWithSecret, DbType } from '@dbstudio/shared';
import { connectPg } from './connection.ts';

export const pgCapabilities: Capabilities = {
  multipleStatements: true,
  schemas: true,
  streaming: true,
  serverSideCursor: false,
  transaction: true,
  explain: true,
  limitOffset: 'limit',
  identifiersQuote: ['"', '"'],
  caseSensitivity: 'lower',
  ddlTransactional: true,
  cancelStyle: 'request-cancel',
};

export const pgDriver: Driver = {
  type: 'pg' satisfies DbType,
  displayName: 'PostgreSQL',
  capabilities: pgCapabilities,
  connect(config: ConnConfigWithSecret, ctx: DriverContext): Promise<Connection> {
    return connectPg(config.id, config, ctx);
  },
};

export { connectPg, PgConnection } from './connection.ts';
