import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseType,
  mapTypeToDialect,
  buildCreateTableSql,
  buildBatchInsertSql,
  buildIdentityInsertSql,
  type TransferColumn,
} from './transfer.ts';

function col(over: Partial<TransferColumn> = {}): TransferColumn {
  return {
    name: 'c',
    rawType: 'int',
    dataType: 'int',
    nullable: true,
    isPrimaryKey: false,
    isAutoIncrement: false,
    ...over,
  };
}

test('parseType 解析长度与精度', () => {
  assert.deepEqual(parseType('nvarchar(255)'), { base: 'nvarchar', length: 255, precision: 255, scale: undefined });
  assert.deepEqual(parseType('decimal(18,2)'), { base: 'decimal', length: 18, precision: 18, scale: 2 });
  assert.equal(parseType('datetime2').base, 'datetime2');
});

test('MSSQL → MySQL：字符串与数值', () => {
  assert.equal(mapTypeToDialect(col({ rawType: 'nvarchar(255)' }), 'mysql'), 'varchar(255)');
  assert.equal(mapTypeToDialect(col({ rawType: 'nvarchar(max)' }), 'mysql'), 'longtext');
  assert.equal(mapTypeToDialect(col({ rawType: 'decimal(18,2)' }), 'mysql'), 'decimal(18,2)');
  assert.equal(mapTypeToDialect(col({ rawType: 'uniqueidentifier' }), 'mysql'), 'char(36)');
  assert.equal(mapTypeToDialect(col({ rawType: 'datetime2' }), 'mysql'), 'datetime');
  assert.equal(mapTypeToDialect(col({ rawType: 'varbinary(max)' }), 'mysql'), 'longblob');
});

test('MSSQL → MySQL：bit 与 money', () => {
  assert.equal(mapTypeToDialect(col({ rawType: 'bit' }), 'mysql'), 'tinyint(1)');
  assert.equal(mapTypeToDialect(col({ rawType: 'money' }), 'mysql'), 'decimal(19,4)');
});

test('MySQL → MSSQL：文本统一为 nvarchar(max)', () => {
  assert.equal(mapTypeToDialect(col({ rawType: 'longtext' }), 'mssql'), 'nvarchar(max)');
  assert.equal(mapTypeToDialect(col({ rawType: 'json' }), 'mssql'), 'nvarchar(max)');
  assert.equal(mapTypeToDialect(col({ rawType: 'blob' }), 'mssql'), 'varbinary(max)');
});

test('MySQL → MSSQL：varchar 保留长度，超长转 max', () => {
  assert.equal(mapTypeToDialect(col({ rawType: 'varchar(100)' }), 'mssql'), 'nvarchar(100)');
  assert.equal(mapTypeToDialect(col({ rawType: 'varchar(8000)' }), 'mssql'), 'nvarchar(max)');
});

test('MySQL tinyint(1) → MSSQL bit', () => {
  assert.equal(mapTypeToDialect(col({ rawType: 'tinyint(1)', dataType: 'tinyint' }), 'mssql'), 'bit');
  assert.equal(mapTypeToDialect(col({ rawType: 'tinyint(4)', dataType: 'tinyint' }), 'mssql'), 'tinyint');
});

test('建表 DDL 含主键与可空', () => {
  const sql = buildCreateTableSql(
    [
      col({ name: 'id', rawType: 'int', isPrimaryKey: true, nullable: false, isAutoIncrement: true }),
      col({ name: 'name', rawType: 'nvarchar(100)' }),
    ],
    'mysql',
    { database: 'shop', table: 'users' }
  );
  assert.match(sql, /CREATE TABLE `shop`\.`users`/);
  assert.match(sql, /`id` int AUTO_INCREMENT NOT NULL/);
  assert.match(sql, /`name` varchar\(100\) NULL/);
  assert.match(sql, /PRIMARY KEY \(`id`\)/);
});

test('建表 DDL（MSSQL）主键约束命名', () => {
  const sql = buildCreateTableSql(
    [col({ name: 'id', isPrimaryKey: true, nullable: false })],
    'mssql',
    { database: 'shop', schema: 'dbo', table: 'users' }
  );
  assert.match(sql, /CONSTRAINT \[PK_users\] PRIMARY KEY \(\[id\]\)/);
});

test('批量插入生成多值 INSERT', () => {
  const sql = buildBatchInsertSql(
    ['id', 'name'],
    [
      [1, 'a'],
      [2, null],
    ],
    'mssql',
    { database: 'shop', schema: 'dbo', table: 'users' }
  );
  assert.match(sql, /INSERT INTO \[shop\]\.\[dbo\]\.\[users\] \(\[id\], \[name\]\)/);
  assert.match(sql, /\(1, N'a'\)/);
  assert.match(sql, /\(2, NULL\)/);
});

test('字符串转义', () => {
  const sql = buildBatchInsertSql(['n'], [["it's"]], 'mssql', { database: 'd', schema: 'dbo', table: 't' });
  assert.match(sql, /N'it''s'/);
});

test('IDENTITY_INSERT 开关', () => {
  assert.equal(
    buildIdentityInsertSql({ database: 'shop', schema: 'dbo', table: 'users' }, true),
    'SET IDENTITY_INSERT [shop].[dbo].[users] ON;'
  );
  assert.match(buildIdentityInsertSql({ database: 'shop', schema: 'dbo', table: 'users' }, false), /OFF;/);
});
