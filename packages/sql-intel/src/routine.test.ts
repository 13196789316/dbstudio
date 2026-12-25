import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoutine, buildRoutine, type RoutineSignature } from './routine.ts';

const ref = { database: 'shop', schema: 'dbo' };

test('MSSQL 过程：参数/OUTPUT/默认值解析与重建', () => {
  const sql =
    'CREATE PROC [dbo].[p1]\n  @id int,\n  @name nvarchar(50) = N\'x\',\n  @cnt int = 0 OUTPUT\nAS\nBEGIN\n  SELECT 1;\nEND';
  const def = parseRoutine(sql, 'mssql');
  assert.ok(def);
  assert.equal(def!.name, 'p1');
  assert.equal(def!.kind, 'procedure');
  assert.equal(def!.params.length, 3);
  assert.deepEqual(def!.params.map((p) => [p.name, p.mode, p.type]), [
    ['id', 'IN', 'int'],
    ['name', 'IN', 'nvarchar'],
    ['cnt', 'OUT', 'int'],
  ]);
  assert.equal(def!.params[1].defaultValue, "N'x'");
  assert.equal(def!.params[2].defaultValue, '0');
  assert.match(def!.body, /BEGIN/);

  const built = buildRoutine(def!, 'mssql', ref);
  assert.match(built, /CREATE PROC \[dbo\]\.\[p1\]/);
  assert.match(built, /@name nvarchar\(50\) = N'x'/);
  assert.match(built, /@cnt int = 0 OUTPUT/);
  assert.match(built, /AS\nBEGIN/);
});

test('MSSQL 过程：无参无括号', () => {
  const def = parseRoutine('CREATE PROC p0 AS\nBEGIN\n  SELECT 1;\nEND', 'mssql');
  assert.ok(def);
  assert.equal(def!.params.length, 0);
  const built = buildRoutine(def!, 'mssql', ref);
  assert.match(built, /CREATE PROC \[dbo\]\.\[p0\]\nAS\nBEGIN/);
  assert.ok(!built.includes('()'));
});

test('MSSQL 函数：返回类型与参数', () => {
  const def = parseRoutine(
    'CREATE FUNCTION [dbo].[f1] (@x int, @s nvarchar(20))\nRETURNS nvarchar(40)\nAS\nBEGIN\n  RETURN @s;\nEND',
    'mssql'
  );
  assert.ok(def);
  assert.equal(def!.kind, 'function');
  assert.deepEqual(def!.returnType, { type: 'nvarchar', length: 40, precision: undefined, scale: undefined });
  const built = buildRoutine(def!, 'mssql', ref);
  assert.match(built, /RETURNS nvarchar\(40\)/);
  assert.match(built, /@x int/);
});

test('MySQL 过程：IN/OUT/INOUT', () => {
  const def = parseRoutine(
    'CREATE PROCEDURE `p2` (IN a int, OUT b varchar(20), INOUT c decimal(10,2))\nBEGIN\n  SELECT 1;\nEND',
    'mysql'
  );
  assert.ok(def);
  assert.deepEqual(def!.params.map((p) => p.mode), ['IN', 'OUT', 'INOUT']);
  assert.deepEqual(def!.params[2], { name: 'c', mode: 'INOUT', type: 'decimal', length: undefined, precision: 10, scale: 2 });
  const built = buildRoutine(def!, 'mysql', ref);
  assert.match(built, /CREATE PROCEDURE `shop`\.`p2`/);
  assert.match(built, /IN a int/);
  assert.match(built, /OUT b varchar\(20\)/);
  assert.match(built, /INOUT c decimal\(10,2\)/);
});

test('MySQL 函数：参数无模式关键字 + RETURNS', () => {
  const def = parseRoutine(
    'CREATE FUNCTION `f2` (x INT)\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN x;\nEND',
    'mysql'
  );
  assert.ok(def);
  assert.equal(def!.params[0].mode, 'IN');
  const built = buildRoutine(def!, 'mysql', ref);
  assert.match(built, /CREATE FUNCTION `shop`\.`f2` \(\n  x int\n\)\nRETURNS int/);
});

