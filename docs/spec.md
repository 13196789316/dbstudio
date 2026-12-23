# dbstudio 实施规格（v0.2）

> 状态：待确认后进入实现
> 基线：《现代化数据库管理工具设计文档 v0.1》（本文未覆盖的章节继续有效）
> 收敛点：实测版本约束、首期切片范围、SQL Server 低版本适配契约、UI/交互契约

---

## 0. 实测版本结论（连接探测，凭据不入库）

| 节点 | 地址（已脱敏） | 引擎版本 | 详细版本号 | 兼容级别分布（库数） |
|---|---|---|---|---|
| 节点 A | <内网节点A>:1433 | SQL Server 2012 SP1 | 11.0.3128.0（Enterprise x64） | 110 × 10 |
| 节点 B | <内网节点B>:1433 | SQL Server 2012 SP3 | 11.0.6020.0（Enterprise x64） | 90 × 10、100 × 2、110 × 43 |
| 节点 C | <内网节点C>:1433 | SQL Server 2008 R2 SP3 | 10.50.6000.34（Enterprise x64） | 80 × 2、90 × 51、100 × 3 |

**由此锁定的硬约束：**

1. **引擎下限 = SQL Server 2008 R2（10.50）**。驱动连接能力、元数据 SQL、类型映射一律按此基线设计。
2. **T-SQL 方言基线 = 兼容级别 90（SQL Server 2005 行为）**。2012 实例上也存在 compat 90 库（节点 B 有 10 个），低版本实例更是 51 个。所有生成的 SQL（分页、DDL、系统函数）必须在 compat 90 下合法执行。
3. **compat 80（SQL Server 2000 行为）为边缘情况**：节点 C 有 2 个库。`ROW_NUMBER()` 不可用，MVP 对其降级为「整段流式、不分页」，UI 明示。
4. **检测时机**：连接建立后立即采集 `SERVERPROPERTY('ProductVersion')` 与当前库 `sys.databases.compatibility_level`，写入 `serverInfo`；SQL 生成器与驱动按 `min(引擎版本能力, 兼容级别能力)` 选择策略。

MySQL 侧实测连接未提供；按确认结论以 **MySQL 5.7 / MariaDB 10.3** 为下限。

---

## 1. 首期切片范围（P0）

**目标：先把「连得上、查得出、看得顺」的日常主链路跑通。**

| 模块 | 交付内容 |
|---|---|
| 连接管理 | 连接 CRUD、分组、彩色标签、连接测试、密码加密落盘（safeStorage）、只读标记、SSH 隧道预留字段 |
| 连接树 | 懒加载：连接 → 库 → 表/视图/函数/索引；右键菜单；F5 刷新；DDL 后局部失效 |
| SQL 编辑器 | 方言高亮、补全（表/列/别名/关键字）、格式化、多 Tab、执行选中/当前语句/全部、错误定位 |
| 查询执行 | 流式结果、多结果集标签、取消、语句超时、多语句拆批 |
| 结果集网格 | 虚拟滚动、列宽/排序/筛选、复制 TSV、跳行、单元格详情侧栏、NULL 展示 |
| 导出 | CSV / JSON / SQL INSERT，DbHost 流式写文件，进度条 + 取消 |

**P1（随后）**：表数据浏览与内联编辑、事务预览、对象设计器（表结构）、DDL 生成、执行计划可视化
**P2**：数据传输/对比、ER 图、备份还原、查询历史增强、AI 助手、插件市场

**明确不做（本轮）**：PostgreSQL / SQLite / Oracle / Redis 等驱动（`DriverRegistry` 保留插槽，不实现）；Web 版；团队协作/云同步。

---

## 2. 技术栈（锁定，同 v0.1 §3.1）

Electron 30+ · electron-vite + Vite 5 · TypeScript 5（strict）· pnpm workspace · React 18 · Zustand + Immer · TanStack Query · Tailwind CSS + Radix UI + CVA · Lucide · 自研网格（TanStack Virtual）· CodeMirror 6 + `@codemirror/lang-sql` · Zod · pino · better-sqlite3（本地元数据/历史）· electron-builder。

**本期驱动**：

| 数据库 | 驱动 | 下限 | 关键点 |
|---|---|---|---|
| SQL Server | `tedious`（纯 JS） | 2008 R2 | TDS 7.3 基线、默认关加密、`request.cancel()` |
| MySQL / MariaDB | `mysql2`（纯 JS） | 5.7 / 10.3 | `query().stream()`、`KILL QUERY` 取消、bigint 字符串化 |

