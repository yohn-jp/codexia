import { style } from '@vanilla-extract/css';

/** Revision conflict: the author's recovered draft and the latest PostgreSQL version, side by side. */
export const panel = style({
  padding: '1rem',
  border: '1px solid var(--line)',
  borderRadius: '0.65rem',
  background: 'var(--paper)',
});

export const comparison = style({ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.6rem' });

export const comparisonColumn = style({ minWidth: '0' });

export const text = style({
  maxHeight: '18rem',
  overflow: 'auto',
  padding: '0.7rem',
  border: '1px solid var(--line)',
  borderRadius: '0.35rem',
  background: 'var(--surface-subtle)',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});

export const action = style({ margin: '0 0.5rem 0.5rem 0' });
