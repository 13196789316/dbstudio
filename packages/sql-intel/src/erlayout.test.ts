import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutErGraph, estimateTableHeight, type ErEdge } from './erlayout.ts';

const h = () => 100;

test('空输入返回空', () => {
  const r = layoutErGraph([], [], h);
  assert.deepEqual(r.positions, {});
});

test('单表居中于原点', () => {
  const r = layoutErGraph(['a'], [], h);
  assert.equal(r.positions['a'].x, 0);
  assert.equal(r.positions['a'].y, 0);
});

test('FK 分层：被引用表在上层', () => {
  // b.a_id → a.id（b 引用 a）
  const edges: ErEdge[] = [{ from: 'b', to: 'a' }];
  const r = layoutErGraph(['a', 'b'], edges, h);
  assert.ok(r.layers['a'] < r.layers['b'], '被引用表 a 应在更上层');
  assert.ok(r.positions['b'].x > r.positions['a'].x, '引用表在右侧（层号大）');
});

test('链式 FK 走最长路径', () => {
  // c → b → a
  const edges: ErEdge[] = [
    { from: 'b', to: 'a' },
    { from: 'c', to: 'b' },
  ];
  const r = layoutErGraph(['a', 'b', 'c'], edges, h);
  assert.equal(r.layers['a'], 0);
  assert.equal(r.layers['b'], 1);
  assert.equal(r.layers['c'], 2);
});

test('外键环不死循环', () => {
  const edges: ErEdge[] = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'a' },
  ];
  const r = layoutErGraph(['a', 'b'], edges, h);
  assert.ok(Number.isFinite(r.positions['a'].x));
  assert.ok(Number.isFinite(r.positions['b'].x));
});

test('不连通的表分成多个分量，横向排布', () => {
  const edges: ErEdge[] = [{ from: 'b', to: 'a' }];
  const r = layoutErGraph(['a', 'b', 'lonely'], edges, h);
  // lonely 应在独立的一列组，不与 a/b 重叠
  assert.notEqual(r.positions['lonely'].x, r.positions['a'].x);
  assert.ok(
    Object.values(r.positions).length === 3,
    '三个表都有位置'
  );
});

test('同层节点不重叠', () => {
  // a ← b, a ← c（b、c 同层）
  const edges: ErEdge[] = [
    { from: 'b', to: 'a' },
    { from: 'c', to: 'a' },
  ];
  const r = layoutErGraph(['a', 'b', 'c'], edges, h);
  assert.notEqual(r.positions['b'].y, r.positions['c'].y);
});

test('自环被忽略', () => {
  const r = layoutErGraph(['a'], [{ from: 'a', to: 'a' }], h);
  assert.equal(r.layers['a'], 0);
});

test('高度估算封顶', () => {
  assert.equal(estimateTableHeight(3), 34 + 3 * 19 + 10);
  assert.equal(estimateTableHeight(100), 34 + 12 * 19 + 10);
});
