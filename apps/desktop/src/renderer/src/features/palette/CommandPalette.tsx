/**
 * 命令面板（⌘K）：动作 / 已开 Tab / 查询历史 / 收藏，键盘优先（spec §7）
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  ArrowRightLeft,
  FileText,
  Clock,
  Star,
  Moon,
  Plus,
  Keyboard,
  Table2,
  Command,
} from 'lucide-react';
import { cn } from '@dbstudio/ui-kit';
import { useWorkspace } from '@/stores/workspace';
import { useTheme } from '@/stores/theme';
import { useTransfer } from '@/stores/transfer';

export interface PaletteItem {
  id: string;
  title: string;
  subtitle?: string;
  group: '动作' | 'Tab' | '历史' | '收藏';
  icon: React.ReactNode;
  run: () => void;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 初始过滤词（如 'history:'） */
  initialQuery?: string;
  onShowShortcuts: () => void;
}

function fuzzy(q: string, text: string): boolean {
  if (!q) return true;
  const t = text.toLowerCase();
  let i = 0;
  for (const ch of q.toLowerCase()) {
    const hit = t.indexOf(ch, i);
    if (hit === -1) return false;
    i = hit + 1;
  }
  return true;
}

export function CommandPalette({ open, onClose, initialQuery = '', onShowShortcuts }: Props) {
  const [query, setQuery] = useState(initialQuery);
  const [cursor, setCursor] = useState(0);
  const [history, setHistory] = useState<
    { sql: string; executedAt: number; success: boolean; connectionId: string }[]
  >([]);
  const [favorites, setFavorites] = useState<
    { id: string; name: string; sql: string; connectionId?: string }[]
  >([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const tabs = useWorkspace((s) => s.tabs);
  const openTab = useWorkspace((s) => s.openTab);
  const setActive = useWorkspace((s) => s.setActive);
  const setTheme = useTheme((s) => s.setMode);

  useEffect(() => {
    if (!open) return;
    setQuery(initialQuery);
    setCursor(0);
    void window.dbapi.historyList(50).then((rows) => {
      setHistory(rows as never);
    });
    void window.dbapi.favoritesList().then(setFavorites);
    setTimeout(() => inputRef.current?.focus(), 10);
  }, [open, initialQuery]);

  const items: PaletteItem[] = useMemo(() => {
    const out: PaletteItem[] = [];

    // 动作
    out.push({
      id: 'act:new-query',
      title: '新建查询',
      subtitle: '⌘N',
      group: '动作',
      icon: <Plus size={13} />,
      run: () => {
        openTab({ title: `查询 ${tabs.length + 1}`, kind: 'query', sql: 'SELECT 1;\n' });
        onClose();
      },
    });
    out.push({
      id: 'act:theme',
      title: '切换主题（浅色 / 深色 / 跟随系统）',
      group: '动作',
      icon: <Moon size={13} />,
      run: () => {
        const order = ['light', 'dark', 'system'] as const;
        const cur = useTheme.getState().mode;
        setTheme(order[(order.indexOf(cur) + 1) % 3]);
        onClose();
      },
    });
    out.push({
      id: 'act:transfer',
      title: '数据传输…',
      subtitle: '跨连接/跨库搬表',
      group: '动作',
      icon: <ArrowRightLeft size={13} />,
      run: () => {
        useTransfer.getState().openWith();
        onClose();
      },
    });
    out.push({
      id: 'act:shortcuts',
      title: '键盘快捷键',
      subtitle: '⌘/',
      group: '动作',
      icon: <Keyboard size={13} />,
      run: () => {
        onShowShortcuts();
        onClose();
      },
    });

    // Tab
    for (const t of tabs) {
      out.push({
        id: `tab:${t.id}`,
        title: t.title,
        subtitle: t.kind === 'table' ? '数据表' : t.kind === 'designer' ? '表设计器' : '查询',
        group: 'Tab',
        icon: t.kind === 'query' ? <FileText size={13} /> : <Table2 size={13} />,
        run: () => {
          setActive(t.id);
          onClose();
        },
      });
    }

    // 历史
    history.slice(0, 30).forEach((h, i) => {
      out.push({
        id: `hist:${i}`,
        title: h.sql.replace(/\s+/g, ' ').slice(0, 80),
        subtitle: `${h.success ? '✓' : '✗'} ${new Date(h.executedAt).toLocaleString()}`,
        group: '历史',
        icon: <Clock size={13} />,
        run: () => {
          openTab({
            title: '历史查询',
            kind: 'query',
            connId: h.connectionId,
            sql: h.sql,
          });
          onClose();
        },
      });
    });

    // 收藏
    favorites.forEach((f) => {
      out.push({
        id: `fav:${f.id}`,
        title: f.name,
        subtitle: f.sql.replace(/\s+/g, ' ').slice(0, 60),
        group: '收藏',
        icon: <Star size={13} />,
        run: () => {
          openTab({
            title: f.name,
            kind: 'query',
            connId: f.connectionId,
            sql: f.sql,
          });
          onClose();
        },
      });
    });

    return out;
  }, [tabs, history, favorites, openTab, setActive, setTheme, onClose, onShowShortcuts]);

  const filtered = useMemo(() => {
    const q = query.replace(/^(history|fav|action|tab):\s*/i, (m) =>
      m.toLowerCase().startsWith('history') ? '' : m
    );
    const groupFilter = /^(history|收藏|action|tab):/i.exec(query)?.[1]?.toLowerCase();
    return items
      .filter((it) => {
        if (groupFilter === 'history' && it.group !== '历史') return false;
        if (groupFilter === 'tab' && it.group !== 'Tab') return false;
        return fuzzy(q, it.title) || fuzzy(q, it.subtitle ?? '');
      })
      .slice(0, 60);
  }, [items, query]);

  useEffect(() => setCursor(0), [query]);

  // 滚动到高亮项
  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-idx="${cursor}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  if (!open) return null;

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(c + 1, filtered.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      filtered[cursor]?.run();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-[12vh]" onClick={onClose}>
      <div
        className="flex max-h-[60vh] w-[560px] flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <Search size={14} className="shrink-0 text-fg-subtle" />
          <input
            ref={inputRef}
            className="flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-fg-subtle"
            placeholder="搜索命令、Tab、历史、收藏…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
          />
          <kbd className="rounded border border-border bg-surface-2 px-1 text-2xs text-fg-subtle">ESC</kbd>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto py-1">
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-fg-subtle">没有匹配项</div>
          ) : (
            filtered.map((it, i) => (
              <div
                key={it.id}
                data-idx={i}
                className={cn(
                  'flex cursor-default items-center gap-2.5 px-3 py-1.5 text-xs',
                  i === cursor ? 'bg-accent/12 text-fg' : 'text-fg-muted hover:bg-surface-2'
                )}
                onMouseEnter={() => setCursor(i)}
                onClick={() => it.run()}
              >
                <span className={cn('shrink-0', i === cursor ? 'text-accent' : 'text-fg-subtle')}>
                  {it.icon}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-fg">{it.title}</span>
                  {it.subtitle && (
                    <span className="block truncate text-2xs text-fg-subtle">{it.subtitle}</span>
                  )}
                </span>
                <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-2xs text-fg-subtle">
                  {it.group}
                </span>
              </div>
            ))
          )}
        </div>

        <div className="flex items-center gap-3 border-t border-border bg-surface-2 px-3 py-1.5 text-2xs text-fg-subtle">
          <span>↑↓ 选择</span>
          <span>⏎ 执行</span>
          <span>ESC 关闭</span>
          <span className="ml-auto flex items-center gap-1">
            <Command size={10} /> dbstudio 命令面板
          </span>
        </div>
      </div>
    </div>
  );
}
