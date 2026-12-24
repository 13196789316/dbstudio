import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractTopLevelOrderBy, splitBatches, splitStatements } from './split.ts';
import { planMssqlPaging, planMysqlPaging } from './paginate.ts';

test('splitStatements 按顶层分号拆分，忽略字符串内的分号', () => {
  const parts = splitStatements("SELECT 'a;b'; SELECT 2;");
  assert.equal(parts.length, 2);
  assert.match(parts[0], /SELECT 'a;b'/);
});

test('splitBatches 按 GO 拆批', () => {
  const parts = splitBatches('SELECT 1\nGO\nSELECT 2\nGO\nSELECT 3');
  assert.equal(parts.length, 3);
});

test('extractTopLevelOrderBy 提取并剥离顶层排序', () => {
  const { body, orderBy } = extractTopLevelOrderBy('SELECT * FROM t WHERE x > 1 ORDER BY a, b DESC');
  assert.equal(orderBy, 'a, b DESC');
  assert.equal(body, 'SELECT * FROM t WHERE x > 1');
});

test('extractTopLevelOrderBy 忽略子查询里的 ORDER BY', () => {
  const { body, orderBy } = extractTopLevelOrderBy(
    'SELECT * FROM (SELECT 1 AS a ORDER BY a) t'
  );
  assert.equal(orderBy, null);
  assert.match(body, /ORDER BY a/);
});

test('MSSQL compat 110 用 OFFSET FETCH', () => {
  const plan = planMssqlPaging('SELECT * FROM t ORDER BY id', 110, { limit: 10, offset: 20 });
  assert.equal(plan.strategy, 'offset-fetch');
  assert.match(plan.sql, /OFFSET \? ROWS FETCH NEXT \? ROWS ONLY/);
  assert.equal(plan.unstableOrder, false);
  assert.deepEqual(plan.params, [20, 10]);
});

test('MSSQL compat 90 用 ROW_NUMBER（基线分支）', () => {
  const plan = planMssqlPaging('SELECT * FROM t ORDER BY id', 90, { limit: 10, offset: 20 });
  assert.equal(plan.strategy, 'row-number');
  assert.match(plan.sql, /ROW_NUMBER\(\) OVER \(ORDER BY id\)/);
  assert.match(plan.sql, /__rn > \? AND __rn <= \?/);
  assert.deepEqual(plan.params, [20, 30]);
});

test('MSSQL compat 80 降级流式', () => {
  const plan = planMssqlPaging('SELECT * FROM t', 80, { limit: 10, offset: 0 });
  assert.equal(plan.strategy, 'stream-all');
  assert.ok(plan.note?.includes('兼容级别 80'));
});

test('MSSQL 无 ORDER BY 标记 unstableOrder 并用 (SELECT NULL)', () => {
  const plan = planMssqlPaging('SELECT * FROM t', 100, { limit: 5, offset: 0 });
  assert.equal(plan.unstableOrder, true);
  assert.match(plan.sql, /\(SELECT NULL\)/);
});

test('MSSQL 多语句退化为流式', () => {
  const plan = planMssqlPaging('SELECT 1; SELECT 2', 110, { limit: 5, offset: 0 });
  assert.equal(plan.strategy, 'stream-all');
});

test('MySQL 分支用 LIMIT/OFFSET', () => {
  const plan = planMysqlPaging('SELECT * FROM t ORDER BY id', { limit: 10, offset: 20 });
  assert.equal(plan.strategy, 'limit-offset');
  assert.match(plan.sql, /LIMIT \? OFFSET \?/);
  assert.deepEqual(plan.params, [10, 20]);
});

test('MySQL ORDER BY 提到外层（派生表内不保留排序）', () => {
  const plan = planMysqlPaging('SELECT * FROM t ORDER BY id DESC', { limit: 10, offset: 0 });
  // 内层不带 ORDER BY
  const inner = plan.sql.slice(plan.sql.indexOf('(') + 1, plan.sql.indexOf(') AS _t'));
  assert.ok(!/ORDER BY/i.test(inner), `inner should not contain ORDER BY: ${inner}`);
  // 外层保留
  assert.match(plan.sql, /\) AS _t\nORDER BY id DESC LIMIT \? OFFSET \?/);
  assert.equal(plan.unstableOrder, false);
});

test('MySQL 无 ORDER BY 时标记不稳定', () => {
  const plan = planMysqlPaging('SELECT * FROM t', { limit: 10, offset: 0 });
  assert.equal(plan.unstableOrder, true);
  assert.ok(plan.note);
});
