import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';
import { selectedSurface } from '../ui/selection.css';

/** Outline tree (作品の構成). The outline owns the look of its own rows, buttons and metadata. */

export const list = style({ display: 'grid', gap: '4px', marginBlock: '8px 16px', padding: '0', listStyle: 'none' });

// Each item is its own size container, so nesting depth counts as much as the panel width.
export const item = style({ minWidth: '0', containerType: 'inline-size' });

/** Below this row width the title takes the whole row and the row actions move under it. */
const narrowRow = '(max-width: 200px)';
const actionBelowTitle = { gridRow: '2', minHeight: '28px', padding: '2px 5px' };

export const row = recipe({
  base: {
    display: 'grid',
    gridTemplateColumns: '24px minmax(0, 1fr) 2.75rem 1.75rem',
    alignItems: 'stretch',
    gap: '2px',
    '@container': { [narrowRow]: { gridTemplateColumns: '24px minmax(0, 1fr) 1.75rem' } },
  },
  variants: {
    heading: {
      true: { gridTemplateColumns: '24px minmax(0, 1fr)' },
      false: {},
    },
    dropTarget: {
      true: { outline: `2px solid ${themeVars.surfaceSelectedBorder}`, outlineOffset: '1px', borderRadius: '3px' },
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
  color: themeVars.muted,
  background: 'transparent',
  fontSize: '15px',
});

export const toggle = style([
  slot,
  {
    gap: '0.2rem',
    textAlign: 'start',
    selectors: { '&:hover:not(:disabled)': { background: themeVars.surfaceHover } },
  },
]);

export const spacer = slot;

export const documentItem = style({
  display: 'grid',
  '@container': { [narrowRow]: { gridColumn: '2 / -1' } },
  width: '100%',
  gridTemplateColumns: 'minmax(0, 1fr)',
  justifyItems: 'start',
  gap: '0',
  textAlign: 'start',
  minWidth: '0',
  minHeight: '40px',
  padding: '5px 6px',
  border: '1px solid transparent',
  borderRadius: themeVars.radiusControl,
  color: themeVars.ink,
  background: 'transparent',
  fontSize: '13px',
  fontWeight: '500',
  selectors: {
    '&:hover:not(:disabled)': { background: themeVars.surfaceHover },
    '&.is-selected': { ...selectedSurface, fontWeight: '650' },
  },
});

export const documentTitle = style({ maxInlineSize: '100%', overflowWrap: 'anywhere', textWrap: 'balance' });

export const meta = recipe({
  base: { display: 'block', margin: '1px 0 0', color: themeVars.muted, fontSize: '12px', fontWeight: '400' },
  variants: {
    selected: {
      true: { color: themeVars.ink },
      false: {},
    },
  },
  defaultVariants: { selected: false },
});

export const zoom = style({
  gridColumn: '3',
  '@container': { [narrowRow]: { ...actionBelowTitle, gridColumn: '2', justifySelf: 'start', width: 'auto' } },
  display: 'grid',
  width: '100%',
  placeItems: 'center',
  gap: '0.2rem',
  textAlign: 'start',
  minHeight: '40px',
  padding: '7px 5px',
  border: '0',
  borderRadius: themeVars.radiusControl,
  background: 'transparent',
  color: themeVars.muted,
  fontSize: '12px',
  selectors: { '&:hover:not(:disabled)': { background: themeVars.surfaceHover, color: themeVars.ink } },
});

export const drag = style({
  gridColumn: '4',
  '@container': { [narrowRow]: { ...actionBelowTitle, gridColumn: '3' } },
  display: 'grid',
  width: '100%',
  placeItems: 'center',
  gap: '0.2rem',
  textAlign: 'start',
  minWidth: '0',
  minHeight: '40px',
  padding: '7px 4px',
  border: '0',
  borderRadius: themeVars.radiusControl,
  color: themeVars.ink,
  background: 'transparent',
  cursor: 'grab',
  touchAction: 'none',
  userSelect: 'none',
  selectors: {
    '&:hover:not(:disabled)': { background: themeVars.surfaceHover },
    '&:disabled': { cursor: 'grab' },
    '&:active': { cursor: 'grabbing' },
  },
});

export const children = style({
  display: 'grid',
  gap: '2px',
  margin: '2px 0 2px 2px',
  padding: '0 0 0 6px',
  borderInlineStart: `1px solid ${themeVars.folioEdge}`,
  listStyle: 'none',
});

/** Inline rename field of an outline row. */
export const renameInput = style({
  boxSizing: 'border-box',
  '@container': { [narrowRow]: { gridColumn: '2 / -1' } },
  width: '100%',
  minWidth: '0',
  minHeight: '34px',
  padding: '5px 8px',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.ink,
  background: themeVars.paper,
  font: 'inherit',
});
