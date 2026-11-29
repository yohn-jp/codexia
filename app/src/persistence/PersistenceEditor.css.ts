import { style } from '@vanilla-extract/css';

/** Editor header: the scene title, its eyebrow, and the save-state disclosure beside them. */
export const heading = style({
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: '12px',
  flexWrap: 'wrap',
  marginBlockEnd: '6px',
  paddingBlockEnd: '7px',
  borderBlockEnd: '1px solid var(--folio-edge)',
});

export const headingTitle = style({
  margin: '0',
  font: '500 clamp(1.35rem, 2cqi, 1.65rem)/1.25 var(--manuscript-serif, serif)',
  letterSpacing: '.015em',
  textWrap: 'balance',
  overflowWrap: 'anywhere',
});

export const headingEyebrow = style({
  margin: '0 0 2px',
  color: 'var(--muted)',
  fontSize: '10px',
  overflowWrap: 'anywhere',
});

/** Editor action bar: a fieldset with no chrome; it becomes a two-column grid on narrow screens. */
export const actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: '4px',
  margin: '0',
  padding: '0',
  border: '0',
  minWidth: '0',
  '@media': {
    '(max-width: 620px)': { display: 'grid', gridTemplateColumns: '1fr 1fr' },
  },
});

/** Quiet action button inside the editor action bar. */
export const actionButton = style({
  minBlockSize: '32px',
  paddingBlock: '0.35rem',
  paddingInline: '9px',
  border: '1px solid transparent',
  borderRadius: '3px',
  color: 'var(--muted)',
  background: 'transparent',
  fontSize: '11px',
  selectors: {
    '&:hover:not(:disabled)': { color: 'var(--ink)', background: 'var(--surface-hover)' },
  },
});

/** Disclosure that opens a command or display menu from the action bar. */
export const menu = style({ position: 'relative' });

export const menuSummary = style({
  minBlockSize: '32px',
  display: 'flex',
  alignItems: 'center',
  paddingInline: '8px',
  color: 'var(--muted)',
  fontSize: '11px',
  cursor: 'pointer',
});

/** Popover panel of an open menu. */
export const menuPanel = style({
  selectors: {
    'details[open] > &': {
      position: 'absolute',
      zIndex: '8',
      top: '100%',
      insetInlineStart: '0',
      minInlineSize: '15rem',
      padding: '8px',
      border: '1px solid var(--folio-edge)',
      borderRadius: '4px',
      background: 'var(--paper)',
      boxShadow: '0 4px 16px rgb(0 0 0 / 10%)',
    },
  },
});
