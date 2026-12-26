import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ChevronDown,
  ChevronRight,
  Database,
  Folder,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Table2,
  Trash2,
  Unplug,
  Eye,
  Braces,
  Cog,
  AlertCircle,
  AlertTriangle,
  FileText,
  Pencil,
  Copy,
  Share2,
  ArrowRightLeft,
  X,
  FileCode2,
  Upload,
  Download,
  CheckCircle2,
  XCircle,
} from 'lucide-react';
import { Button, cn, ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut } from '@dbstudio/ui-kit';
import type { ConnConfig, DatabaseInfo, DbObject } from '@dbstudio/shared';
import { displayDbType } from '@dbstudio/shared';
import { qualify } from '@dbstudio/sql-intel';
import { rpc, errorMessage } from '@/lib/rpc';
import { useWorkspace } from '@/stores/workspace';
import { useSchemaVersion } from '@/stores/schema';
import { useTransfer } from '@/stores/transfer';
import { useDdlDrawer } from '@/stores/ddlDrawer';
import { TreeDragPayload, TREE_DRAG_MIME } from '@/lib/dragdrop';
import { NewConnectionDialog } from './NewConnectionDialog';
import { NewObjectDialog, type NewObjectKind } from './NewObjectDialog';
import { ModalShell } from '@/components/ModalShell';

type NodeKind = 'connection' | 'database' | 'category' | 'object';

interface TreeNode {
  id: string;
  label: string;
  kind: NodeKind;
  meta?: string;
  /** 对象注释（表/视图等维护了 MS_Description / table_comment 才有） */
  comment?: string;
  connId?: string;
  /** 懒加载状态 */
  children?: TreeNode[];
  loadState?: 'idle' | 'loading' | 'loaded' | 'error';
  errorText?: string;
  /** 展开时要加载的载荷 */
  payload?: {
    connId: string;
    schema?: string;
    kind?: string;
    /** kind === 'object' 时的目标表 */
    tableRef?: { database: string; schema?: string; table: string };
  };
}

/** 设计入口文案按对象类型区分 */
function designTitle(kind?: string): string {
  return kind === 'view'
    ? '设计视图'
    : kind === 'function'
      ? '设计函数'
      : kind === 'procedure'
        ? '设计存储过程'
        : '设计表';
}

/** hover 提示用的类型名 */
function kindLabel(node: TreeNode): string {
  if (node.kind === 'object') {
    const id = node.id;
    return id.includes('/cat/view')
      ? '视图'
      : id.includes('/cat/function')
        ? '函数'
        : id.includes('/cat/procedure')
          ? '存储过程'
          : '表';
  }
  return node.kind === 'category' ? '文件夹' : node.kind === 'database' ? '数据库' : '连接';
}

