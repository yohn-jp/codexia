import { style } from '@vanilla-extract/css';

/** Save-state disclosure in the editor header. The summary shows the protection state; the detail explains it. */
export const summary = style({
  minBlockSize: '32px',
  display: 'flex',
  alignItems: 'center',
  paddingInline: '8px',
  border: '1px solid var(--folio-edge)',
  borderRadius: '4px',
  color: 'var(--muted)',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  selectors: {
    'details[open] > &': { justifySelf: 'end' },
    'details[data-state="saved"] > &': { color: 'var(--success)' },
    'details[data-state="uncertain"] > &': { color: 'var(--error-text)' },
  },
});

export const root = style({
  position: 'relative',
  display: 'grid',
  justifyItems: 'end',
  gap: '0.25rem',
  flex: '0 0 auto',
  color: 'var(--muted)',
  fontSize: '11px',
  textAlign: 'right',
  selectors: {
    '&[open]': { flex: '1 1 100%', order: '2', justifyItems: 'stretch', textAlign: 'start' },
  },
});

export const detail = style({
  position: 'static',
  minInlineSize: '0',
  maxInlineSize: '100%',
  maxBlockSize: 'min(40dvh, 20rem)',
  overflow: 'auto',
  padding: '8px 12px',
  border: '1px solid var(--folio-edge)',
  borderRadius: '4px',
  background: 'var(--paper)',
  boxShadow: '0 4px 16px rgb(0 0 0 / 10%)',
});

export const detailText = style({ margin: '3px 0', fontSize: '11px', lineHeight: '1.4' });
