/**
 * MySQL / MariaDB 驱动（mysql2）
 *
 * 目标环境（spec §5）：MySQL 5.7 / MariaDB 10.3+
 *   bigNumberStrings + decimalNumbers:false → 数值不丢精度
 *   取消：KILL QUERY <threadId>
 */
import type { Capabilities, Connection, Driver, DriverContext } from '@dbstudio/driver-core';
import type { ConnConfigWithSecret, DbType } from '@dbstudio/shared';
import { connectMysql } from './connection.ts';

export const mysqlCapabilities: Capabilities = {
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

export const mysqlDriver: Driver = {
  type: 'mysql' satisfies DbType,
  displayName: 'MySQL',
  capabilities: mysqlCapabilities,
  connect(config: ConnConfigWithSecret, ctx: DriverContext): Promise<Connection> {
    return connectMysql(config.id, config, ctx);
  },
};

export const mariadbDriver: Driver = {
  ...mysqlDriver,
  type: 'mariadb',
  displayName: 'MariaDB',
};

export { connectMysql, MysqlConnection } from './connection.ts';
export * from './dialect.ts';