export function ConnectionTree() {
  const [connections, setConnections] = useState<ConnConfig[]>([]);
  const [roots, setRoots] = useState<TreeNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  /** 鼠标是否悬停在树面板上（方向键导航作用域） */
  const [treeHover, setTreeHover] = useState(false);
  const treeRef = useRef<HTMLDivElement>(null);
  const [showNew, setShowNew] = useState(false);
  /** 新建视图/函数/存储过程的目标节点（数据库或分类节点） */
  const [newObj, setNewObj] = useState<{ node: TreeNode; kind: NewObjectKind } | null>(null);
  const [editingConn, setEditingConn] = useState<ConnConfig | null>(null);
  /** 输入框即时值（防抖前） */
  const [filterText, setFilterText] = useState('');
  /** 防抖后的实际过滤关键字（matchSubtree 用它，打字不再每键全树重算） */
  const [nodeFilter, setNodeFilter] = useState('');
  const filterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * 筛选暂停：展开节点时暂停关键字过滤（展开后能看到全部库/表/视图/函数/过程），
   * 直到用户再次修改关键词才重新匹配。
   */
  const [filterSuspended, setFilterSuspended] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [showExport, setShowExport] = useState(false);
  const [exportMode, setExportMode] = useState<'none' | 'ciphertext' | 'plaintext'>('ciphertext');

  /** 提示 5 秒自动消失 */
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flash = (n: { kind: 'ok' | 'err'; text: string }) => {
    setNotice(n);
    // 叠加提示时清掉旧定时器，避免提前清掉新提示
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setNotice(null), 5000);
  };
  useEffect(
    () => () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    },
    []
  );

  /** 导出连接配置 */
  const doExport = async (passwordMode: 'none' | 'ciphertext' | 'plaintext') => {
    setShowExport(false);
    try {
      const res = await rpc('app.pickSavePath', {
        title: '导出连接配置',
        defaultName: 'dbstudio-connections.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (!res.path) return;
      const out = await rpc('conn.export', { path: res.path, passwordMode });
      const label =
        passwordMode === 'plaintext'
          ? '含明文密码（跨机器可用，注意保密）'
          : passwordMode === 'ciphertext'
            ? '含密码（仅本机可恢复）'
            : '不含密码';
      flash({ kind: 'ok', text: `已导出 ${out.count} 个连接（${label}）→ ${res.path}` });
    } catch (e) {
      flash({ kind: 'err', text: errorMessage(e) });
    }
  };

  /** 导入连接配置（同 ID 自动换新 ID；明文密码本机重新加密） */
  const doImport = async () => {
    try {
      const res = await rpc('app.pickOpenPath', {
        title: '导入连接配置',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (!res.path) return;
      const out = await rpc('conn.import', { path: res.path });
      const parts = [`已导入 ${out.added} 个连接`];
      if (out.skipped > 0) parts.push(`跳过 ${out.skipped} 个无效项`);
      if (out.passwordsRestored > 0) parts.push(`恢复 ${out.passwordsRestored} 个密码`);
      else if (out.added > 0) parts.push('密码需重新填写');
      flash({ kind: 'ok', text: parts.join('，') });
      await reload();
    } catch (e) {
      flash({ kind: 'err', text: errorMessage(e) });
    }
  };
  const schemaVersion = useSchemaVersion((s) => s.version);
  const [stale, setStale] = useState(false);

  // DDL 执行后提示树已过期
  useEffect(() => {
    if (schemaVersion > 0) setStale(true);
  }, [schemaVersion]);

  const rebuildRoots = useCallback((conns: ConnConfig[]) => {
    setRoots(
      conns.map((c) => ({
        id: c.id,
        label: c.name,
        kind: 'connection' as const,
        meta: `${displayDbType(c.type)}${c.readOnly ? ' · 只读' : ''}`,
        connId: c.id,
        loadState: 'idle' as const,
        payload: { connId: c.id },
      }))
    );
    // 根节点全部重建 → 清空展开态，避免残留 id 指向已无 children 的节点
    //（否则显示展开箭头却既不加载也不渲染，需要点两下才能恢复）
    setExpanded(new Set());
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const conns = await rpc('conn.list', undefined);
      setConnections(conns);
      rebuildRoots(conns);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [rebuildRoots]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /* ---------------- 懒加载 ---------------- */

  const loadChildren = useCallback(async (node: TreeNode) => {
    if (node.loadState === 'loaded' || node.loadState === 'loading') return;

    setRoots((prev) => updateNode(prev, node.id, (n) => ({ ...n, loadState: 'loading' })));

    try {
      let children: TreeNode[] = [];

      if (node.kind === 'connection') {
        const dbs = await rpc('meta.databases', { connId: node.connId! });
        children = dbs.map((d: DatabaseInfo) => ({
          id: `${node.id}/db/${d.name}`,
          label: d.name,
          kind: 'database' as const,
          meta: d.compatibilityLevel ? `compat ${d.compatibilityLevel}` : undefined,
          connId: node.connId,
          loadState: 'idle' as const,
          payload: { connId: node.connId!, schema: d.name },
        }));
      } else if (node.kind === 'database') {
        // 数据库 → 对象分类
        const schema = node.payload!.schema!;
        children = [
          { id: `${node.id}/cat/table`, label: '表', kind: 'category', connId: node.connId, loadState: 'idle', payload: { connId: node.connId!, schema, kind: 'table' } },
          { id: `${node.id}/cat/view`, label: '视图', kind: 'category', connId: node.connId, loadState: 'idle', payload: { connId: node.connId!, schema, kind: 'view' } },
          { id: `${node.id}/cat/function`, label: '函数', kind: 'category', connId: node.connId, loadState: 'idle', payload: { connId: node.connId!, schema, kind: 'function' } },
          { id: `${node.id}/cat/procedure`, label: '存储过程', kind: 'category', connId: node.connId, loadState: 'idle', payload: { connId: node.connId!, schema, kind: 'procedure' } },
        ];
      } else if (node.kind === 'category') {
        const { connId, schema, kind } = node.payload!;
        const objs = await rpc('meta.objects', { connId, schema: schema!, kind });
        children = objs.map((o: DbObject) => ({
          id: `${node.id}/obj/${o.schema}.${o.name}`,
          label: o.name,
          kind: 'object' as const,
          comment: o.comment,
          meta: o.schema && o.schema !== 'dbo' ? o.schema : undefined,
          connId,
          loadState: 'loaded' as const,
          children: [],
          payload: {
            connId,
            schema: schema!,
            kind,
            tableRef: {
              database: schema!,
              schema: o.schema,
              table: o.name,
            },
          },
        }));
      }

      setRoots((prev) =>
        updateNode(prev, node.id, (n) => ({ ...n, children, loadState: 'loaded', errorText: undefined }))
      );
    } catch (e) {
      setRoots((prev) =>
        updateNode(prev, node.id, (n) => ({
          ...n,
          loadState: 'error',
          errorText: errorMessage(e),
          children: [],
        }))
      );
    }
  }, []);

  const toggle = (node: TreeNode) => {
    const isOpen = expanded.has(node.id);
    // 展开时暂停筛选：让用户看到该子树的全部内容；改关键词时重新生效
    if (!isOpen) setFilterSuspended(true);
    setExpanded((s) => {
      const next = new Set(s);
      if (isOpen) next.delete(node.id);
      else next.add(node.id);
      return next;
    });
    if (!isOpen && node.children === undefined) void loadChildren(node);
    if (!isOpen && node.loadState === 'error') void loadChildren(node);
  };

  /**
   * 关键字过滤（与渲染一致）：**子树匹配** —— 自身匹配或任一后代匹配即显示。
   * 否则库名不匹配时整棵子树被隐藏，表/视图/函数/存储过程永远搜不到。
   * kw 提到回调外只算一次（原来每个节点每次都 trim+toLowerCase）。
   */
  const kw = filterSuspended ? '' : nodeFilter.trim().toLowerCase();
  const matchSubtree = useCallback(
    (n: TreeNode): boolean => {
      if (!kw) return true;
      if (n.label.toLowerCase().includes(kw)) return true;
      return !!n.children?.some(matchSubtree);
    },
    [kw]
  );

  // 输入防抖：150ms 后才真正过滤（input value 用即时值 filterText，视觉不卡）
  useEffect(() => {
    if (filterTimerRef.current) clearTimeout(filterTimerRef.current);
    filterTimerRef.current = setTimeout(() => {
      setNodeFilter(filterText);
      setFilterSuspended(false); // 改关键词 → 重新匹配
    }, 150);
    return () => {
      if (filterTimerRef.current) clearTimeout(filterTimerRef.current);
    };
  }, [filterText]);

  /* ---------------- 键盘导航 ----------------
   * ↑↓ 切换选中；→ 展开文件夹（已展开则进首子级）；← 收起文件夹（已收起则回父级） */
  const visibleNodes = useMemo(() => {
    const items: { node: TreeNode; depth: number }[] = [];
    const list: TreeNode[] = [];
    const parentOf = new Map<string, TreeNode>();
    const walk = (nodes: TreeNode[], depth: number, parent?: TreeNode) => {
      for (const n of nodes) {
        if (parent) parentOf.set(n.id, parent);
        items.push({ node: n, depth });
        list.push(n);
        if (expanded.has(n.id) && n.children) walk(n.children.filter(matchSubtree), depth + 1, n);
      }
    };
    walk(roots, 0);
    return { items, list, parentOf };
  }, [roots, expanded, matchSubtree]);

  /** 可见行数超阈值 → 走虚拟列表（双路径：小树保留展开/收起高度动画） */
  const VIRTUAL_THRESHOLD = 500;
  const useVirtual = visibleNodes.list.length > VIRTUAL_THRESHOLD;

  /** 虚拟行高与树行一致（h-[26px]） */
  const rowVirtualizer = useVirtualizer({
    count: visibleNodes.list.length,
    getScrollElement: () => treeRef.current,
    estimateSize: () => 26,
    overscan: 8,
  });

  /** 键盘导航选中行滚入视口（虚拟模式下不滚的话选中行可能不在 DOM） */
  useEffect(() => {
    if (!selected) return;
    const idx = visibleNodes.list.findIndex((n) => n.id === selected);
    if (idx < 0) return;
    if (useVirtual) {
      rowVirtualizer.scrollToIndex(idx, { align: 'auto' });
    } else {
      treeRef.current
        ?.querySelector('.tree-row.active')
        ?.scrollIntoView({ block: 'nearest' });
    }
    // rowVirtualizer 实例每次渲染新对象，但 scrollToIndex 幂等；只跟 selected 走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, useVirtual]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) return;
      const t = e.target as HTMLElement | null;
      // 输入区 / SQL 编辑器 / 弹窗内不劫持
      if (t && typeof t.closest === 'function' && t.closest('input, textarea, select, [contenteditable="true"], .cm-editor')) return;
      if (document.querySelector('.fixed.inset-0.z-50')) return;
      // 作用域：鼠标悬停在树面板上，或焦点落在树行内
      const inTree =
        treeHover || (t && typeof t.closest === 'function' && !!t.closest('.tree-row'));
      if (!inTree) return;
      const { list, parentOf } = visibleNodes;
      if (list.length === 0) return;
      const idx = selected ? list.findIndex((n) => n.id === selected) : -1;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (idx < 0) {
          setSelected(list[e.key === 'ArrowDown' ? 0 : list.length - 1].id);
        } else {
          const next = e.key === 'ArrowDown' ? Math.min(idx + 1, list.length - 1) : Math.max(idx - 1, 0);
          setSelected(list[next].id);
        }
        return;
      }
      if (idx < 0) return;
      const node = list[idx];
      if (e.key === 'Enter') {
        e.preventDefault();
        // 对象：表/视图开数据，函数/过程开设计；文件夹：切换展开/收起
        if (node.kind === 'object') openObject(node);
        else toggle(node);
        return;
      }
      if (e.key === 'ArrowRight') {
        if (node.kind === 'object') return;
        e.preventDefault();
        if (!expanded.has(node.id)) toggle(node);
        else {
          const kids = node.children?.filter(matchSubtree);
          if (kids && kids.length > 0) setSelected(kids[0].id);
        }
      } else {
        // ArrowLeft
        if (node.kind !== 'object' && expanded.has(node.id)) {
          e.preventDefault();
          toggle(node);
        } else {
          const p = parentOf.get(node.id);
          if (p) {
            e.preventDefault();
            setSelected(p.id);
          }
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visibleNodes, selected, matchSubtree, treeHover]);

  /** 关闭连接：释放 DbHost 侧连接池（服务端连接数下降），配置保留，下次操作自动重连 */
  const closeConn = async (id: string) => {
    try {
      await rpc('conn.close', { id });
      flash({ kind: 'ok', text: '连接已关闭，数据库连接已释放（下次操作自动重连）' });
    } catch (e) {
      flash({ kind: 'err', text: errorMessage(e) });
    }
  };

  const removeConn = async (id: string) => {
    try {
      await rpc('conn.remove', { id });
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  /** 双击表对象 → 打开数据表 Tab */
  const openTableTab = (node: TreeNode) => {
    const ref = node.payload?.tableRef;
    if (!ref || !node.connId) return;
    useWorkspace.getState().openTab({
      id: `table-${node.connId}-${ref.database}-${ref.schema ?? ''}-${ref.table}`,
      title: ref.table,
      kind: 'table',
      connId: node.connId,
      sql: '',
      table: ref,
    });
  };

  /** 打开表设计器 Tab（按对象类型分流：表→列设计，视图/函数/过程→定义编辑） */
  const openDesignerTab = (node: TreeNode) => {
    const ref = node.payload?.tableRef;
    if (!ref || !node.connId) return;
    const objectKind = (node.payload?.kind as 'table' | 'view' | 'function' | 'procedure') ?? 'table';
    useWorkspace.getState().openTab({
      id: `design-${node.connId}-${ref.database}-${ref.schema ?? ''}-${ref.table}`,
      title: `${designTitle(objectKind)}: ${ref.table}`,
      kind: 'designer',
      connId: node.connId,
      sql: '',
      table: ref,
      objectKind,
    });
  };

  /** 打开对象：表/视图 → 数据页；函数/存储过程 → 设计（Tab 同 id 去重，已打开则激活） */
  const openObject = (node: TreeNode) => {
    const kind =
      (node.payload?.kind as string | undefined) ??
      (node.id.includes('/cat/function')
        ? 'function'
        : node.id.includes('/cat/procedure')
          ? 'procedure'
          : node.id.includes('/cat/view')
            ? 'view'
            : 'table');
    if (kind === 'function' || kind === 'procedure') {
      openDesignerTab(node);
    } else if (node.payload?.tableRef) {
      openTableTab(node);
    }
  };

  /** 新增表（列设计器 Tab） */
  const openNewTableTab = (node: TreeNode) => {
    const database = node.payload?.schema ?? (node.kind === 'database' ? node.label : undefined);
    if (!node.connId || !database) return;
    useWorkspace.getState().openTab({
      id: `design-new-${node.connId}-${database}-${Date.now()}`,
      title: '新建表',
      kind: 'designer',
      connId: node.connId,
      sql: '',
      table: { database, table: '' },
      isNew: true,
    });
  };

  /** 新建函数 / 存储过程（可视化设计器 Tab） */
  const openNewRoutineTab = (node: TreeNode, kind: 'function' | 'procedure') => {
    const database = node.payload?.schema ?? (node.kind === 'database' ? node.label : undefined);
    if (!node.connId || !database) return;
    useWorkspace.getState().openTab({
      id: `design-new-${kind}-${node.connId}-${database}-${Date.now()}`,
      title: kind === 'function' ? '新建函数' : '新建存储过程',
      kind: 'designer',
      connId: node.connId,
      sql: '',
      table: { database, table: '' },
      isNew: true,
      objectKind: kind,
    });
  };

  /** 打开 ER 图 Tab */
  const openErTab = (node: TreeNode, tables?: string[]) => {
    if (!node.connId) return;
    // 数据库节点自己就是库名；表节点取 tableRef.database
    const database =
      node.kind === 'database' ? node.label : node.payload?.tableRef?.database;
    if (!database) return;
    const suffix = tables ? `(${tables[0]})` : '';
    useWorkspace.getState().openTab({
      id: `er-${node.connId}-${database}-${tables?.join(',') ?? 'all'}`,
      title: `ER: ${database}${suffix}`,
      kind: 'er',
      connId: node.connId,
      database,
      sql: '',
      erTables: tables,
    });
  };

  /**
   * 新建查询（绑定连接 + 数据库上下文）。
   * 不在 SQL 里写 USE 语句 —— 数据库由查询窗口顶部的下拉控制。
   */
  const openQueryTab = (node: TreeNode, opts?: { database?: string; sql?: string }) => {
    if (!node.connId) return;
    const tabs = useWorkspace.getState().tabs;
    // 数据库节点自己就是库名
    const database = opts?.database ?? (node.kind === 'database' ? node.label : undefined);
    useWorkspace.getState().openTab({
      title: `查询 ${tabs.length + 1}`,
      kind: 'query',
      connId: node.connId,
      database,
      sql: opts?.sql ?? 'SELECT 1;\n',
    });
  };

  const copyText = (text: string) => {
    void navigator.clipboard.writeText(text);
  };

  /** 各节点的右键菜单 */
  const renderMenu = (node: TreeNode, children: React.ReactNode) => {
    const ref = node.payload?.tableRef;
    const conns = connections;

    const menuForConnection = (
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => toggle(node)}>
          <RefreshCw size={12} /> {expanded.has(node.id) ? '折叠' : '展开'}连接
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => openQueryTab(node)}>
          <FileText size={12} /> 新建查询
          <ContextMenuShortcut>⌘N</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void loadChildren(node)}>
          <RefreshCw size={12} /> 刷新
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() => {
            const c = conns.find((x) => x.id === node.connId);
            if (c) setEditingConn(c);
          }}
        >
          <Pencil size={12} /> 编辑连接
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            const c = conns.find((x) => x.id === node.connId);
            if (!c) return;
            const copy = { ...c, id: `conn-${Date.now().toString(36)}`, name: `${c.name} 副本` };
            void rpc('conn.save', copy).then(reload);
          }}
        >
          <Copy size={12} /> 复制连接
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => copyText(node.label)}>
          <Copy size={12} /> 复制连接名
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => node.connId && void closeConn(node.connId)}>
          <Unplug size={12} /> 关闭连接
        </ContextMenuItem>
        <ContextMenuItem danger onSelect={() => node.connId && void removeConn(node.connId)}>
          <Trash2 size={12} /> 删除连接
        </ContextMenuItem>
      </ContextMenuContent>
    );

    const menuForDatabase = (
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => openQueryTab(node)}>
          <FileText size={12} /> 新建查询
          <ContextMenuShortcut>⌘N</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => openNewTableTab(node)}>
          <Plus size={12} /> 新建表
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => setNewObj({ node, kind: 'view' })}>
          <Eye size={12} /> 新建视图
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => openNewRoutineTab(node, 'function')}>
          <Braces size={12} /> 新建函数
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => openNewRoutineTab(node, 'procedure')}>
          <Cog size={12} /> 新建存储过程
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => openErTab(node)}>
          <Share2 size={12} /> 生成 ER 图
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => useTransfer.getState().openWith(node.connId, node.label)}
        >
          <ArrowRightLeft size={12} /> 数据传输…
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => copyText(node.label)}>
          <Copy size={12} /> 复制库名
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => refreshNode(node)}>
          <RefreshCw size={12} /> 刷新
        </ContextMenuItem>
      </ContextMenuContent>
    );

    const menuForCategory = (
      <ContextMenuContent>
        {/* 分类文件夹按类型提供对应的新建入口 */}
        {node.payload?.kind === 'table' && (
          <ContextMenuItem onSelect={() => openNewTableTab(node)}>
            <Plus size={12} /> 新建表
          </ContextMenuItem>
        )}
        {node.payload?.kind === 'view' && (
          <ContextMenuItem onSelect={() => setNewObj({ node, kind: 'view' })}>
            <Eye size={12} /> 新建视图
          </ContextMenuItem>
        )}
        {node.payload?.kind === 'function' && (
          <ContextMenuItem onSelect={() => openNewRoutineTab(node, 'function')}>
            <Braces size={12} /> 新建函数
          </ContextMenuItem>
        )}
        {node.payload?.kind === 'procedure' && (
          <ContextMenuItem onSelect={() => openNewRoutineTab(node, 'procedure')}>
            <Cog size={12} /> 新建存储过程
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => refreshNode(node)}>
          <RefreshCw size={12} /> 刷新
        </ContextMenuItem>
      </ContextMenuContent>
    );

    const menuForObject = (
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => openTableTab(node)}>
          <Table2 size={12} /> 打开数据
          <ContextMenuShortcut>双击</ContextMenuShortcut>
        </ContextMenuItem>
        {/* PG 表设计器二期：先隐藏「设计表」，改用 SQL 窗口修改 */}
        {(node.payload?.kind !== 'table' ||
          conns.find((c) => c.id === node.connId)?.type !== 'pg') && (
          <ContextMenuItem onSelect={() => openDesignerTab(node)}>
            <Pencil size={12} /> {designTitle(node.payload?.kind)}
          </ContextMenuItem>
        )}
        <ContextMenuItem
          onSelect={() => {
            const ref = node.payload?.tableRef;
            if (ref && node.connId) {
              const t = conns.find((c) => c.id === node.connId)?.type;
              useDdlDrawer.getState().show({
                connId: node.connId,
                database: ref.database,
                schema: ref.schema,
                table: ref.table,
                dialect: t === 'mssql' ? 'mssql' : t === 'pg' ? 'pg' : 'mysql',
              });
            }
          }}
        >
          <FileCode2 size={12} /> 查看 DDL
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => openErTab(node, ref ? [ref.table] : undefined)}>
          <Share2 size={12} /> ER 图（含关联表）
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => ref && copyText(ref.table)}>
          <Copy size={12} /> 复制表名
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            if (!ref) return;
            const t = conns.find((c) => c.id === node.connId)?.type;
            const dialect = t === 'mssql' ? 'mssql' : t === 'pg' ? 'pg' : 'mysql';
            copyText(`SELECT * FROM ${qualify(dialect, ref)};`);
          }}
        >
          <Copy size={12} /> 复制 SELECT 语句
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            if (!ref) return;
            openQueryTab(node, {
              database: ref.database,
              sql: `SELECT TOP 100 * FROM ${qualify('mssql', ref)};\n`,
            });
          }}
        >
          <FileText size={12} /> 在查询中打开
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => refreshNode(node)}>
          <RefreshCw size={12} /> 刷新
        </ContextMenuItem>
      </ContextMenuContent>
    );

    const content =
      node.kind === 'connection'
        ? menuForConnection
        : node.kind === 'database'
          ? menuForDatabase
          : node.kind === 'category'
            ? menuForCategory
            : menuForObject;

    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        {content}
      </ContextMenu>
    );
  };

  const refreshNode = (node: TreeNode) => {
    setRoots((prev) =>
      updateNode(prev, node.id, (n) => ({ ...n, children: undefined, loadState: 'idle' }))
    );
    setExpanded((s) => {
      const next = new Set(s);
      // 只剪子孙展开态；节点自身保持展开（children 重载后新对象直接可见）
      for (const id of [...next]) {
        if (id.startsWith(`${node.id}/`)) next.delete(id);
      }
      return next;
    });
    void loadChildren({ ...node, children: undefined, loadState: 'idle' });
  };

  /* ---------------- 渲染 ---------------- */

  /** 单行内容（递归路径与虚拟路径共用）；inlineError=true 时错误文案嵌进行内（虚拟模式无子容器） */
  const rowContent = (node: TreeNode, depth: number, inlineError = false) => {
    const isOpen = expanded.has(node.id);
    const isSelected = selected === node.id;
    const canExpand = node.kind !== 'object';

    return (
      <div
        className={cn(
          'tree-row group flex h-[26px] cursor-default items-center gap-1 rounded px-1.5 text-xs',
          isSelected && 'active',
          node.kind === 'object' && 'cursor-grab active:cursor-grabbing'
        )}
        style={{ paddingLeft: 8 + depth * 14 }}
        title={`${kindLabel(node)} · ${node.label}${node.comment ? ` — ${node.comment}` : ''}${
          node.loadState === 'error' && node.errorText ? ` — ${node.errorText}` : ''
        }`}
        draggable={node.kind === 'object'}
        onDragStart={(e) => {
          if (node.kind !== 'object') return;
          const ref = node.payload?.tableRef;
          if (!ref || !node.connId) return;
          const payload: TreeDragPayload = {
            type: 'dbobject',
            connId: node.connId,
            database: ref.database,
            schema: ref.schema,
            name: node.label,
            objectKind: (node.payload?.kind as TreeDragPayload['objectKind']) ?? 'table',
          };
          e.dataTransfer.setData(TREE_DRAG_MIME, JSON.stringify(payload));
          e.dataTransfer.setData('text/plain', node.label);
          e.dataTransfer.effectAllowed = 'copy';
        }}
        onClick={() => {
          setSelected(node.id);
          // 鼠标左键：展开/收起（切换）
          if (canExpand) toggle(node);
        }}
        onDoubleClick={() => {
          // 表/视图 → 数据页；函数/过程 → 设计（与回车一致）
          if (node.kind === 'object') openObject(node);
        }}
      >
        {node.loadState === 'loading' ? (
          <Loader2 size={12} className="shrink-0 animate-spin text-fg-subtle" />
        ) : canExpand ? (
          isOpen ? (
            <ChevronDown size={12} className="shrink-0 text-fg-subtle" />
          ) : (
            <ChevronRight size={12} className="shrink-0 text-fg-subtle" />
          )
        ) : (
          <span className="w-3 shrink-0" />
        )}

        {node.kind === 'connection' && <Server size={13} className="shrink-0 text-accent" />}
        {node.kind === 'database' && <Database size={13} className="shrink-0 text-success/80" />}
        {node.kind === 'category' && <Folder size={13} className="shrink-0 text-warning/80" />}
        {node.kind === 'object' &&
          (node.id.includes('/cat/view') ? (
            <Eye size={13} className="shrink-0 text-fg-muted" />
          ) : node.id.includes('/cat/function') ? (
            <Braces size={13} className="shrink-0 text-fg-muted" />
          ) : node.id.includes('/cat/procedure') ? (
            <Cog size={13} className="shrink-0 text-fg-muted" />
          ) : (
            <Table2 size={13} className="shrink-0 text-fg-muted" />
          ))}

        <span className="min-w-0 truncate text-fg">{node.label}</span>
        {inlineError && node.loadState === 'error' && node.errorText ? (
          <span className="flex min-w-0 items-center gap-1 truncate text-2xs text-danger">
            <AlertCircle size={11} className="shrink-0" />
            <span className="truncate selectable">{node.errorText}</span>
          </span>
        ) : (
          node.comment && (
            <span
              className="min-w-0 max-w-[45%] shrink truncate text-2xs text-fg-subtle"
              title={node.comment}
            >
              {node.comment}
            </span>
          )
        )}
        {node.meta && (
          <span className="ml-auto shrink-0 text-2xs text-fg-subtle">{node.meta}</span>
        )}
      </div>
    );
  };

  const renderNode = (node: TreeNode, depth: number) => {
    const isOpen = expanded.has(node.id);

    return (
      <div key={node.id}>
        {renderMenu(node, rowContent(node, depth))}

        {/* 子级：grid-rows 0fr↔1fr 高度过渡（展开/收起动画） */}
        <div className="anim-collapse" style={{ gridTemplateRows: isOpen ? '1fr' : '0fr' }}>
          <div className="overflow-hidden">
            {node.loadState === 'error' && (
              <div
                className="flex items-start gap-1 py-1 pr-2 text-2xs text-danger"
                style={{ paddingLeft: 8 + (depth + 1) * 14 }}
              >
                <AlertCircle size={11} className="mt-0.5 shrink-0" />
                <span className="selectable">{node.errorText}</span>
              </div>
            )}

            {node.children
              ?.filter(matchSubtree)
              .map((c) => renderNode(c, depth + 1))}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
        <span className="text-xs font-medium text-fg-muted">连接</span>
        <div className="ml-auto flex items-center gap-0.5">
          <Button variant="ghost" size="icon" title="导入连接配置（不含密码）" onClick={() => void doImport()}>
            <Upload size={14} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            title="导出连接配置（不含密码）"
            disabled={connections.length === 0}
            onClick={() => setShowExport(true)}
          >
            <Download size={14} />
          </Button>
          <Button variant="ghost" size="icon" title="新建连接" onClick={() => setShowNew(true)}>
            <Plus size={14} />
          </Button>
          <Button variant="ghost" size="icon" title="刷新" onClick={() => void reload()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : undefined} />
          </Button>
        </div>
      </div>

      {/* 导入/导出结果提示 */}
      {notice && (
        <div
          className={cn(
            'anim-slide-in-down flex items-center gap-1.5 border-b border-border px-2 py-1.5 text-2xs',
            notice.kind === 'ok' ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger'
          )}
        >
          {notice.kind === 'ok' ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
          <span className="selectable">{notice.text}</span>
        </div>
      )}

      <div
        ref={treeRef}
        className="min-h-0 flex-1 overflow-y-auto py-1"
        onMouseEnter={() => setTreeHover(true)}
        onMouseLeave={() => setTreeHover(false)}
      >
        {stale && (
          <button
            className="mx-2 mb-1 flex w-[calc(100%-16px)] items-center gap-1.5 rounded border border-warning/40 bg-warning/10 px-2 py-1.5 text-2xs text-warning hover:bg-warning/15"
            onClick={() => {
              setStale(false);
              void reload();
            }}
          >
            <AlertTriangle size={11} /> 结构已变更，点击刷新连接树
          </button>
        )}
        {loading && connections.length === 0 ? (
          <div className="flex items-center justify-center py-8 text-fg-subtle">
            <Loader2 size={16} className="animate-spin" />
          </div>
        ) : error ? (
          <div className="px-3 py-2 text-xs text-danger">{error}</div>
        ) : connections.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-2">
              <KeyRound size={18} className="text-fg-subtle" />
            </div>
            <div>
              <p className="text-xs font-medium text-fg">还没有连接</p>
              <p className="mt-1 text-2xs leading-relaxed text-fg-subtle">
                新建连接后即可在左侧浏览数据库对象
              </p>
            </div>
            <Button size="sm" onClick={() => setShowNew(true)}>
              <Plus size={13} /> 新建连接
            </Button>
          </div>
        ) : useVirtual ? (
          /* 虚拟列表路径（>500 可见行）：拍平渲染，只挂视口内的行；无展开高度动画 */
          <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
            {rowVirtualizer.getVirtualItems().map((vi) => {
              const item = visibleNodes.items[vi.index];
              if (!item) return null;
              const { node, depth } = item;
              return (
                <div
                  key={node.id}
                  className="absolute left-0 right-0"
                  style={{ top: vi.start, height: 26 }}
                >
                  {renderMenu(node, rowContent(node, depth, true))}
                </div>
              );
            })}
          </div>
        ) : (
          roots.map((n) => renderNode(n, 0))
        )}
      </div>

      {/* 实时过滤库/表/视图/函数；展开节点时暂停，改关键词重新生效（150ms 防抖） */}
      <div className="shrink-0 border-t border-border px-2 py-1.5">
        <input
          placeholder="过滤库 / 表 / 视图 / 函数…"
          value={filterText}
          title={
            filterSuspended && filterText
              ? '展开节点后已暂停筛选（显示全部内容）；修改关键词重新生效'
              : undefined
          }
          className={cn(
            'input h-7 text-xs',
            filterSuspended && filterText && 'opacity-60'
          )}
          onChange={(e) => {
            setFilterText(e.target.value); // 即时回显；真正过滤在防抖 effect 里
          }}
        />
      </div>

      <NewConnectionDialog
        open={showNew}
        onClose={() => setShowNew(false)}
        onSaved={() => {
          setShowNew(false);
          void reload();
        }}
      />

      <NewObjectDialog
        open={!!newObj}
        onClose={() => setNewObj(null)}
        connId={newObj?.node.connId ?? ''}
        database={newObj?.node.payload?.schema ?? newObj?.node.label ?? ''}
        dialect={
          connections.find((c) => c.id === newObj?.node.connId)?.type === 'mysql'
            ? 'mysql'
            : 'mssql'
        }
        kind={newObj?.kind ?? 'view'}
        onCreated={() => {
          // 展开目标（分类/库）并刷新，让新建对象立即可见
          if (!newObj) return;
          setExpanded((s) => new Set(s).add(newObj.node.id));
          refreshNode(newObj.node);
        }}
      />

      {/* 导出选项 */}
      <ModalShell open={showExport} onClose={() => setShowExport(false)} panelClass="w-[420px]">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <h2 className="text-sm font-semibold text-fg">导出连接配置</h2>
              <button className="rounded p-1 text-fg-subtle hover:bg-surface-2" onClick={() => setShowExport(false)}>
                <X size={14} />
              </button>
            </div>
            <div className="space-y-3 px-4 py-4">
              <p className="text-xs text-fg-muted">
                导出 {connections.length} 个连接的配置为 JSON 文件。
              </p>
              <div className="space-y-2">
                {(
                  [
                    ['none', '不含密码', '导入后需重新填写'],
                    ['ciphertext', '加密导出（推荐）', '本机加密密文，同机导入自动恢复；跨机器无效'],
                    ['plaintext', '明文密码', '跨机器直接可用；文件泄露即所有密码泄露'],
                  ] as const
                ).map(([mode, title, desc]) => (
                  <label
                    key={mode}
                    className={cn(
                      'flex cursor-pointer items-start gap-2 rounded border p-2.5',
                      exportMode === mode
                        ? mode === 'plaintext'
                          ? 'border-danger/50 bg-danger/5'
                          : 'border-accent/50 bg-accent/5'
                        : 'border-border'
                    )}
                  >
                    <input
                      type="radio"
                      name="export-mode"
                      className="mt-0.5 accent-accent"
                      checked={exportMode === mode}
                      onChange={() => setExportMode(mode)}
                    />
                    <span className="text-xs text-fg-muted">
                      <span className={cn('text-fg', mode === 'plaintext' && 'text-danger')}>
                        {title}
                      </span>
                      <span className="mt-0.5 block text-2xs text-fg-subtle">{desc}</span>
                    </span>
                  </label>
                ))}
              </div>
              {exportMode === 'plaintext' && (
                <div className="flex items-start gap-1.5 rounded border border-danger/40 bg-danger/5 px-2.5 py-2 text-2xs text-danger">
                  <AlertTriangle size={11} className="mt-0.5 shrink-0" />
                  <span>
                    明文密码会直接写入 JSON。请确认文件不会被分享或上传到不可信的地方，
                    传输后建议删除本地副本。
                  </span>
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
              <Button variant="outline" size="sm" onClick={() => setShowExport(false)}>
                取消
              </Button>
              <Button
                size="sm"
                variant={exportMode === 'plaintext' ? 'danger' : 'default'}
                onClick={() => void doExport(exportMode)}
              >
                <Download size={12} /> 导出
              </Button>
            </div>
      </ModalShell>
      <NewConnectionDialog
        open={!!editingConn}
        editing={editingConn ?? undefined}
        onClose={() => setEditingConn(null)}
        onSaved={() => {
          setEditingConn(null);
          void reload();
        }}
      />
    </div>
  );
}

/** 不可变更新指定 id 的节点 */
function updateNode(
  nodes: TreeNode[],
  id: string,
  fn: (n: TreeNode) => TreeNode
): TreeNode[] {
  return nodes.map((n) => {
    if (n.id === id) return fn(n);
    if (n.children && n.children.length > 0) {
      const next = updateNode(n.children, id, fn);
      return next === n.children ? n : { ...n, children: next };
    }
    return n;
  });
}

