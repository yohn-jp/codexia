import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';
import { selectedSurface } from '../ui/selection.css';

/** Outline tree (作品の構成). The outline owns the look of its own rows, buttons and metadata. */

export const list = style({ display: 'grid', gap: '4px', marginBlock: '8px 16px', padding: '0', listStyle: 'none' });

export const item = style({ minWidth: '0' });

/**
 * The title button spans the row and the row actions overlay its second line (beside the kind label), so the actions never
 * narrow the title. The second line is tall enough to keep the button's centre, the pointer and drop target, above them.
 */
const actionOverMeta = { gridRow: '1', alignSelf: 'end', height: '24px', marginBlockEnd: '6px' };

export const row = recipe({
  base: {
    display: 'grid',
    gridTemplateColumns: '24px minmax(0, 1fr) auto auto auto',
    alignItems: 'stretch',
    gap: '2px',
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
  gridColumn: '2 / -1',
  gridRow: '1',
  alignContent: 'start',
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
  base: { display: 'block', margin: '1px 0 0', whiteSpace: 'nowrap', color: themeVars.muted, fontSize: '12px', fontWeight: '400' },
  variants: {
    selected: {
      true: { color: themeVars.ink },
      false: {},
    },
    // Keeps the label clear of the overlaid row actions.
    actions: {
      true: { lineHeight: '30px', paddingInlineEnd: '5.5rem' },
      false: {},
    },
  },
  defaultVariants: { selected: false, actions: false },
});

export const zoom = style({
  ...actionOverMeta,
  gridColumn: '3',
  display: 'grid',
  placeItems: 'center',
  padding: '0 4px',
  border: '0',
  borderRadius: themeVars.radiusControl,
  background: 'transparent',
  color: themeVars.ink,
  fontSize: '12px',
  selectors: { '&:hover:not(:disabled)': { background: themeVars.surfaceHover } },
});

export const actions = style([
  slot,
  {
    ...actionOverMeta,
    gridColumn: '5',
    minHeight: '24px',
    color: themeVars.ink,
    selectors: { '&:hover:not(:disabled)': { background: themeVars.surfaceHover } },
  },
]);

export const drag = style({
  ...actionOverMeta,
  gridColumn: '4',
  display: 'grid',
  width: '24px',
  placeItems: 'center',
  padding: '0',
  // The two full-width dots of the handle must fit the 24px target.
  fontSize: '11px',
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

export const insertLine = style({
  height: '2px',
  background: themeVars.surfaceSelectedBorder,
  pointerEvents: 'none',
  zIndex: 1,
});

/** A row's proposal mark starts under its title, past the toggle column, so it reads as part of that row. */
export const proposal = style({ paddingInlineStart: '32px' });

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
  gridColumn: '2 / -1',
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