原生模块策略同 v0.1：优先纯 JS；本期两个驱动均为纯 JS，无 ABI 风险。

---

## 3. 架构

沿用 v0.1 §4 的四进程模型，不再重复：

```
Main（窗口/凭据/DbHost 池/IPC 路由）
  ↔ preload(contextBridge，白名单)
  ↔ Renderer(React，无 Node 权限)
  ↔ DbHost ×N（utilityProcess，Driver 实例/流式查询/导出）
```

**本期落地要点：**

- DbHost 池默认 `min(4, cpuCount)`；连接按哈希分配；`dedicatedWorker` 可选。
- 大 payload 走 `MessagePort` 直连（渲染进程 ↔ DbHost），主进程只做路由与 Zod 校验。
- 本地 `better-sqlite3` 只跑在主进程（连接元数据/历史/UI 状态），与远程驱动进程隔离。
- 流式协议、取消语义、背压窗口照 v0.1 §7/§9。

---

## 4. SQL Server 低版本适配（本期核心增量）

### 4.1 连接参数（tedious）

```ts
const config = {
  server, port, database,
  authentication: { type: 'default', options: { userName, password } },
  options: {
    encrypt: false,              // 老实例普遍无证书；连接配置可改为 true
    trustServerCertificate: true,
    // tdsVersion 不设（自动协商）——见下方实测结论
    useColumnNames: false,       // 行按数组返回，配合列式编码
    appName: 'dbstudio',
    connectTimeout: 10_000,
    requestTimeout: 0,           // 0 = 不限；可配置默认 60s
  },
  pool: { min: 1, max: 10 },
};
```

> **实测结论（2026-02，tedious 18.6）**：显式指定 `tdsVersion: '7_3'` 会被 2008 R2 与 2012 直接掐断
> 连接（socket hang up / unexpected end of message stream）；**不设该选项**（自动协商）或设 `'7_4'`
> 均可正常连接 SQL Server 2008 R2（10.50）与 2012。因此默认不设置，仅在连接配置显式指定时才传。

连接建立后立即执行一次探测，写入 `serverInfo`：

```sql
SELECT @@VERSION AS version,
       CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS product_version,
       DB_NAME() AS database_name;
SELECT compatibility_level FROM sys.databases WHERE name = DB_NAME();
```

### 4.2 分页策略（按 compatibility_level 分派）

`sql-intel/paginate.ts` 对 MSSQL 不做单一改写，而是三分支：

**① compat ≥ 110（2012+）**

```sql
SELECT * FROM (<userSql>) AS _t
ORDER BY (SELECT NULL)           -- 原 SQL 无 ORDER BY 时；有则用原排序
OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;
```

**② compat 90 / 100 —— 基线，必须全覆盖**

```sql
SELECT * FROM (
  SELECT ROW_NUMBER() OVER (ORDER BY <原顶层 ORDER BY 或 (SELECT NULL)>) AS __rn, *
  FROM (<去掉顶层 ORDER BY 的 userSql>) AS _t
) AS __p
WHERE __rn > @offset AND __rn <= @offset + @limit;
```

实现要点（`sql-intel` 工作项）：
- 拆出顶层 `ORDER BY` 并迁移到 `OVER (...)`；迁移失败（CTE / 多语句 / 含 `TOP` 的复杂形态）则退化为「整段流式 + 客户端分页」。
- 原 SQL 无 `ORDER BY` 时用 `ORDER BY (SELECT NULL)`，UI 提示「结果顺序不稳定」。

**③ compat 80（2000 行为）**

不生成分页 SQL。整段 `request.stream()` 流式返回，UI 标记「仅流式，不分页」。

MySQL 分支：`SELECT * FROM (<userSql>) AS _t LIMIT @limit OFFSET @offset`。

### 4.3 类型与精度

| 统一类型 | MSSQL 来源 | 传输表示 | 备注 |
|---|---|---|---|
| bigint | `bigint` | string | **实测安全**：tedious 返回原生 BigInt/精确字符串，`9223372036854775807` 完整保留 |
| decimal / numeric | `decimal(p,s)` / `numeric(p,s)` | string | **实测有损**：tedious 的 `readNumeric` 按 double 除算，precision > 15 时丢精度（decimal(28,9) 实测变 `1234567890123456800`）。列元数据带 `precisionRisk: true`；表浏览路径（M3）用 `CONVERT(nvarchar(64), col)` 规避，任意 SQL 路径 UI 给提示 |
| float / real | `float` / `real` | number | |
| date / time / datetime2 / datetimeoffset | 2008+ 新类型 | ISO 8601 string | compat 80 库基本不会出现 |
| datetime / smalldatetime | 旧类型 | ISO 8601 string | |
| string | `char/varchar/nchar/nvarchar/text/ntext` | string | |
| json | `xml` | string | 侧栏可格式化 |
| bytes | `binary/varbinary/image` | `BlobRef`（> 64KB 懒加载） | |
| guid | `uniqueidentifier` | string | |
| bit | `bit` | boolean | |

