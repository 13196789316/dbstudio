/**
 * SQL 代码盒：CodeMirror 6 + 语法高亮。
 * 有 onChange 可编辑（历史撤销/行号），无则只读展示（DDL 预览等）。
 */
import { useEffect, useRef } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, lineNumbers, keymap, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { sql, MySQL, PostgreSQL, StandardSQL } from '@codemirror/lang-sql';
import { syntaxHighlighting } from '@codemirror/language';
import { cn } from '@dbstudio/ui-kit';
import { sqlHighlightStyle } from '@/lib/sqlHighlight';

interface Props {
  value: string;
  /** 传入则可编辑 */
  onChange?: (v: string) => void;
  dialect?: 'mssql' | 'mysql' | 'pg';
  className?: string;
  /** 固定高度并内部滚动；不传则随内容撑高 */
  fit?: boolean;
  minHeight?: number;
}

export function SqlCode({
  value,
  onChange,
  dialect = 'mssql',
  className,
  fit,
  minHeight = 80,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const editable = !!onChange;

  useEffect(() => {
    if (!hostRef.current) return;
    const d = dialect === 'mysql' ? MySQL : dialect === 'pg' ? PostgreSQL : StandardSQL;
    const view = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: [
          ...(editable
            ? [lineNumbers(), history(), keymap.of([...defaultKeymap, ...historyKeymap])]
            : []),
          drawSelection(),
          sql({ dialect: d, upperCaseKeywords: true }),
          syntaxHighlighting(sqlHighlightStyle),
          EditorView.updateListener.of((u) => {
            if (u.docChanged && onChangeRef.current) onChangeRef.current(u.state.doc.toString());
          }),
          EditorView.editable.of(editable),
          EditorView.theme({
            '&': { height: fit ? '100%' : 'auto' },
            '.cm-scroller': {
              fontFamily: 'var(--font-mono, ui-monospace, Menlo, monospace)',
              fontSize: 'var(--sql-font-size, 12.5px)',
              lineHeight: '1.6',
            },
            '.cm-content': {
              color: 'rgb(var(--c-fg))',
              caretColor: 'rgb(var(--c-accent))',
              padding: '6px 0',
            },
            '.cm-gutters': {
              backgroundColor: 'transparent',
              color: 'rgb(var(--c-fg-subtle))',
              border: 'none',
            },
            '&.cm-focused': { outline: 'none' },
            '.cm-cursor, .cm-dropCursor': {
              transition:
                'transform 0.12s cubic-bezier(0.2, 0.7, 0.25, 1), left 0.12s ease-out, top 0.12s ease-out',
            },
          }),
        ],
      }),
      parent: hostRef.current,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // 仅挂载一次；dialect 变化时重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editable, dialect, fit]);

  // 外部 value 变化（如刷新加载定义）→ 同步进编辑器
  useEffect(() => {
    const view = viewRef.current;
    if (view && view.state.doc.toString() !== value) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
    }
  }, [value]);

  return (
    <div
      ref={hostRef}
      className={cn('min-h-0 overflow-hidden rounded-md border border-border bg-surface', className)}
      style={{ minHeight }}
    />
  );
}
