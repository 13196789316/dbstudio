import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSingleTable } from './split.ts';

test('单表：非限定名', () => {
  assert.deepEqual(detectSingleTable('SELECT id, name FROM users', 'mssql'), { table: 'users' });
});

test('单表：MSSQL 三段名 + TOP + WHERE/ORDER', () => {
  const r = detectSingleTable(
    'SELECT TOP (100) * FROM [shop].[dbo].[orders] WHERE id > 1 ORDER BY id',
    'mssql'
  );
  assert.deepEqual(r, { database: 'shop', schema: 'dbo', table: 'orders' });
});

test('单表：别名不吞 WHERE', () => {
  assert.deepEqual(
    detectSingleTable('SELECT u.id FROM users u WHERE u.id = 1', 'mssql'),
    { table: 'users' }
  );
});

test('MySQL 两段名 → database.table', () => {
  assert.deepEqual(detectSingleTable('SELECT * FROM shop.orders LIMIT 10', 'mysql'), {
    database: 'shop',
    table: 'orders',
  });
});

test('PG 两段名 → schema.table', () => {
  assert.deepEqual(detectSingleTable('SELECT * FROM public.orders', 'pg'), {
    schema: 'public',
    table: 'orders',
  });
});

test('拒绝：JOIN / UNION / GROUP BY / FROM子查询 / 多表 / 函数列', () => {
  assert.equal(detectSingleTable('SELECT * FROM a JOIN b ON a.id=b.id', 'mssql'), null);
  assert.equal(detectSingleTable('SELECT id FROM a UNION SELECT id FROM b', 'mssql'), null);
  assert.equal(detectSingleTable('SELECT id, COUNT(*) FROM t GROUP BY id', 'mssql'), null);
  assert.equal(detectSingleTable('SELECT * FROM (SELECT id FROM t) x', 'mssql'), null);
  assert.equal(detectSingleTable('SELECT * FROM a, b', 'mssql'), null);
  assert.equal(detectSingleTable('SELECT MAX(id) AS m FROM t', 'mssql'), null);
  assert.equal(detectSingleTable('UPDATE t SET a=1', 'mssql'), null);
});

test('WHERE 子查询不影响写回（行仍是真实表行）', () => {
  const r = detectSingleTable('SELECT id FROM t WHERE id IN (SELECT x FROM y)', 'mssql');
  assert.deepEqual(r, { table: 't' });
});

test('top (n) 括号例外', () => {
  assert.deepEqual(detectSingleTable('SELECT TOP (50) * FROM t', 'mssql'), { table: 't' });
});
