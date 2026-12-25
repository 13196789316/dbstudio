import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  diffTable,
  generateDdl,
  generateCreateTable,
  planAlterDefinition,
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
  const stmts = generateCreateTable(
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
  const stmt = stmts[0];
  assert.match(stmt.sql, /CREATE TABLE \[shop\]\.\[dbo\]\.\[users\]/);
  assert.match(stmt.sql, /\[id\] int IDENTITY\(1,1\) NOT NULL/);
  assert.match(stmt.sql, /CONSTRAINT \[PK_users\] PRIMARY KEY \(\[id\]\)/);
});

test('建表注释：MSSQL 扩展属性 / MySQL 内联', () => {
  const def = {
    columns: [col({ name: 'id', comment: '主键' })],
    primaryKey: ['id'],
    comment: '用户表',
  };
  const ms = generateCreateTable(def, 'mssql', ref);
  assert.equal(ms.length, 3); // CREATE + 表注释 + 列注释
  assert.match(ms[1].sql, /sp_addextendedproperty .*@level1name=N'users'/);
  assert.match(ms[1].sql, /@value=N'用户表'/);
  assert.match(ms[2].sql, /@level2name=N'id'/);
  assert.match(ms[2].sql, /@value=N'主键'/);

  const my = generateCreateTable(def, 'mysql', ref);
  assert.equal(my.length, 1);
  assert.match(my[0].sql, /COMMENT '主键'/);
  assert.match(my[0].sql, /\) COMMENT='用户表';/);
});

test('注释变更 diff → setTableComment / setColumnComment', () => {
  const before = { columns: [col({ name: 'id' })], primaryKey: ['id'] };
  const after = {
    columns: [col({ name: 'id', comment: '编号' })],
    primaryKey: ['id'],
    comment: '新表',
  };
  const ops = diffTable(before, after);
  const kinds = ops.map((o) => o.kind);
  assert.ok(kinds.includes('setTableComment'), JSON.stringify(kinds));
  assert.ok(kinds.includes('setColumnComment'), JSON.stringify(kinds));
});

test('注释变更生成 SQL：MSSQL sp_* / MySQL ALTER', () => {
  const before = { columns: [col({ name: 'id', type: 'int', nullable: false })], primaryKey: ['id'] };
  const after = {
    columns: [col({ name: 'id', type: 'int', nullable: false, comment: '编号' })],
    primaryKey: ['id'],
    comment: '主数据',
  };
  const ops = diffTable(before, after);

  const ms = generateDdl(ops, 'mssql', ref);
  assert.ok(ms.some((s) => /sp_updateextendedproperty|sp_addextendedproperty/.test(s.sql) && /主数据/.test(s.sql)), JSON.stringify(ms));
  assert.ok(ms.some((s) => /@level2name=N'id'/.test(s.sql)), JSON.stringify(ms));

  const my = generateDdl(ops, 'mysql', ref);
  assert.ok(my.some((s) => /ALTER TABLE .* COMMENT='主数据'/.test(s.sql)), JSON.stringify(my));
  assert.ok(my.some((s) => /MODIFY COLUMN `id`.*COMMENT '编号'/.test(s.sql)), JSON.stringify(my));
});

test('MySQL 列类型与注释同改：只 MODIFY 一次', () => {
  const before = { columns: [col({ name: 'c1', type: 'varchar', length: 50, nullable: true })], primaryKey: [] };
  const after = {
    columns: [col({ name: 'c1', type: 'varchar', length: 100, nullable: true, comment: '备注' })],
    primaryKey: [],
  };
  const ops = diffTable(before, after);
  const my = generateDdl(ops, 'mysql', ref);
  const modifyCount = my.filter((s) => /MODIFY COLUMN/.test(s.sql)).length;
  assert.equal(modifyCount, 1, JSON.stringify(my));
  assert.match(my[0].sql, /varchar\(100\)/);
  assert.match(my[0].sql, /COMMENT '备注'/);
});

test('planAlterDefinition：MSSQL CREATE → ALTER', () => {
  const p = planAlterDefinition('CREATE PROC [dbo].[p1] AS\nBEGIN\n  SELECT 1;\nEND', 'mssql', ref);
  assert.equal(p.statements.length, 1);
  assert.match(p.statements[0], /^ALTER PROC/i);
  assert.equal(p.danger, undefined);
});

test('planAlterDefinition：MSSQL 非 CREATE 开头标记危险', () => {
  const p = planAlterDefinition('ALTER PROC [dbo].[p1] AS BEGIN SELECT 1 END', 'mssql', ref);
  assert.ok(p.danger);
});

