import { forwardRef, memo, useEffect, useImperativeHandle, useRef } from 'react';
import { EditorState, Compartment } from '@codemirror/state';
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  autocompletion,
  completionKeymap,
  closeBrackets,
  closeBracketsKeymap,
} from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { syntaxHighlighting } from '@codemirror/language';
import { sqlHighlightStyle } from '@/lib/sqlHighlight';
import {
  sql,
  MySQL,
  PostgreSQL,
  StandardSQL,
  type SQLDialect,
} from '@codemirror/lang-sql';
import { format as formatSql } from 'sql-formatter';
import { resolveExecutable } from './statements';
import { readTreeDragPayload, TREE_DRAG_MIME } from '@/lib/dragdrop';

export interface EditorCatalog {
  /** schema/table → 列 */
  tables: Record<string, string[]>;
  defaultSchema?: string;
}

export interface SqlEditorProps {
  value: string;
  onChange: (v: string) => void;
  dialect: 'mysql' | 'mssql' | 'pg';
  catalog?: EditorCatalog;
  /** ⌘⏎：执行选中或当前语句 */
  onExecute?: (text: string, kind: 'selection' | 'statement' | 'all') => void;
  /** ⌘E：预估执行计划 */
  onExplain?: () => void;
  /** 出错行列高亮 */
  errorLine?: number | null;
}

const baseTheme = EditorView.theme({
  '&': { height: '100%' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono, ui-monospace, Menlo, monospace)',
    fontSize: 'var(--sql-font-size, 12.5px)',
    lineHeight: '1.6',
  },
  '.cm-content': {
    color: 'rgb(var(--c-fg))',
    caretColor: 'rgb(var(--c-accent))',
    padding: '8px 0',
  },
  '.cm-gutters': {
    backgroundColor: 'rgb(var(--c-surface))',
    color: 'rgb(var(--c-fg-subtle))',
    borderRight: '1px solid rgb(var(--c-border))',
  },
  '.cm-activeLine': { backgroundColor: 'rgb(var(--c-surface-2) / 0.6)' },
  '.cm-activeLineGutter': { backgroundColor: 'rgb(var(--c-surface-2))' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'rgb(var(--c-accent) / 0.22)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'rgb(var(--c-accent))',
    // 平滑光标：短距跟手、跳转/补全接受后滑到位（动效关闭/减弱动态时被全局规则压为瞬时）
    transition: 'transform 0.12s cubic-bezier(0.2, 0.7, 0.25, 1), left 0.12s ease-out, top 0.12s ease-out',
  },
  '.cm-tooltip': {
    backgroundColor: 'rgb(var(--c-surface))',
    border: '1px solid rgb(var(--c-border))',
    borderRadius: '6px',
    boxShadow: '0 8px 24px -8px rgb(0 0 0 / 0.4)',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'rgb(var(--c-accent) / 0.18)',
    color: 'rgb(var(--c-fg))',
  },
  '.cm-completionLabel': { color: 'rgb(var(--c-fg))' },
  '.cm-completionDetail': { color: 'rgb(var(--c-fg-subtle))', fontStyle: 'normal' },
});

export interface SqlEditorHandle {
  format: () => void;
  selectAll: () => void;
  getSelection: () => string;
  focus: () => void;
  /** 在光标处插入文本（拖拽表名进来用） */
  insert: (text: string) => void;
}

