# dbstudio

Navicat 风格的现代化桌面数据库管理工具，基于 **Electron + Node.js + React + TypeScript**。

[![Release](https://img.shields.io/github/v/release/13196789316/dbstudio)](https://github.com/13196789316/dbstudio/releases)
[![License](https://img.shields.io/badge/license-MIT-blue)](#许可)

## 界面预览

**主界面** — 连接树 / SQL 编辑器 / 结果区：

![主界面](docs/screenshots/main-ui.png)

**设置** — 主题模式、UI 与 SQL 字号（实时生效，支持取消回滚）：

![设置](docs/screenshots/settings.png)

## 功能特性

- **连接管理**：SQL Server / MySQL / PostgreSQL 连接的增删改查、导入导出、只读连接写操作强制拦截
- **SQL 编辑器**：智能补全（表/列级，按方言高亮）、多结果集、执行计划、查询取消与超时、慢查询自动取消
- **数据浏览与编辑**：表数据分页浏览、**排序**（列头快捷 + 多级排序条）、条件筛选、单元格编辑、变更预览（勾选确认）与冲突提示
- **对象管理**：新建表/视图/函数/存储过程；表设计器（列/主键/**表注释与字段注释**）；函数/存储过程**可视化参数设计器**（IN/OUT/INOUT、返回类型、分栏拖拽）；DDL 查看与生成
- **注释全链路**：树节点、数据页信息行、列头灰字展示；表/字段注释维护
- **ER 图**：表关系可视化；**数据传输**：跨库/跨实例数据迁移，覆盖模式二次确认
- **效率工具**：命令面板（⌘K）、全局快捷键、树键盘导航（↑↓ 选中 / ←→ 收展 / 回车打开）、SQL 历史（按连接隔离）、收藏
- **设置**：主题模式、UI/SQL 字号、**动效开关**、历史保留策略；界面微动效（可关闭）

## 支持的数据库

| 数据库 | 版本下限 | 说明 |
|---|---|---|
| SQL Server | **2008 R2** | 兼容级别 80/90/100/110 自适应：110+ 用 `OFFSET FETCH`，90–100 用 `ROW_NUMBER`，80 降级为流式不分页 |
| MySQL | **5.7+** | 兼容 8.x `caching_sha2_password` 认证 |
| PostgreSQL | **9.6+** | 主链路已支持（连接/浏览/查询/表数据编辑/DDL/注释）；表设计器、数据传输方言映射等进阶能力二期 |

> 低版本兼容经过实测验证：T-SQL 生成以兼容级别 90（SQL Server 2005 行为）为方言基线。

## 下载安装

前往 [Releases](https://github.com/13196789316/dbstudio/releases/latest) 下载对应平台的安装包：

| 文件 | 平台 |
|---|---|
| `dbstudio-<版本>-mac-arm64.dmg` | Apple Silicon（M 系列） |
| `dbstudio-<版本>-mac-x64.dmg` | Intel Mac |
| `dbstudio-<版本>-win-x64-setup.exe` | Windows 64 位 |
| `dbstudio-<版本>-win-arm64-setup.exe` | Windows on ARM |

**macOS**：dmg 拖入 Applications。安装包未签名，首次打开请右键 → 打开，或在「系统设置 → 隐私与安全性」中允许。

**Windows**：直接运行 exe。安装包未签名，SmartScreen 弹窗点「更多信息 → 仍要运行」。

## 开发

要求：Node.js ≥ 20（测试建议 22+）、pnpm 12。

```bash
pnpm install        # 安装依赖
pnpm dev            # 启动开发模式（electron-vite）
pnpm typecheck      # 全仓库类型检查
pnpm build          # 构建 main/preload/renderer

# 单元测试（SQL 生成器：分页 / DDL / 定义解析 / 执行计划 / ER 布局 / 传输 / WHERE 构造）
node --test packages/sql-intel/src/*.test.ts
```

### 打包

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm build:mac   # macOS dmg + zip（未签名冒烟）
pnpm build:win                                     # Windows NSIS（自动执行 scripts/setup-nsis-mac.sh）
pnpm build:linux                                   # Linux AppImage
```

正式签名时通过环境变量注入凭据（见 `apps/desktop/electron-builder.yml` 文件头注释），凭据文件（`*.p12` / `*.p8`）已在 `.gitignore` 中拦截，禁止入库。

## 架构

四进程隔离 + 类型化 IPC（Zod 校验）+ MessagePort 流式传输：

```mermaid
flowchart LR
    subgraph Main[Main 进程]
        IPC[IPC Router]
        Store[本地存储 · 连接/历史/设置]
        Menu[应用菜单]
    end
    subgraph Renderer[Renderer 进程]
        UI[React UI]
    end
    subgraph DbHost[DbHost · utilityProcess]
        Pool[连接池]
        MSSQL[driver-mssql]
        MySQL[driver-mysql]
        PG[driver-pg]
    end
    Preload[Preload · contextBridge 白名单]
    UI <--> Preload <--> IPC
    Menu -->|open-settings / new-query| Preload
    IPC <--> Pool
    Pool --> MSSQL & MySQL & PG
    Store --- IPC
```

- **Main**：窗口、菜单、IPC 路由、本地存储（连接元数据、历史、设置）
- **Preload**：`contextBridge` 白名单，渲染进程无 Node 权限
- **Renderer**：React + Zustand，SQL 编辑器基于 CodeMirror 6
- **DbHost**：`utilityProcess` 独立进程持有数据库连接池，崩溃不拖垮主进程；写入口统一 `assertWritable` 拦截只读连接

### 仓库结构

```
dbstudio/
├── apps/desktop/            # Electron 应用（main / preload / renderer / dbhost）
├── packages/
│   ├── shared/              # 共享类型、RPC 契约（Zod schema）
│   ├── sql-intel/           # SQL 生成：分页、DDL、执行计划、ER 布局、传输
│   ├── driver-core/         # 驱动抽象与错误模型
│   ├── drivers/             # mssql / mysql / pg 驱动实现
│   └── ui-kit/              # 基础 UI 组件
└── scripts/                 # 打包辅助（NSIS 长路径修复等）
```

## 安全说明

- 数据库凭据加密落盘，不写入日志
- 只读连接在 DbHost 层统一拦截写操作，不只是 UI 标签
- 破坏性操作（覆盖传输 DROP TABLE 等）强制二次确认并列出影响对象
- 本工具未对生产库做任何默认写入；建议对生产环境使用只读账号

## 许可

MIT

---

作者：涛涛 · 1206669525@qq.com
