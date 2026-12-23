import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildWhere, buildCondition, valueLiteral, type FilterCondition } from './where.ts';

const c = (o: Partial<FilterCondition>): FilterCondition => ({
  field: 'id',
  op: '=',
  value: '1',
  ...o,
});

test('单条件：数字不加引号', () => {
  assert.equal(buildWhere([c({ op: '>', value: '10' })], 'mssql'), '[id] > 10');
});

test('单条件：字符串加引号并转义', () => {
  assert.equal(buildWhere([c({ field: 'name', op: '=', value: "it's" })], 'mssql'), "[name] = N'it''s'");
  assert.equal(buildWhere([c({ field: 'name', op: '=', value: 'abc' })], 'mysql'), "`name` = 'abc'");
});

test('LIKE 条件', () => {
  assert.equal(buildWhere([c({ field: 'name', op: 'LIKE', value: 'A%' })], 'mysql'), "`name` LIKE 'A%'");
});

test('IN 逗号分隔', () => {
  assert.equal(
    buildWhere([c({ field: 'status', op: 'IN', value: '1, 2, 3' })], 'mssql'),
    '[status] IN (1, 2, 3)'
  );
  assert.equal(
    buildWhere([c({ field: 'name', op: 'IN', value: 'a, b' })], 'mysql'),
    "`name` IN ('a', 'b')"
  );
});

test('BETWEEN 两值', () => {
  assert.equal(
    buildWhere([c({ op: 'BETWEEN', value: '10', value2: '20' })], 'mssql'),
    '[id] BETWEEN 10 AND 20'
  );
});

test('IS NULL / IS NOT NULL 无值', () => {
  assert.equal(buildWhere([c({ field: 'memo', op: 'IS NULL', value: '' })], 'mssql'), '[memo] IS NULL');
  assert.equal(buildWhere([c({ field: 'memo', op: 'IS NOT NULL' })], 'mysql'), '`memo` IS NOT NULL');
});

test('多条件 AND/OR 连接', () => {
  const sql = buildWhere(
    [
      c({ op: '>', value: '10' }),
      c({ connector: 'AND', field: 'name', op: 'LIKE', value: 'A%' }),
      c({ connector: 'OR', field: 'status', op: '=', value: '9' }),
    ],
    'mssql'
  );
  assert.equal(sql, "[id] > 10 AND [name] LIKE N'A%' OR [status] = 9");
});

test('第二条默认 AND', () => {
  const sql = buildWhere([c({ op: '>', value: '1' }), c({ field: 'age', op: '<', value: '5' })], 'mssql');
  assert.equal(sql, '[id] > 1 AND [age] < 5');
});

test('不完整条件被跳过', () => {
  assert.equal(buildWhere([c({ value: '' }), c({ field: '', op: '=', value: '1' })], 'mssql'), '');
  assert.equal(
    buildWhere([c({ value: '' }), c({ connector: 'AND', field: 'a', op: '=', value: '1' })], 'mssql'),
    '[a] = 1'
  );
});

test('BETWEEN 缺第二值被跳过', () => {
  assert.equal(buildWhere([c({ op: 'BETWEEN', value: '1', value2: '' })], 'mssql'), '');
});

test('valueLiteral 关键字原样', () => {
  assert.equal(valueLiteral('mssql', 'NULL'), 'NULL');
  assert.equal(valueLiteral('mssql', '12.5'), '12.5');
});

test('禁用的条件不参与生成', () => {
  const sql = buildWhere(
    [
      c({ op: '>', value: '1' }),
      c({ connector: 'AND', field: 'age', op: '<', value: '5', enabled: false }),
      c({ connector: 'AND', field: 'name', op: '=', value: 'x' }),
    ],
    'mssql'
  );
  assert.equal(sql, "[id] > 1 AND [name] = N'x'");
});
