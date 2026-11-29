import { recipe } from '@vanilla-extract/recipes';
import { style } from '@vanilla-extract/css';

/** Outline tree (作品の構成). The outline owns the look of its own rows, buttons and metadata. */

export const list = style({ display: 'grid', gap: '4px', marginBlock: '14px 22px', padding: '0', listStyle: 'none' });

export const item = style({ minWidth: '0' });

export const row = recipe({
  base: { display: 'grid', gridTemplateColumns: '24px minmax(0, 1fr) auto 28px', alignItems: 'stretch', gap: '3px' },
  variants: {
    heading: {
      true: { gridTemplateColumns: '24px minmax(0, 1fr)' },
      false: {},
    },
    dropTarget: {
      true: { outline: '2px solid var(--surface-selected-border)', outlineOffset: '1px', borderRadius: '3px' },
      false: {},
    },
  },
  defaultVariants: { heading: false, dropTarget: false },
});

/** Shared slot of the expand toggle and its spacer, so both occupy the same 24px column. */
const slot = style({
  display: 'grid',
  width: '24px',
  minHeight: '34px',
  placeItems: 'center',
  padding: '0',
  border: '0',
  borderRadius: '0',
  color: 'var(--muted)',
  background: 'transparent',
  fontSize: '15px',
});

export const toggle = style([
  slot,
  {
    gap: '0.2rem',
    textAlign: 'start',
    selectors: { '&:hover:not(:disabled)': { background: 'transparent' } },
  },
]);

export const spacer = slot;

export const documentItem = style({
  display: 'grid',
  width: '100%',
  justifyItems: 'start',
  gap: '0',
  textAlign: 'start',
  minWidth: '0',
  minHeight: '40px',
  padding: '7px 9px',
  border: '0',
  borderInlineStart: '2px solid transparent',
  borderRadius: '0',
  color: 'var(--ink)',
  background: 'transparent',
  fontSize: '12px',
  fontWeight: '500',
  selectors: {
    '&:hover:not(:disabled)': { background: 'var(--surface-hover)' },
    '&.is-selected': {
      borderInlineStartColor: 'var(--accent-strong)',
      background: 'var(--surface-selected)',
      fontWeight: '650',
    },
  },
});

export const meta = recipe({
  base: { display: 'block', margin: '1px 0 0', color: 'var(--muted)', fontSize: '10px', fontWeight: '400' },
  variants: {
    selected: {
      true: { color: 'var(--ink)' },
      false: {},
    },
  },
  defaultVariants: { selected: false },
});

export const zoom = style({
  display: 'grid',
  width: '100%',
  justifyItems: 'start',
  gap: '0.2rem',
  textAlign: 'start',
  minHeight: '40px',
  padding: '7px 9px',
  border: '0',
  borderInlineStart: '2px solid transparent',
  borderRadius: '0',
  color: 'var(--ink)',
  background: 'transparent',
  fontSize: '10px',
  selectors: { '&:hover:not(:disabled)': { background: 'transparent' } },
});

export const drag = style({
  display: 'grid',
  width: '100%',
  justifyItems: 'start',
  gap: '0.2rem',
  textAlign: 'start',
  minWidth: '28px',
  minHeight: '40px',
  padding: '7px 9px',
  border: '0',
  borderInlineStart: '2px solid transparent',
  borderRadius: '0',
  color: 'var(--ink)',
  background: 'transparent',
  cursor: 'grab',
  touchAction: 'none',
  userSelect: 'none',
  selectors: {
    '&:hover:not(:disabled)': { background: 'transparent' },
    '&:disabled': { cursor: 'grab' },
    '&:active': { cursor: 'grabbing' },
  },
});

export const children = style({
  display: 'grid',
  gap: '2px',
  margin: '2px 0 2px 4px',
  padding: '0 0 0 8px',
  borderInlineStart: '1px solid var(--folio-edge)',
  listStyle: 'none',
});

/** Inline rename field of an outline row. */
export const renameInput = style({
  boxSizing: 'border-box',
  width: '100%',
  minWidth: '0',
  minHeight: '34px',
  padding: '5px 8px',
  border: '1px solid var(--input-border)',
  borderRadius: '0.35rem',
  color: 'var(--ink)',
  background: 'var(--paper)',
  font: 'inherit',
});
