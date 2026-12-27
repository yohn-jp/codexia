import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Editor header: the scene title and the save-state disclosure beside them. */
export const heading = style({
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: '12px',
  flexWrap: 'wrap',
  marginBlockEnd: '0',
  paddingBlockEnd: '7px',
  borderBlockEnd: `1px solid ${themeVars.folioEdge}`,
});

export const titleGroup = style({ flex: '1 1 12rem', minInlineSize: 0 });

export const headingTitle = style({
  margin: '0',
  font: `500 clamp(1.35rem, 2cqi, 1.65rem)/1.25 ${themeVars.manuscriptSerif}`,
  letterSpacing: '.015em',
  textWrap: 'balance',
  overflowWrap: 'anywhere',
});

/** Editor action bar: a fieldset with no chrome; it becomes a two-column grid on narrow screens. */
export const actions = style({
  position: 'relative',
  display: 'flex',
  flexWrap: 'wrap',
  gap: '4px',
  margin: '0',
  padding: '0',
  border: '0',
  minWidth: '0',
  '@container': {
    'manuscript (inline-size < 18rem)': { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
  },
});

// Returning to the toolbar must not scroll the reader back to the first paragraph.
export const readingActions = style([actions, { position: 'sticky', top: '0', zIndex: '2', background: themeVars.folio }]);

/** Quiet action button inside the editor action bar. */
export const actionButton = style({
  minBlockSize: '32px',
  paddingBlock: '0.35rem',
  paddingInline: '9px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '3px',
  color: themeVars.ink,
  background: 'transparent',
  fontSize: '12px',
  selectors: {
    '&:hover:not(:disabled)': { color: themeVars.ink, background: themeVars.surfaceHover },
  },
});

/** Disclosure that opens a command or display menu from the action bar. */
export const menu = style({
  position: 'relative',
  '@container': { 'manuscript (inline-size < 34rem)': { position: 'static' } },
});

/** A menu placed from the action row instead of from its own summary. */
export const paletteMenu = style({ position: 'static' });

export const menuSummary = style({
  minBlockSize: '32px',
  display: 'flex',
  alignItems: 'center',
  paddingInline: '8px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '3px',
  color: themeVars.ink,
  fontSize: '12px',
  cursor: 'pointer',
  justifyContent: 'center',
  gap: '0.5rem',
  selectors: {
    '&::after': {
      content: '""',
      inlineSize: '0.375rem',
      blockSize: '0.375rem',
      borderInlineEnd: '1.5px solid',
      borderBlockEnd: '1.5px solid',
      transform: 'translateY(-2px) rotate(45deg)',
    },
    'details[open] > &': { background: themeVars.surfaceSelected, color: themeVars.accentStrong },
    'details[open] > &::after': { transform: 'translateY(2px) rotate(225deg)' },
    '&:hover': { background: themeVars.surfaceHover },
  },
});

/** Popover panel of an open menu. */
export const menuPanel = style({
  selectors: {
    'details[open] > &': {
      position: 'absolute',
      zIndex: '8',
      top: 'calc(100% + 4px)',
      insetInlineStart: '0',
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gap: '6px',
      inlineSize: 'min(20rem, 100cqi)',
      maxBlockSize: 'min(24rem, 38dvh)',
      overflow: 'auto',
      padding: '8px',
      border: `1px solid ${themeVars.folioEdge}`,
      borderRadius: '4px',
      background: themeVars.paper,
      boxShadow: themeVars.shadowPopover,
    },
  },
});

/** Declared after `menuPanel`: its border and padding count inside the width, and the position is measured. */
export const placedMenuPanel = style({ boxSizing: 'border-box' });

export const setting = style({
  display: 'grid',
  gridTemplateColumns: '5.5em minmax(0, 1fr)',
  alignItems: 'center',
  gap: '4px',
  fontSize: '0.875rem',
});
