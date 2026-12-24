/**
 * buildTableSelect：排序 / 筛选 / 精度规避的 SQL 生成
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTableSelect, type TableRef, type SortSpec } from './changes.ts';
import type { ColumnInfo } from '@dbstudio/shared';

const t: TableRef = { database: 'db1', schema: 'dbo', table: 'users' };

const cols: ColumnInfo[] = [
  { name: 'id', dataType: 'int', nullable: false, isPrimaryKey: true, isAutoIncrement: true, position: 1 },
  { name: 'name', dataType: 'nvarchar', nullable: true, isPrimaryKey: false, isAutoIncrement: false, position: 2 },
  { name: 'amt', dataType: 'decimal', nullable: true, isPrimaryKey: false, isAutoIncrement: false, precision: 18, position: 3 },
];

test('缺省排序：主键升序', () => {
  const sql = buildTableSelect('mssql', t, cols);
  assert.match(sql, /ORDER BY \[id\] ASC$/);
});

test('多级排序：引号转义 + 方向', () => {
  const sorts: SortSpec[] = [
    { field: 'amt', dir: 'desc' },
    { field: 'name', dir: 'asc' },
  ];
  const sql = buildTableSelect('mssql', t, cols, sorts);
  assert.match(sql, /ORDER BY \[amt\] DESC, \[name\] ASC$/);
});

test('MySQL 方言用反引号', () => {
  const sql = buildTableSelect('mysql', t, cols, [{ field: 'name', dir: 'desc' }]);
  assert.match(sql, /ORDER BY `name` DESC$/);
});

test('字段名含引号字符时转义（防注入）', () => {
  const sql = buildTableSelect('mssql', t, cols, [{ field: 'a]b', dir: 'asc' }]);
  assert.match(sql, /ORDER BY \[a\]\]b\] ASC$/);
});

test('筛选 + 排序共存', () => {
  const sql = buildTableSelect(
    'mssql',
    t,
    cols,
    [{ field: 'name', dir: 'desc' }],
    "name = N'x'"
  );
  assert.match(sql, /WHERE name = N'x' ORDER BY \[name\] DESC$/);
});

test('decimal(p>15) 精度规避仍在列清单', () => {
  const sql = buildTableSelect('mssql', t, cols, [{ field: 'id', dir: 'asc' }]);
  assert.match(sql, /CONVERT\(nvarchar\(100\), \[amt\]\) AS \[amt\]/);
});
