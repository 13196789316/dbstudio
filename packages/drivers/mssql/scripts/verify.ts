/**
 * M1 驱动实测脚本（不入库凭据）
 *
 * 用法：
 *   M1_TARGETS=/tmp/targets.json node scripts/verify.ts
 *
 * targets.json 形如：
 *   [{ "name":"测试2008", "type":"mssql", "host":"...", "port":1433,
 *      "user":"...", "password":"...", "database":"..." }]
 */
import { readFile } from 'node:fs/promises';
import { mssqlDriver } from '../src/index.ts';
import { planMssqlPaging, planMysqlPaging } from '@dbstudio/sql-intel';

interface Target {
  name: string;
  type: 'mssql' | 'mysql';
  host: string;
  port: number;
  user: string;
  password: string;
  database?: string;
}

const ctx = {
  log: (level: string, msg: string, extra?: unknown) => {
    const tail = extra ? ` ${JSON.stringify(extra).slice(0, 200)}` : '';
    console.log(`    [${level}] ${msg}${tail}`);
  },
};

function fmt(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

async function verifyMssql(t: Target): Promise<void> {
  console.log(`\n=== ${t.name} (${t.host}:${t.port}) ===`);
  const conn = await mssqlDriver.connect(
    {
      id: `t-${t.name}`,
      name: t.name,
      type: 'mssql',
      host: t.host,
      port: t.port,
      user: t.user,
      password: t.password,
      database: t.database,
    },
    ctx
  );

  const info = conn.serverInfo;
  console.log(`版本: ${info.version.split('\n')[0]}`);
  console.log(`ProductVersion=${info.productVersion} Edition=${info.edition}`);
  console.log(`兼容级别: ${info.compatibilityLevel}  当前库: ${info.databaseName}  延迟: ${info.latencyMs}ms`);

  // 1. 列库
  const dbs = await conn.listDatabases();
  console.log(`数据库 (${dbs.length}): ${dbs.slice(0, 8).map((d) => `${d.name}[${d.compatibilityLevel}]`).join(', ')}${dbs.length > 8 ? ' …' : ''}`);

  // 2. 挑一个用户库做对象浏览
  const targetDb =
    t.database && dbs.some((d) => d.name === t.database)
      ? t.database
      : dbs.find((d) => !['master', 'tempdb', 'model', 'msdb'].includes(d.name))?.name;
  if (!targetDb) {
    console.log('未找到可用用户库，跳过后续');
    await conn.close();
    return;
  }
  console.log(`-- 对象浏览: ${targetDb}`);
  const tables = await conn.listObjects(targetDb, { kind: 'table' });
  console.log(`   表 (${tables.length}): ${tables.slice(0, 5).map((o) => `${o.schema}.${o.name}`).join(', ')}${tables.length > 5 ? ' …' : ''}`);
  const views = await conn.listObjects(targetDb, { kind: 'view' });
  console.log(`   视图 (${views.length})`);

  if (tables.length > 0) {
    const tbl = tables[0];
    const detail = await conn.describeTable(targetDb, `${tbl.schema}.${tbl.name}`);
    console.log(`   表结构 ${tbl.schema}.${tbl.name}: ${detail.columns.length} 列, ${detail.indexes.length} 索引`);
    console.log(`     列: ${detail.columns.slice(0, 6).map((c) => `${c.name}:${c.rawType}${c.isPrimaryKey ? '(PK)' : ''}`).join(', ')}`);
  }

  // 3. 分页查询（按检测到的 compat 分派）
  const compat = info.compatibilityLevel ?? 100;
  const userSql = `SELECT TOP 50 name, object_id, create_date FROM ${targetDb}.sys.tables`;
  const plan = planMssqlPaging(userSql, compat, { limit: 5, offset: 3 });
  console.log(`-- 分页策略: ${plan.strategy}${plan.unstableOrder ? ' [顺序不稳定]' : ''}`);
  const t0 = Date.now();
  const stream = await conn.query({ sql: plan.sql, params: plan.params }, new AbortController().signal);
  let total = 0;
  for await (const chunk of stream.chunks()) {
    total += chunk.batch.rowCount;
    if (total <= 5) {
      console.log(`   行样例: ${JSON.stringify(chunk.batch.data).slice(0, 180)}`);
    }
  }
  console.log(`   返回 ${total} 行, ${Date.now() - t0}ms`);

  // 4. 精度探针
  const precStream = await conn.query(
    {
      sql: `SELECT CAST(9223372036854775807 AS bigint) AS big,
                   CAST(1234567890123456789.123456789 AS decimal(28,9)) AS dec28,
                   CAST(1.234567890123456 AS float) AS f`,
    },
    new AbortController().signal
  );
  for await (const chunk of precStream.chunks()) {
    console.log(`-- 精度探针: ${JSON.stringify(chunk.batch.data)}`);
    console.log(`   列类型: ${chunk.batch.columns.join(',')} → ${precStream.meta.columns.map((c) => `${c.name}:${c.type}(${c.rawType})`).join(', ')}`);
  }

  // 5. ping
  const lat = await conn.ping();
  console.log(`-- ping: ${lat}ms`);

  await conn.close();
  console.log(`=== ${t.name} OK ===`);
}

const file = process.env.M1_TARGETS;
if (!file) {
  console.error('缺少 M1_TARGETS 环境变量（指向 targets.json）');
  process.exit(1);
}

const targets = JSON.parse(await readFile(file, 'utf8')) as Target[];
for (const t of targets) {
  try {
    if (t.type === 'mssql') await verifyMssql(t);
    else console.log(`\n=== ${t.name}: MySQL 驱动验证稍后接入 ===`);
  } catch (e) {
    console.error(`\n!!! ${t.name} 失败:`, e);
    if (e && typeof e === 'object' && 'hint' in e) console.error('   hint:', (e as { hint?: string }).hint);
  }
}
