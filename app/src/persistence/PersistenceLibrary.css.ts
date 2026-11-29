import { style } from '@vanilla-extract/css';

/** Library aside (作品と文書). The outline panel is its only host, so these values are the combined desktop cascade. */
export const aside = style({ minWidth: '0', display: 'grid', gap: '1rem', padding: '0 0 28px' });

/** Top-level sections of the aside: flat rows separated by a folio rule. */
export const panel = style({
  padding: '14px 0 18px',
  border: '0',
  borderBlockEnd: '1px solid var(--folio-edge)',
  borderRadius: '0',
  background: 'transparent',
  boxShadow: 'none',
});

/** 続きから panel, a nested section inside the continue details. */
export const continuePanel = style({
  display: 'grid',
  gap: '0.55rem',
  padding: '0.9rem 0 1.3rem',
  border: '1px solid var(--line)',
  borderRadius: '0.65rem',
  background: 'var(--paper)',
});

export const heading = style({ margin: '0 0 10px', font: '500 15px/1.5 var(--manuscript-serif, serif)' });

export const form = style({ display: 'grid', gap: '0.45rem', marginBlockStart: '12px' });

export const summary = style({ minBlockSize: '36px', color: 'var(--muted)', fontSize: '11px' });

export const select = style({
  width: '100%',
  minWidth: '0',
  minHeight: '2.75rem',
  padding: '0.4rem',
  border: '1px solid var(--input-border)',
  borderRadius: '0.35rem',
  color: 'var(--ink)',
  background: 'var(--paper)',
  font: 'inherit',
});

export const breadcrumb = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: '3px',
  marginBlock: '8px',
  color: 'var(--muted)',
  fontSize: '11px',
});

export const breadcrumbAction = style({ fontSize: '11px' });
export const searchLabel = style({ display: 'block', marginBlockStart: '10px', color: 'var(--muted)', fontSize: '11px' });

/** Outline search field: a full-width text field, taller than the other fields of the outline. */
export const searchInput = style({
  width: '100%',
  minWidth: '0',
  minHeight: '34px',
  marginBlockStart: '4px',
  padding: '0.55rem 0.7rem',
  border: '1px solid var(--input-border)',
  borderRadius: '0.35rem',
  color: 'var(--ink)',
  background: 'var(--paper)',
  font: 'inherit',
});