### 4.4 执行与取消

- 单语句 `request.query()`；多语句由 `sql-intel` 按 `GO` / `;` 拆批，逐批返回 `ExecResult`（MSSQL 无 MySQL 式真多结果集一次返回）。
- 取消：`request.cancel()`（TDS attention 信号）；2s 内无响应且连接标记为可重建时销毁重建。
- 元数据查询只用 2008 R2 存在的视图：`sys.databases` / `sys.tables` / `sys.columns` / `sys.indexes` / `INFORMATION_SCHEMA`；缺失索引 DMV（`sys.dm_db_missing_index_*`）可用但注意权限。
- 生成 SQL 避免 2012+ 语法：不用 `OFFSET FETCH`（除非 compat ≥ 110）、`IIF` / `CHOOSE` / `FORMAT` / `CONCAT` / `TRY_CAST` / `SEQUENCE`。

### 4.5 错误规范化（tedious → AppError）

| tedious 信号 | AppError.code |
|---|---|
| number 18456（登录失败） | `ERR_AUTH` |
| number 18470 | `ERR_AUTH` |
| number 10060 / 10061 / ETIMEDOUT | `ERR_TIMEOUT` / `ERR_CONN_LOST` |
| number 208（对象无效） | `ERR_NOT_FOUND` |
| number 102 / 156 / 207 等语法类 | `ERR_SYNTAX`（带 `position` 行列） |
| request timeout | `ERR_TIMEOUT` |

---

## 5. MySQL 适配