// memo：流式取数期间父级高频重渲时，编辑器 DOM 不跟着 reconcile
// （CodeMirror 自身增量渲染，外层只需在 value/dialect/catalog 变化时响应）
export const SqlEditor = memo(
  forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
    { value, onChange, dialect, catalog, onExecute, onExplain, errorLine },
    ref
  ) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onExecuteRef = useRef(onExecute);
  const onExplainRef = useRef(onExplain);
  const dialectRef = useRef(dialect);
  const langComp = useRef(new Compartment());

  onChangeRef.current = onChange;
  onExecuteRef.current = onExecute;
  onExplainRef.current = onExplain;
  dialectRef.current = dialect;

  useImperativeHandle(ref, () => ({
    format: () => {
      const view = viewRef.current;
      if (!view) return;
      try {
        const formatted = formatSql(view.state.doc.toString(), {
          language: dialectRef.current === 'mysql' ? 'mysql' : 'tsql',
          keywordCase: 'upper',
          linesBetweenQueries: 1,
        });
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: formatted },
        });
      } catch {
        /* 语法不完整时静默 */
      }
    },
    selectAll: () => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      view.focus();
    },
    getSelection: () => {
      const view = viewRef.current;
      if (!view) return '';
      const { from, to } = view.state.selection.main;
      return view.state.sliceDoc(from, to);
    },
    insert: (text: string) => {
      const view = viewRef.current;
      if (!view) return;
      const { from, to } = view.state.selection.main;
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      });
      view.focus();
    },
    focus: () => viewRef.current?.focus(),
  }));

  // 首次创建
  useEffect(() => {
    if (!hostRef.current) return;

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        history(),
        closeBrackets(),
        autocompletion({ activateOnTyping: true }),
        highlightSelectionMatches(),
        syntaxHighlighting(sqlHighlightStyle),
        keymap.of([
          {
            key: 'Mod-Enter',
            run: (view) => {
              const { from, to } = view.state.selection.main;
              const text = view.state.doc.toString();
              const ex = resolveExecutable(text, from, to);
              onExecuteRef.current?.(ex.text, ex.kind);
              return true;
            },
          },
          {
            key: 'Mod-Shift-Enter',
            run: (view) => {
              onExecuteRef.current?.(view.state.doc.toString(), 'all');
              return true;
            },
          },
          {
            key: 'Mod-e',
            run: () => {
              onExplainRef.current?.();
              return true;
            },
          },
          {
            key: 'Mod-Shift-f',
            run: (view) => {
              try {
                const formatted = formatSql(view.state.doc.toString(), {
                  language: dialect === 'mysql' ? 'mysql' : 'tsql',
                  keywordCase: 'upper',
                  linesBetweenQueries: 1,
                });
                view.dispatch({
                  changes: {
                    from: 0,
                    to: view.state.doc.length,
                    insert: formatted,
                  },
                });
              } catch {
                /* 格式化失败（语法不完整）时静默 */
              }
              return true;
            },
          },
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...completionKeymap,
          ...searchKeymap,
          indentWithTab,
        ]),
        langComp.current.of(makeLang(dialect, catalog)),
        baseTheme,
        EditorView.updateListener.of((u) => {
          if (u.docChanged) onChangeRef.current(u.state.doc.toString());
        }),
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    return () => view.destroy();
    // 仅首次创建；后续更新走 dispatch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 方言 / 补全目录变化 → 重配语言
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: langComp.current.reconfigure(makeLang(dialect, catalog)),
    });
  }, [dialect, catalog]);

  // 外部 value 变化（切换 Tab）→ 同步文档
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }
  }, [value]);

  // 错误行高亮
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !errorLine) return;
    const line = view.state.doc.line(Math.min(errorLine, view.state.doc.lines));
    view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    });
  }, [errorLine]);

  return (
    <div
      ref={hostRef}
      className="h-full min-h-0 overflow-hidden bg-surface"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(TREE_DRAG_MIME)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={(e) => {
        const payload = readTreeDragPayload(e.dataTransfer);
        if (!payload) return;
        e.preventDefault();
        e.stopPropagation(); // 别让容器再处理一次
        const view = viewRef.current;
        if (!view) return;
        // 插到松手处；拿不到坐标就用光标
        const pos =
          view.posAtCoords({ x: e.clientX, y: e.clientY }) ??
          view.state.selection.main.from;
        view.dispatch({
          changes: { from: pos, to: pos, insert: payload.name },
          selection: { anchor: pos + payload.name.length },
        });
        view.focus();
      }}
    />
  );
})
);

function makeLang(dialect: 'mysql' | 'mssql' | 'pg', catalog?: EditorCatalog) {
  const d: SQLDialect =
    dialect === 'mysql' ? MySQL : dialect === 'pg' ? PostgreSQL : StandardSQL;
  return sql({
    dialect: d,
    schema: catalog?.tables,
    defaultSchema: catalog?.defaultSchema,
    upperCaseKeywords: true,
  });
}
