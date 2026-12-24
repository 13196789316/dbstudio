import { create } from 'zustand';

export interface TableRef {
  database: string;
  schema?: string;
  table: string;
}

export interface EditorTab {
  id: string;
  title: string;
  kind: 'query' | 'table' | 'designer' | 'er';
  connId?: string;
  sql: string;
  dirty: boolean;
  /** kind === 'table' 时的目标表 */
  table?: TableRef;
  /** kind === 'designer' 且为新建表模式 */
  isNew?: boolean;
  /** kind === 'designer' 时的对象类型（表走列设计器，视图/函数/过程走定义编辑器） */
  objectKind?: 'table' | 'view' | 'function' | 'procedure';
  /** 查询窗口当前激活的数据库（顶部下拉，SQL 里不写 USE） */
  database?: string;
  /** kind === 'er' 时只画这些表（不传则自动选取） */
  erTables?: string[];
}

interface WorkspaceState {
  tabs: EditorTab[];
  activeTabId: string | null;
  sidebarWidth: number;

  openTab: (tab: Omit<EditorTab, 'id' | 'dirty'> & { id?: string }) => string;
  closeTab: (id: string) => void;
  setActive: (id: string) => void;
  updateSql: (id: string, sql: string) => void;
  setTabDatabase: (id: string, database: string | undefined) => void;
  setTabConn: (id: string, connId: string | undefined) => void;
  setSidebarWidth: (w: number) => void;
}

let seq = 0;

export const useWorkspace = create<WorkspaceState>((set, get) => ({
  tabs: [],
  activeTabId: null,
  sidebarWidth: 260,

  openTab(partial) {
    const id = partial.id ?? `tab-${++seq}`;
    const exists = get().tabs.find((t) => t.id === id);
    if (exists) {
      set({ activeTabId: id });
      return id;
    }
    const tab: EditorTab = { ...partial, id, dirty: false };
    set((s) => ({ tabs: [...s.tabs, tab], activeTabId: id }));
    return id;
  },

  closeTab(id) {
    set((s) => {
      const tabs = s.tabs.filter((t) => t.id !== id);
      const activeTabId =
        s.activeTabId === id ? (tabs.length ? tabs[tabs.length - 1].id : null) : s.activeTabId;
      return { tabs, activeTabId };
    });
  },

  setActive(id) {
    set({ activeTabId: id });
  },

  updateSql(id, sql) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, sql, dirty: true } : t)),
    }));
  },

  setTabDatabase(id, database) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, database } : t)),
    }));
  },

  /** 绑定/更换连接：同时清掉旧的数据库上下文 */
  setTabConn(id, connId) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, connId, database: undefined } : t)),
    }));
  },

  setSidebarWidth(w) {
    set({ sidebarWidth: Math.min(520, Math.max(180, w)) });
  },
}));