test('前导注释 + 中文名', () => {
  const def = parseRoutine(
    '/* 用法: exec p */\nCREATE PROC [dbo].[中文_过程] @a int AS BEGIN SELECT @a END',
    'mssql'
  );
  assert.ok(def);
  assert.equal(def!.name, '中文_过程');
});

test('解析失败返回 null（交上层回退 SQL 编辑）', () => {
  assert.equal(parseRoutine('SELECT 1', 'mssql'), null);
  assert.equal(parseRoutine('CREATE PROC p AS', 'mssql'), null); // 空主体
});

test('往返：build → parse 保持一致', () => {
  const def: RoutineSignature = {
    name: 'rt',
    kind: 'procedure',
    params: [
      { name: 'a', mode: 'IN', type: 'int' },
      { name: 'b', mode: 'OUT', type: 'nvarchar', length: 50, defaultValue: "N''" },
    ],
    returnType: null,
    body: 'BEGIN\n  SELECT 1;\nEND',
  };
  const built = buildRoutine(def, 'mssql', ref);
  const again = parseRoutine(built, 'mssql');
  assert.ok(again);
  assert.deepEqual(again!.params.map((p) => [p.name, p.mode, p.type, p.length]), [
    ['a', 'IN', 'int', undefined],
    ['b', 'OUT', 'nvarchar', 50],
  ]);
});

test('MSSQL 表值函数：RETURNS @t TABLE (...) 原文保留', () => {
  const sql = `CREATE FUNCTION [dbo].[tvf1] (@ids nvarchar(max))
RETURNS @Result TABLE (id int, name nvarchar(50))
AS
BEGIN
  INSERT @Result SELECT 1, N'x';
  RETURN;
END`;
  const def = parseRoutine(sql, 'mssql');
  assert.ok(def);
  assert.equal(def!.returnRaw, 'RETURNS @Result TABLE (id int, name nvarchar(50))');
  assert.equal(def!.returnType, null);
  const built = buildRoutine(def!, 'mssql', ref);
  assert.match(built, /RETURNS @Result TABLE \(id int, name nvarchar\(50\)\)\nAS\nBEGIN/);
  const again = parseRoutine(built, 'mssql');
  assert.equal(again!.returnRaw, def!.returnRaw);
});

test('MSSQL 内联表值函数：RETURNS TABLE 走简单分支', () => {
  const def = parseRoutine(
    'CREATE FUNCTION ivf (@x int) RETURNS TABLE AS RETURN (SELECT @x AS v)',
    'mssql'
  );
  assert.ok(def);
  assert.equal(def!.returnType?.type, 'table');
});

test('参数行注释剥离（F_Split 实况）', () => {
  const sql = `CREATE FUNCTION [dbo].[F_Split]
 (
     @SplitString nvarchar(max),  --源字符串
     @Separator nvarchar(10)=' '  --分隔符号，默认为空格
 )
 RETURNS @SplitStringsTable TABLE
 (
     [id] int identity(1,1),
     [value] nvarchar(max)
 )
 AS
 BEGIN
  RETURN;
 END`;
  const def = parseRoutine(sql, 'mssql');
  assert.ok(def, 'parse should succeed');
  assert.equal(def!.params.length, 2);
  assert.equal(def!.params[0].name, 'SplitString');
  assert.equal(def!.params[0].length, 'max');
  assert.equal(def!.params[1].name, 'Separator');
  assert.equal(def!.params[1].defaultValue, "' '");
  assert.match(def!.returnRaw ?? '', /^RETURNS @SplitStringsTable TABLE/);
  assert.match(def!.returnRaw ?? '', /\[id\] int identity\(1,1\)/);
});

test('PG 函数：CREATE OR REPLACE 可解析（参数入网格）', () => {
  const def = parseRoutine(
    'CREATE OR REPLACE FUNCTION public.f_split(x integer, OUT y integer)\nRETURNS integer\nAS $function$\nBEGIN\n  RETURN x;\nEND;\n$function$\n LANGUAGE plpgsql',
    'pg'
  );
  assert.ok(def, 'parse should succeed');
  assert.equal(def!.name, 'f_split');
  assert.equal(def!.params.length, 2);
  assert.equal(def!.params[1].mode, 'OUT');
  assert.match(def!.body, /\$function\$/);
});
