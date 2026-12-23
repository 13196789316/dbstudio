import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  diffTable,
  generateDdl,
  generateCreateTable,
  assessRisk,
  isShrink,
  formatType,
  type ColumnDef,
  type TableDef,
} from './ddl.ts';

const ref = { database: 'shop', schema: 'dbo', table: 'users' };

function col(over: Partial<ColumnDef> = {}): ColumnDef {
  return {
    name: 'id',
    type: 'int',
    nullable: false,
    autoIncrement: true,
    ...over,
  };
}

test('diff：无变化返回空', () => {
  const t: TableDef = { columns: [col()], primaryKey: ['id'] };
  assert.deepEqual(diffTable(t, structuredClone(t)), []);
});

test('diff：新增列', () => {
  const before: TableDef = { columns: [col()], primaryKey: ['id'] };
  const after: TableDef = {
    columns: [col(), col({ name: 'email', type: 'nvarchar', length: 200, nullable: true, autoIncrement: false })],
    primaryKey: ['id'],
  };
  const ops = diffTable(before, after);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'addColumn');
});

test('diff：删除列', () => {
  const before: TableDef = {
    columns: [col(), col({ name: 'tmp', type: 'int', autoIncrement: false })],
    primaryKey: ['id'],
  };
  const after: TableDef = { columns: [col()], primaryKey: ['id'] };
  const ops = diffTable(before, after);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'dropColumn');
});

test('diff：改类型', () => {
  const before: TableDef = {
    columns: [col({ name: 'name', type: 'nvarchar', length: 50, nullable: true, autoIncrement: false })],
    primaryKey: [],
  };
  const after: TableDef = {
    columns: [col({ name: 'name', type: 'nvarchar', length: 100, nullable: true, autoIncrement: false })],
    primaryKey: [],
  };
  const ops = diffTable(before, after);
  assert.equal(ops[0].kind, 'alterColumn');
});

test('diff：改名走 renameColumn 而非 drop+add', () => {
  const before: TableDef = {
    columns: [col({ name: 'phone', type: 'nvarchar', length: 50, nullable: true, autoIncrement: false })],
    primaryKey: [],
  };
  const after: TableDef = {
    columns: [col({ name: 'mobile', type: 'nvarchar', length: 50, nullable: true, autoIncrement: false, renamedFrom: 'phone' })],
    primaryKey: [],
  };
  const ops = diffTable(before, after);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'renameColumn');
});

test('diff：主键变化', () => {
  const before: TableDef = { columns: [col()], primaryKey: [] };
  const after: TableDef = { columns: [col()], primaryKey: ['id'] };
  const ops = diffTable(before, after);
  assert.equal(ops[0].kind, 'setPrimaryKey');
});

test('风险：删列是危险操作', () => {
  const risk = assessRisk({ kind: 'dropColumn', name: 'x', before: col() });
  assert.ok(risk?.includes('不可撤销'));
});

test('风险：缩小类型是危险操作', () => {
  assert.ok(isShrink(col({ type: 'nvarchar', length: 100 }), col({ type: 'nvarchar', length: 50 })));
  assert.ok(isShrink(col({ type: 'int' }), col({ type: 'smallint' })));
  assert.ok(!isShrink(col({ type: 'nvarchar', length: 50 }), col({ type: 'nvarchar', length: 100 })));
});

test('风险：加非空无默认值列是危险操作', () => {
  const risk = assessRisk({
    kind: 'alterColumn',
    before: col({ name: 'x', type: 'int', nullable: true, autoIncrement: false }),
    after: col({ name: 'x', type: 'int', nullable: false, autoIncrement: false }),
  });
  assert.ok(risk?.includes('非空'));
});

test('MSSQL：ADD COLUMN 语法', () => {
  const stmts = generateDdl(
    [{ kind: 'addColumn', column: col({ name: 'email', type: 'nvarchar', length: 200, nullable: true, autoIncrement: false }) }],
    'mssql',
    ref
  );
  assert.match(stmts[0].sql, /^ALTER TABLE \[shop\]\.\[dbo\]\.\[users\] ADD \[email\] nvarchar\(200\) NULL;$/);
});

test('MSSQL：PK 增删生成约束语句', () => {
  const stmts = generateDdl([{ kind: 'setPrimaryKey', before: [], after: ['id'] }], 'mssql', ref);
  assert.match(stmts[0].sql, /ADD CONSTRAINT \[PK_users\] PRIMARY KEY \(\[id\]\)/);
});

test('MySQL：MODIFY COLUMN 语法', () => {
  const stmts = generateDdl(
    [
      {
        kind: 'alterColumn',
        before: col({ name: 'n', type: 'varchar', length: 50, nullable: true, autoIncrement: false }),
        after: col({ name: 'n', type: 'varchar', length: 80, nullable: true, autoIncrement: false }),
      },
    ],
    'mysql',
    ref
  );
  assert.match(stmts[0].sql, /ALTER TABLE `shop`\.`users` MODIFY COLUMN `n` varchar\(80\) NULL;/);
});

test('MySQL：DROP PRIMARY KEY', () => {
  const stmts = generateDdl([{ kind: 'setPrimaryKey', before: ['id'], after: [] }], 'mysql', ref);
  assert.match(stmts[0].sql, /DROP PRIMARY KEY/);
  assert.ok(stmts[0].danger, '删主键应标危险');
});

test('formatType：decimal 与 varchar', () => {
  assert.equal(formatType('mssql', col({ type: 'decimal', precision: 18, scale: 2 })), 'decimal(18,2)');
  assert.equal(formatType('mssql', col({ type: 'nvarchar', length: 'max' })), 'nvarchar(max)');
  assert.equal(formatType('mysql', col({ type: 'varchar', length: 255 })), 'varchar(255)');
});

test('建表 DDL 含列与主键', () => {
  const stmt = generateCreateTable(
    {
      columns: [
        col({ name: 'id' }),
        col({ name: 'name', type: 'nvarchar', length: 100, nullable: true, autoIncrement: false }),
      ],
      primaryKey: ['id'],
    },
    'mssql',
    ref
  );
  assert.match(stmt.sql, /CREATE TABLE \[shop\]\.\[dbo\]\.\[users\]/);
  assert.match(stmt.sql, /\[id\] int IDENTITY\(1,1\) NOT NULL/);
  assert.match(stmt.sql, /CONSTRAINT \[PK_users\] PRIMARY KEY \(\[id\]\)/);
});