test('planAlterDefinition：MySQL 视图 CREATE OR REPLACE（含 ALGORITHM 头）', () => {
  const sql =
    'CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `v1` AS select 1';
  const p = planAlterDefinition(sql, 'mysql', ref);
  assert.equal(p.statements.length, 1);
  assert.match(p.statements[0], /^CREATE OR REPLACE ALGORITHM/);
});

test('planAlterDefinition：MySQL 存储过程 DROP+CREATE 两步', () => {
  const p = planAlterDefinition('CREATE PROCEDURE `p1`()\nBEGIN\n  SELECT 1;\nEND', 'mysql', ref);
  assert.equal(p.statements.length, 2);
  assert.match(p.statements[0], /^DROP PROCEDURE IF EXISTS /);
  assert.ok(p.danger);
});

test('planAlterDefinition：MySQL 函数识别', () => {
  const p = planAlterDefinition('CREATE FUNCTION `f1`(x INT) RETURNS INT BEGIN RETURN x; END', 'mysql', ref);
  assert.match(p.statements[0], /^DROP FUNCTION IF EXISTS /);
});

test('planAlterDefinition：前导注释的 CREATE 也能转 ALTER', () => {
  const sql = '/* 用法: exec p1 */\nCREATE PROC [dbo].[p1] AS BEGIN SELECT 1 END';
  const p = planAlterDefinition(sql, 'mssql', ref);
  assert.equal(p.danger, undefined);
  assert.match(p.statements[0], /^\/\* 用法: exec p1 \*\/\nALTER PROC/i);
});

test('planAlterDefinition：注释开头但无 CREATE 仍标危险', () => {
  const p = planAlterDefinition('/* just a comment */\nSELECT 1', 'mssql', ref);
  assert.ok(p.danger);
});

test('planAlterDefinition：PG CREATE → CREATE OR REPLACE', () => {
  const p = planAlterDefinition('CREATE VIEW public.v1 AS SELECT 1', 'pg', ref);
  assert.match(p.statements[0], /^CREATE OR REPLACE VIEW/);
});

test('planAlterDefinition：PG 已带 OR REPLACE 不叠加', () => {
  const p = planAlterDefinition('CREATE OR REPLACE FUNCTION public.f1() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql', 'pg', ref);
  assert.match(p.statements[0], /^CREATE OR REPLACE FUNCTION/);
  assert.equal(p.danger, undefined);
});

test('索引 diff：新增/删除普通索引，主键索引不动', () => {
  const before: TableDef = {
    columns: [col()],
    primaryKey: ['id'],
    indexes: [
      { name: 'PK_users', columns: ['id'], unique: true, primary: true },
      { name: 'ix_old', columns: ['name'], unique: false, primary: false },
    ],
  };
  const after: TableDef = {
    columns: [col()],
    primaryKey: ['id'],
    indexes: [
      { name: 'PK_users', columns: ['id'], unique: true, primary: true },
      { name: 'ix_new', columns: ['a', 'b'], unique: true, primary: false },
    ],
  };
  const ops = diffTable(before, after).map((o) => o.kind);
  assert.ok(ops.includes('addIndex'), JSON.stringify(ops));
  assert.ok(ops.includes('dropIndex'), JSON.stringify(ops));
  assert.ok(!ops.includes('setPrimaryKey'), 'PK 索引不应触发主键变更');
});

test('索引 DDL：三方言语法', () => {
  const ix = { name: 'ix_a', columns: ['a', 'b'], unique: true, primary: false };
  const ms = generateDdl([{ kind: 'addIndex', index: ix }], 'mssql', ref);
  assert.match(ms[0].sql, /CREATE UNIQUE INDEX \[ix_a\] ON \[shop\]\.\[dbo\]\.\[users\] \(\[a\], \[b\]\)/);
  const msDrop = generateDdl([{ kind: 'dropIndex', name: 'ix_a', index: ix }], 'mssql', ref);
  assert.match(msDrop[0].sql, /DROP INDEX \[ix_a\] ON \[shop\]/);
  const my = generateDdl([{ kind: 'addIndex', index: ix }], 'mysql', ref);
  assert.match(my[0].sql, /CREATE UNIQUE INDEX `ix_a` ON `shop`\.`users`/);
  const pg = generateDdl([{ kind: 'dropIndex', name: 'ix_a', index: ix }], 'pg', ref);
  assert.match(pg[0].sql, /DROP INDEX "dbo"\."ix_a";/);
});
