import { app, BrowserWindow, Menu, nativeImage, shell } from 'electron';
import { join } from 'path';
import { DbHostManager } from './dbhost-manager';
import { LocalStore } from './localdb/store';
import { setupIpc } from './ipc/router';
import { credentials } from './credentials';

const isDev = !!process.env.VITE_DEV_SERVER_URL || process.env.NODE_ENV === 'development';

let mainWindow: BrowserWindow | null = null;
const dbhost = new DbHostManager();
let store: LocalStore;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: '#0f172a',
    title: 'dbstudio',
    // 窗口/任务栏图标（macOS 打包后由 .icns 提供，这里覆盖 Windows/Linux 与开发态）
    icon: nativeImage.createFromPath(join(__dirname, '../../resources/icon.png')),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.on('ready-to-show', () => mainWindow?.show());

  // 右键菜单交给渲染进程的自定义菜单；dev 下保留「检查元素」
  mainWindow.webContents.on('context-menu', (_e, params) => {
    if (!isDev) return;
    Menu.buildFromTemplate([
      {
        label: '检查元素',
        click: () => mainWindow?.webContents.inspectElement(params.x, params.y),
      },
    ]).popup({ window: mainWindow! });
  });

  // 外链一律走系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:') || url.startsWith('http:')) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  store = new LocalStore();

  if (!credentials.isEncryptionAvailable()) {
    console.warn('[credentials] safeStorage 不可用，密码将无法加密存储');
  }

  dbhost.start();
  const ipc = setupIpc({ store, dbhost, getWindow: () => mainWindow });

  createWindow();

  // 启动自检：验证 main ↔ DbHost RPC 往返
  setTimeout(async () => {
    try {
      const res = await dbhost.invoke({
        id: 'boot-self-check',
        method: 'sys.echo',
        params: { text: 'boot' },
      });
      if (res.ok) {
        const r = res.result as { pid: number; at: number };
        console.log(`[selfcheck] dbhost echo ok, pid=${r.pid}`);
      } else {
        console.error('[selfcheck] dbhost echo failed:', res.error.message);
      }
    } catch (e) {
      console.error('[selfcheck] dbhost echo error:', e);
    }
  }, 1500);

  // 端到端自检（DBSTUDIO_E2E_TARGETS=/path/to/targets.json）：
  // 加密落盘 → 解密下发 → DbHost → 真实库元数据
  const e2eFile = process.env.DBSTUDIO_E2E_TARGETS;
  if (e2eFile) {
    setTimeout(async () => {
      const { readFile, unlink } = await import('fs/promises');
      const targets = JSON.parse(await readFile(e2eFile, 'utf8')) as {
        name: string;
        type: 'mssql' | 'mysql';
        host: string;
        port: number;
        user: string;
        password: string;
        database?: string;
      }[];

      for (const t of targets) {
        const connId = `e2e-${Date.now().toString(36)}`;
        try {
          const saved = await ipc.callRpc('conn.save', {
            id: connId,
            name: t.name,
            type: t.type,
            host: t.host,
            port: t.port,
            user: t.user,
            database: t.database,
            password: t.password,
          });
          const hasSecret = saved.ok
            ? (saved.result as { hasSecret?: boolean }).hasSecret
            : `save failed: ${saved.error.message}`;
          console.log(`[e2e] ${t.name}: saved (hasSecret=${hasSecret})`);

          const dbs = await ipc.callRpc('meta.databases', { connId });
          if (dbs.ok) {
            const list = dbs.result as { name: string; compatibilityLevel?: number }[];
            console.log(
              `[e2e] ${t.name}: databases=${list.length} :: ${list
                .slice(0, 5)
                .map((d) => `${d.name}${d.compatibilityLevel ? `[${d.compatibilityLevel}]` : ''}`)
                .join(', ')}`
            );
          } else {
            console.error(`[e2e] ${t.name}: meta.databases FAILED`, dbs.error.message);
          }

          const objs = await ipc.callRpc('meta.objects', {
            connId,
            schema: t.database ?? 'master',
            kind: 'table',
          });
          if (objs.ok) {
            const list = objs.result as { name: string; schema: string }[];
            console.log(
              `[e2e] ${t.name}: tables(${t.database ?? 'master'})=${list.length} :: ${list
                .slice(0, 3)
                .map((o) => `${o.schema}.${o.name}`)
                .join(', ')}`
            );
          } else {
            console.error(`[e2e] ${t.name}: meta.objects FAILED`, objs.error.message);
          }

          // 分页查询（验证 planMssqlPaging 三分支）
          const paged = await new Promise<{ rows: number; strategy?: string; unstable?: boolean }>(
            (resolve) => {
              let rows = 0;
              let strategy: string | undefined;
              let unstable = false;
              void ipc
                .callStream(
                  'db.query',
                  {
                    connId,
                    req: {
                      sql: `SELECT name, object_id, create_date FROM ${t.database ?? 'master'}.sys.tables`,
                      paging: { limit: 20, offset: 5 },
                    },
                  },
                  (evt) => {
                    if (evt.type === 'meta') {
                      strategy = evt.meta.pagingStrategy;
                      unstable = !!evt.meta.unstableOrder;
                    }
                    if (evt.type === 'chunk') rows += evt.rows.rowCount;
                    if (evt.type === 'end' || evt.type === 'error') {
                      resolve({ rows, strategy, unstable });
                    }
                  }
                )
                .catch(() => resolve({ rows: -1 }));
            }
          );
          console.log(
            `[e2e] ${t.name}: paged query → ${paged.rows} rows, strategy=${paged.strategy}${paged.unstable ? ' (unstable order)' : ''}`
          );

          // 导出 CSV
          const exportPath = `/tmp/dbstudio-e2e-export-${t.type}-${Date.now().toString(36)}.csv`;
          const exported = await new Promise<string>((resolve) => {
            void ipc
              .callStream(
                'export.start',
                {
                  connId,
                  sql: `SELECT TOP 50 name, object_id FROM ${t.database ?? 'master'}.sys.tables`,
                  format: 'csv',
                  path: exportPath,
                  options: { includeHeader: true },
                },
                (evt) => {
                  if (evt.type === 'end') resolve(evt.summary.message ?? 'ok');
                  if (evt.type === 'error') resolve(`FAILED: ${evt.error.message}`);
                }
              )
              .catch((e) => resolve(`FAILED: ${e}`));
          });
          console.log(`[e2e] ${t.name}: export → ${exported}`);

          // 真实 IPC 边界回归：从渲染进程发起 stream 调用
          // （会走 ipcRenderer.invoke 的结构化克隆，函数混入会在这里炸出来）
          try {
            const keys = await mainWindow!.webContents.executeJavaScript(
              `window.dbapi.stream('db.query', { connId: ${JSON.stringify(connId)}, req: { sql: 'SELECT 1 AS ok' } })
                 .then(r => JSON.stringify(Object.keys(r).sort()))
                 .catch(e => 'ERR:' + e.message)`
            );
            console.log(`[e2e] ${t.name}: renderer ipc stream → ${keys}`);
          } catch (e) {
            console.error(`[e2e] ${t.name}: renderer ipc stream EXCEPTION`, e);
          }

          // 数据库上下文切换（查询窗口顶部下拉，SQL 里不写 USE）
          for (const db of [t.database ?? 'master', 'master']) {
            const probe = await new Promise<string>((resolve) => {
              let val = '';
              void ipc
                .callStream(
                  'db.query',
                  { connId, req: { sql: 'SELECT DB_NAME() AS cur', database: db } },
                  (evt) => {
                    if (evt.type === 'chunk') val = String(evt.rows.data['cur']?.[0] ?? '');
                    if (evt.type === 'end' || evt.type === 'error')
                      resolve(evt.type === 'error' ? `ERR:${evt.error.message}` : val);
                  }
                )
                .catch((e) => resolve(`ERR:${e}`));
            });
            console.log(
              `[e2e] ${t.name}: database=${db} → DB_NAME()=${probe} ${probe.toLowerCase() === db.toLowerCase() ? '✅' : '❌'}`
            );
          }

          // ER 图元数据：表 + 外键
          try {
            const er = await ipc.callRpc('meta.erGraph', {
              connId,
              database: t.database ?? 'master',
              limit: 40,
            });
            if (er.ok) {
              const g = er.result as {
                tables: { name: string; columns: unknown[] }[];
                relations: { fromTable: string; toTable: string; fromColumns: string[] }[];
                omitted: number;
              };
              const sample = g.relations
                .slice(0, 2)
                .map((r) => `${r.fromTable}(${r.fromColumns.join('+')})→${r.toTable}`)
                .join(' | ');
              console.log(
                `[e2e] ${t.name}: erGraph → ${g.tables.length} 表 / ${g.relations.length} 外键 / 省略 ${g.omitted} :: ${sample || '（无外键）'}`
              );
            } else {
              console.error(`[e2e] ${t.name}: erGraph FAILED`, er.error.message);
            }
          } catch (e) {
            console.error(`[e2e] ${t.name}: erGraph EXCEPTION`, e);
          }

          // 数据传输（源=AFS 只读，目标=tempdb 自清理，不碰用户数据）
          try {
            if (t.type === 'mssql') {
              const srcTable = (objs.ok ? (objs.result as { name: string }[]) : [])[0]?.name;
              if (srcTable) {
                await ipc.callRpc('db.execute', {
                  connId,
                  sql: `IF OBJECT_ID('tempdb.dbo.${srcTable}') IS NOT NULL DROP TABLE tempdb.dbo.[${srcTable}]`,
                });

                const report = await new Promise<string>((resolve) => {
                  const seen: string[] = [];
                  void ipc
                    .callStream(
                      'transfer.start',
                      {
                        sourceConnId: connId,
                        sourceDatabase: t.database ?? 'master',
                        targetConnId: connId,
                        targetDatabase: 'tempdb',
                        tables: [srcTable],
                        mode: 'structure+data',
                        ifExists: 'replace',
                        batchSize: 200,
                      },
                      (evt) => {
                        if (evt.type === 'tableDone')
                          seen.push(
                            `${evt.table}=${evt.status}:${evt.rows}行${evt.detail ? `(${evt.detail})` : ''}`
                          );
                        if (evt.type === 'end' || evt.type === 'error')
                          resolve(
                            evt.type === 'error' ? `ERR:${evt.error.message}` : seen.join(' | ')
                          );
                      }
                    )
                    .catch((e) => resolve(`ERR:${e}`));
                });
                console.log(`[e2e] ${t.name}: transfer ${t.database}.${srcTable} → tempdb :: ${report}`);

                // 校验目标表行数（与源表一致）
                const srcCount = await ipc.callRpc('db.execute', {
                  connId,
                  sql: `SELECT COUNT(*) AS n FROM [${t.database ?? 'master'}].dbo.[${srcTable}]`,
                });
                const dstCount = await ipc.callRpc('db.execute', {
                  connId,
                  sql: `SELECT COUNT(*) AS n FROM tempdb.dbo.[${srcTable}]`,
                });
                const n1 = (srcCount as { result?: { rows?: { data: Record<string, unknown[]> }[] } }).result?.rows?.[0]?.data['n']?.[0];
                const n2 = (dstCount as { result?: { rows?: { data: Record<string, unknown[]> }[] } }).result?.rows?.[0]?.data['n']?.[0];
                console.log(
                  `[e2e] ${t.name}: transfer 校验 → 源 ${n1} 行 / 目标 ${n2} 行 ${String(n1) === String(n2) ? '✅ 一致' : '❌ 不一致'}`
                );

                await ipc.callRpc('db.execute', {
                  connId,
                  sql: `DROP TABLE tempdb.dbo.[${srcTable}]`,
                });
                console.log(`[e2e] ${t.name}: transfer 临时表已清理`);

          // 连接配置导出/导入回环（不含密码）
          try {
            const expPath = `/tmp/dbstudio-e2e-conns-${Date.now().toString(36)}.json`;
            const exp = await ipc.callRpc('conn.export', { path: expPath });
            const imp = await ipc.callRpc('conn.import', { path: expPath });
            const hasSecret = JSON.parse(await import('fs/promises').then((fs) => fs.readFile(expPath, 'utf8')))
              .connections?.some((c: { hasSecret?: boolean }) => c.hasSecret);
            console.log(
              `[e2e] ${t.name}: 导出→导入回环 → 导出${exp.ok ? exp.result.count : '?'}个, 导入${imp.ok ? `${imp.result.added}新增/${imp.result.skipped}跳过` : '失败'}, 含密码=${hasSecret ? '❌有' : '✅无'}`
            );
            // 清理导入产生的副本
            if (imp.ok) {
              const list = await ipc.callRpc('conn.list', undefined);
              if (list.ok) {
                const all = list.result as { id: string }[];
                for (const c of all) {
                  if (c.id !== connId) await ipc.callRpc('conn.remove', { id: c.id });
                }
              }
            }
            await import('fs/promises').then((fs) => fs.unlink(expPath).catch(() => undefined));
          } catch (e) {
            console.error(`[e2e] ${t.name}: export/import EXCEPTION`, e);
          }
              }
            }
          } catch (e) {
            console.error(`[e2e] ${t.name}: transfer EXCEPTION`, e);
          }

          // 取消与超时验证（WAITFOR 慢查询）
          try {
            // A) 手动取消
            const cancelResult = await new Promise<string>((resolve) => {
              let settled = false;
              const done = (msg: string) => {
                if (settled) return;
                settled = true;
                resolve(msg);
              };
              void ipc
                .callStream(
                  'db.query',
                  { connId, req: { sql: "WAITFOR DELAY '00:00:08'; SELECT 1 AS done" } },
                  (evt) => {
                    if (evt.type === 'error') done(`取消生效: ${evt.error.code}`);
                    if (evt.type === 'end') done(`❌ 未被取消 (end)`);
                  }
                )
                .then((res) => {
                  if ('error' in res) {
                    done(`ERR:${res.error.message}`);
                    return;
                  }
                  setTimeout(() => {
                    void ipc
                      .callRpc('db.cancel', { streamId: res.streamId })
                      .then(() => {
                        // 等取消的错误事件到达后再释放监听（避免竞态吞事件）
                        setTimeout(() => res.dispose(), 4000);
                      })
                      .catch(() => undefined);
                  }, 800);
                  // 兜底：15 秒没结果也算失败
                  setTimeout(() => done('❌ 取消未生效（超时未返回事件）'), 15000);
                })
                .catch((e) => done(`ERR:${e}`));
            });
            console.log(`[e2e] ${t.name}: ${cancelResult}`);

            // B) 超时自动取消（timeoutMs=2000）
            const timeoutResult = await new Promise<string>((resolve) => {
              const t0 = Date.now();
              void ipc
                .callStream(
                  'db.query',
                  { connId, req: { sql: "WAITFOR DELAY '00:00:10'; SELECT 1", timeoutMs: 2000 } },
                  (evt) => {
                    if (evt.type === 'error')
                      resolve(
                        `${evt.error.code} @${Date.now() - t0}ms: ${evt.error.message.slice(0, 40)}`
                      );
                    if (evt.type === 'end') resolve(`❌ 未超时 (end)`);
                  }
                )
                .catch((e) => resolve(`ERR:${e}`));
            });
            console.log(`[e2e] ${t.name}: ${timeoutResult}`);
          } catch (e) {
            console.error(`[e2e] ${t.name}: cancel/timeout EXCEPTION`, e);
          }

          // 执行计划（预估，不执行查询）
          try {
            const plan = await ipc.callRpc('db.explain', {
              connId,
              sql: `SELECT TOP 5 name, object_id FROM ${t.database ?? 'master'}.sys.tables ORDER BY name`,
            });
            if (plan.ok) {
              const r = plan.result as {
                nodes: { label: string; detail?: string; children: unknown[] }[];
                dialect: string;
                durationMs: number;
              };
              const ops = r.nodes.map((n) => n.label).slice(0, 3).join(' → ');
              const count = (function total(ns: { children?: unknown[] }[]): number {
                return ns.reduce(
                  (s: number, n) => s + 1 + total((n.children ?? []) as { children?: unknown[] }[]),
                  0
                );
              })(r.nodes as { children?: unknown[] }[]);
              console.log(
                `[e2e] ${t.name}: explain → ${count} 个算子, ${r.durationMs}ms, root=(${ops})`
              );
            } else {
              console.error(`[e2e] ${t.name}: explain FAILED`, plan.error.message);
            }
          } catch (e) {
            console.error(`[e2e] ${t.name}: explain EXCEPTION`, e);
          }

          // 表数据浏览（只读）+ 变更 SQL 预览（dryRun，不执行）
          try {
            const firstObjs = objs.ok ? (objs.result as { name: string; schema: string }[]) : [];
            const tbl = firstObjs[0];
            if (tbl) {
              const rows = await ipc.callRpc('table.fetchRows', {
                connId,
                table: { database: t.database ?? 'master', schema: tbl.schema, table: tbl.name },
                page: 1,
                pageSize: 20,
              });
              if (rows.ok) {
                const r = rows.result as {
                  batch: { rowCount: number };
                  columns: { name: string; rawType?: string; isPrimaryKey: boolean }[];
                  meta: { pagingStrategy?: string };
                };
                const pk = r.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
                const risky = r.columns
                  .filter((c) => /decimal|numeric/i.test(c.rawType ?? ''))
                  .map((c) => c.rawType);
                console.log(
                  `[e2e] ${t.name}: fetchRows ${tbl.schema}.${tbl.name} → ${r.batch.rowCount} 行 / ${r.columns.length} 列, pk=[${pk.join(',')}], strategy=${r.meta.pagingStrategy}, decimal列=${risky.length}`
                );
              } else {
                console.error(`[e2e] ${t.name}: table.fetchRows FAILED`, rows.error.message);
              }

              // dryRun 预览（只生成 SQL，不碰数据）
              const preview = await ipc.callRpc('table.applyChanges', {
                connId,
                table: { database: t.database ?? 'master', schema: tbl.schema, table: tbl.name },
                changes: [
                  {
                    type: 'update',
                    pk: { id: 1 },
                    original: { id: 1, name: 'old' },
                    values: { id: 1, name: 'new' },
                    changed: ['name'],
                  },
                  { type: 'delete', pk: { id: 2 }, original: { id: 2 } },
                  { type: 'insert', values: { id: 3, name: 'inserted' } },
                ],
                dryRun: true,
              });
              if (preview.ok) {
                const p = preview.result as { statements: { sql: string }[] };
                console.log(
                  `[e2e] ${t.name}: applyChanges dryRun → ${p.statements.length} 条 SQL :: ${p.statements[0]?.sql.slice(0, 100)}`
                );
              } else {
                console.error(`[e2e] ${t.name}: applyChanges dryRun FAILED`, preview.error.message);
              }

              // 表设计器：getDef + DDL dryRun（不执行，不改结构）
              const defRes = await ipc.callRpc('table.getDef', {
                connId,
                table: { database: t.database ?? 'master', schema: tbl.schema, table: tbl.name },
              });
              if (defRes.ok) {
                const d = defRes.result as {
                  def: { columns: unknown[]; primaryKey: string[] };
                  dialect: string;
                };
                console.log(
                  `[e2e] ${t.name}: getDef ${tbl.name} → ${d.def.columns.length} 列, pk=[${d.def.primaryKey.join(',')}], dialect=${d.dialect}`
                );
                // dryRun：加一列 + 改一列，验证 DDL 生成（只生成不执行）
                const after = {
                  columns: [
                    ...d.def.columns,
                    { name: 'e2e_probe_col', type: 'nvarchar', length: 50, nullable: true },
                  ],
                  primaryKey: d.def.primaryKey,
                };
                const ddlRes = await ipc.callRpc('table.applyDdl', {
                  connId,
                  table: { database: t.database ?? 'master', schema: tbl.schema, table: tbl.name },
                  before: d.def as never,
                  after: after as never,
                  dryRun: true,
                });
                if (ddlRes.ok) {
                  const s = (ddlRes.result as { statements: { sql: string; danger?: string }[] })
                    .statements;
                  console.log(
                    `[e2e] ${t.name}: applyDdl dryRun → ${s.length} 条 :: ${s[0]?.sql.slice(0, 90)}${s.some((x) => x.danger) ? ' [含危险]' : ''}`
                  );
                } else {
                  console.error(`[e2e] ${t.name}: applyDdl dryRun FAILED`, ddlRes.error.message);
                }
              } else {
                console.error(`[e2e] ${t.name}: getDef FAILED`, defRes.error.message);
              }
            }
          } catch (e) {
            console.error(`[e2e] ${t.name}: table tests EXCEPTION`, e);
          }
        } catch (e) {
          console.error(`[e2e] ${t.name}: EXCEPTION`, e);
        } finally {
          await ipc.callRpc('conn.remove', { id: connId });
        }
      }
      await unlink(e2eFile).catch(() => undefined);
      console.log('[e2e] done');
    }, 2500);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  dbhost.stop();
});
