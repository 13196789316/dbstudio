/**
 * SQL 语法高亮配色（CodeMirror HighlightStyle）
 * 关键字/字符串/注释/数字/类型/函数 分色，颜色走主题变量或双主题通用色。
 */
import { HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

export const sqlHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, color: '#2563eb', fontWeight: '600' },
  { tag: [t.string, t.special(t.string)], color: '#16a34a' },
  {
    tag: [t.comment, t.lineComment, t.blockComment],
    color: 'rgb(var(--c-fg-subtle))',
    fontStyle: 'italic',
  },
  { tag: [t.number, t.bool, t.null], color: '#d97706' },
  { tag: t.operator, color: 'rgb(var(--c-fg-muted))' },
  { tag: [t.typeName, t.className], color: '#7c3aed' },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName)],
    color: '#0891b2',
  },
  { tag: t.variableName, color: 'rgb(var(--c-fg))' },
  { tag: t.punctuation, color: 'rgb(var(--c-fg-muted))' },
  { tag: [t.regexp, t.escape], color: '#dc2626' },
]);
