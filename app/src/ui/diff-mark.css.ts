import { styleVariants } from '@vanilla-extract/css';

/** Inline revision highlights on theme tokens; the underline keeps the change visible without relying on hue. */
export const diffMark = styleVariants({
  add: { color: 'var(--ink)', background: 'var(--diff-add)', boxShadow: 'inset 0 -2px 0 var(--accent)' },
  remove: { color: 'var(--ink)', background: 'var(--diff-remove)', boxShadow: 'inset 0 -2px 0 var(--accent)' },
});
