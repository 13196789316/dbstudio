import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseShowplanXml, explainRowsToTree } from './plan.ts';

const SAMPLE = `<?xml version="1.0"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.1" Build="10.50.6000.34">
 <BatchSequence><Batch><Statements>
  <StmtSimple StatementText="SELECT TOP 5 * FROM master.dbo.sysobjects ORDER BY name">
   <QueryPlan DegreeOfParallelism="1">
    <RelOp NodeId="1" PhysicalOp="Sort" LogicalOp="Sort" EstimateRows="5" EstimatedTotalSubtreeCost="0.013">
     <OutputList />
     <RelOp NodeId="2" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="80" EstimatedTotalSubtreeCost="0.011">
      <OutputList />
      <Object Database="master" Schema="dbo" Table="sysobjects" Index="PK_xtsys_objects" />
      <IndexScan />
     </RelOp>
    </RelOp>
   </QueryPlan>
  </StmtSimple>
 </Statements></Batch></BatchSequence>
</ShowPlanXML>`;

test('ShowplanXML：解析出 RelOp 树', () => {
  const nodes = parseShowplanXml(SAMPLE);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].label, 'Sort');
  assert.equal(nodes[0].children.length, 1);
  assert.equal(nodes[0].children[0].label, 'Clustered Index Scan');
});

test('ShowplanXML：对象与索引进入 detail', () => {
  const nodes = parseShowplanXml(SAMPLE);
  const scan = nodes[0].children[0];
  assert.match(scan.detail ?? '', /dbo\.sysobjects/);
  assert.match(scan.detail ?? '', /PK_xtsys_objects/);
});

test('ShowplanXML：成本条按子树成本归一化', () => {
  const nodes = parseShowplanXml(SAMPLE);
  assert.ok((nodes[0].cost ?? 0) > 0.99, '根节点成本占比应接近 1');
  const child = nodes[0].children[0];
  assert.ok((child.cost ?? 0) > 0.5 && (child.cost ?? 0) < 1);
});

test('ShowplanXML：告警节点被标出', () => {
  const xml = SAMPLE.replace(
    '<OutputList />',
    '<OutputList /><Warnings><NoJoinPredicate /></Warnings>'
  );
  const nodes = parseShowplanXml(xml);
  assert.ok(nodes[0].warning, '应识别告警');
});

test('MySQL EXPLAIN 行转节点', () => {
  const nodes = explainRowsToTree([
    {
      id: 1,
      select_type: 'SIMPLE',
      table: 'users',
      type: 'ref',
      key: 'idx_email',
      rows: 10,
      filtered: 100,
      Extra: 'Using filesort',
    },
  ]);
  assert.equal(nodes[0].label, 'SIMPLE');
  assert.match(nodes[0].detail ?? '', /users/);
  assert.match(nodes[0].warning ?? '', /filesort/);
});

test('无 RelOp 时返回空数组', () => {
  assert.deepEqual(parseShowplanXml('<ShowPlanXML></ShowPlanXML>'), []);
});
