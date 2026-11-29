import { style } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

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
  minHeight: '2.65rem',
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

export const searchLabel = style({ display: 'block', marginBlockStart: '10px', color: 'var(--muted)', fontSize: '11px' });

// Residual: PersistenceLegacyDraftImport is rendered inside this aside and keeps the aside's section and summary
// values until its own region migrates. Remove these with that component's styles.
globalStyle('.pg-legacy-import > summary', { minBlockSize: '36px', color: 'var(--muted)', fontSize: '11px' });
globalStyle('.pg-legacy-import section', {
  padding: '1rem',
  border: '1px solid var(--line)',
  borderRadius: '0.65rem',
  background: 'var(--paper)',
});