- 连接参数：`supportBigNumbers: true, bigNumberStrings: true, charset: 'utf8mb4', dateStrings: false, multipleStatements: true`。
- 流式：`connection.query(sql).stream({ highWaterMark: 1000 })`。
- 取消：`KILL QUERY <connection.threadId>`（不断开连接）。
- 分页：LIMIT/OFFSET 包装（同 v0.1 附录 A.3）。
- 错误映射：`ER_ACCESS_DENIED_ERROR` → `ERR_AUTH`、`ER_LOCK_WAIT_TIMEOUT` → `ERR_TIMEOUT`、`ER_PARSE_ERROR` → `ERR_SYNTAX` 等。
- 标识符引用符：`` ` `` ` ` ``（反引号）。

---

## 6. 目录结构（本期收敛）

```
dbstudio/
├─ apps/desktop/
│  ├─ src/main/                 # 窗口、IPC 路由、凭据(safeStorage)、localdb
│  ├─ src/preload/              # contextBridge 白名单
│  ├─ src/dbhost/               # utilityProcess 入口、session、tasks/{query,export,metadata}
│  └─ src/renderer/
│     ├─ app/
│     ├─ features/
│     │  ├─ connections/        # 连接管理
│     │  ├─ explorer/           # 连接树
│     │  ├─ editor/             # SQL 编辑器
│     │  ├─ grid/               # 结果集网格
│     │  └─ export/
│     ├─ components/ui/
│     ├─ stores/
│     └─ lib/rpc/
├─ packages/
│  ├─ shared/                   # rpc.ts / datasource.ts / resultset.ts
│  ├─ driver-core/              # Driver 接口、注册表、错误规范化
│  ├─ drivers/
│  │  ├─ mysql/
│  │  └─ mssql/                 # 本期只实现这两个
│  ├─ sql-intel/                # 方言解析、补全、格式化、分页改写（含 MSSQL 三分支）
│  └─ ui-kit/
└─ docs/spec.md
```

---

## 7. UI / 交互契约（对标 Navicat）

- **左侧连接树**：连接分组 + 彩色标签；右键菜单（新建查询 / 刷新 / 断开 / 编辑连接 / 复制连接）；F5 刷新；宽度可拖拽。
- **Tab 工作区**：查询 Tab / 数据表 Tab / 结构 Tab；双击树节点打开对应 Tab；中键或 × 关闭；Tab 可拖动排序。
- **查询编辑器**：`Cmd/Ctrl+Enter` 执行当前语句；`Cmd/Ctrl+Shift+Enter` 执行全部；`Cmd/Ctrl+/` 注释；`Cmd/Ctrl+K` 命令面板；`Cmd/Ctrl+S` 保存查询。
- **结果网格**：表头点击排序（已加载客户端排序 / 重新查询服务端排序）；右键复制（单元格 / 整行 / 带表头 TSV，可直贴 Excel）；`Cmd/Ctrl+G` 跳行；双击大文本/JSON 打开侧栏详情；NULL 以斜体灰色区分。
- **结果区标签**：结果集 / 消息 / 执行计划（P1）/ 导出预览。
- **状态栏**：耗时 · 行数（已加载/总数）· 内存占用 · 可编辑标记 · 连接状态。
- **主题**：深色 / 浅色，跟随系统并可手动切换；编辑器字号可调。
- **命令面板**（`Cmd/Ctrl+K`）：连接、打开表、运行收藏 SQL、切换主题、导出等。

---

## 8. 里程碑（重排，按首期切片）

| 阶段 | 交付 | 验收标准 |
|---|---|---|
| **M0 骨架** | pnpm monorepo + electron-vite + TS strict；Main/Preload/Renderer/DbHost 四进程打通；typed IPC + Zod；主题与布局壳（连接树栏 + Tab 区 + 状态栏） | 空窗口可启动；IPC echo 往返通；深浅主题可切 |
| **M1 连接** | 连接 CRUD / 分组 / 加密落盘 / 测试；连接树懒加载；mssql + mysql 驱动 `connect / ping / listDatabases / listSchemas / listObjects` | 三个实测 SQL Server 节点均可连接、展开树；MySQL 5.7 可连 |
| **M2 查询** | CodeMirror 编辑器（高亮/补全/格式化/多 Tab）；执行/取消/超时；流式结果；虚拟网格；导出 CSV/JSON/SQL | 在节点 C（2008 R2，compat 90）跑通分页查询；10 万行滚动流畅；取消生效 |
| **M3 数据编辑** | 表数据浏览、内联编辑、事务预览、SQL 预览 | — |
| **M4 对象** | 表设计器、DDL 生成、元数据缓存失效 | — |
| **M5 打磨发布** | 命令面板、快捷键、性能调优、打包签名、自动更新 | Beta |

本期执行顺序：M0 → M1 → M2，三阶段连续交付，每阶段结束自检。

---

## 9. 风险与对策（本期增量）

| 风险 | 影响 | 对策 |
|---|---|---|
| compat 90/80 下生成 SQL 不合法 | 查询/分页报错 | 方言单测矩阵（90 / 100 / 110 三分支）；集成测试用 Docker 起 SQL Server 2008 R2 与 2012 |
| tedious 对 decimal/numeric 丢精度 | 数值显示错误 | precision > 15 列强制字符串化读取 |
| 老实例 TLS 握手失败 | 连不上 | 默认 `encrypt: false`；失败时提示可切换加密 |
| 老实例系统视图差异 | 元数据加载失败 | 元数据 SQL 只用 2008 R2 存在的视图 |
| 无 ORDER BY 的分页顺序不稳定 | 翻页结果乱序 | UI 显式提示；引导用户加排序 |
| compat 80 库无法分页 | 大结果集体验差 | 降级整段流式并明示，不阻塞主流程 |

---

## 附录 A · 实测环境拓扑（不含凭据）

```
节点 A  <内网节点A>:1433   SQL Server 2012 SP1  (11.0.3128)   compat: 110
节点 B  <内网节点B>:1433       SQL Server 2012 SP3  (11.0.6020)   compat: 90/100/110
节点 C  <内网节点C>:1433     SQL Server 2008 R2 SP3 (10.50.6000) compat: 80/90/100  ← 版本下限锚点
```

连接凭据仅在本机探测时使用，不写入代码、配置、文档与记忆。

---

## 附录 B · 与 v0.1 的差异清单

| 项 | v0.1 | 本规格 |
|---|---|---|
| 数据库范围 | MySQL/PG/SQLite/SQL Server/达梦/金仓/… | 仅 MySQL 5.7+ 与 SQL Server 2008 R2+ |
| MSSQL 分页 | 统一 OFFSET FETCH | 按 compat_level 三分支（OFFSET FETCH / ROW_NUMBER / 仅流式） |
| 驱动基线版本 | 未锚定 | 引擎 2008 R2、方言 compat 90 |
| 首期切片 | P0 全量 | 连接管理 + SQL 查询（含取消/导出） |
| 里程碑 | M0–M7 | M0–M2 连续交付，M3+ 顺延 |
