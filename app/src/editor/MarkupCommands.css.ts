import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/**
 * Formatting bar above the pointer, clear of the native context menu that opens below it. The popover layer supplies
 * light dismiss and Escape.
 */
export const menu = style({
  position: 'fixed',
  margin: 0,
  inset: 'auto',
  maxInlineSize: 'calc(100vw - 16px)',
  padding: '4px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '4px',
  color: themeVars.ink,
  background: themeVars.paper,
  boxShadow: themeVars.shadowPopover,
  selectors: { '&:popover-open': { display: 'flex', flexWrap: 'wrap', gap: '2px' } },
});

/** Completion candidates read as a list, one per line. */
export const candidateList = style([
  menu,
  {
    boxSizing: 'border-box',
    overflowY: 'auto',
    overflowWrap: 'anywhere',
    selectors: { '&:popover-open': { flexDirection: 'column', flexWrap: 'nowrap' } },
  },
]);

export const menuItem = style({
  minBlockSize: '32px',
  paddingInline: '12px',
  border: 0,
  borderRadius: '3px',
  color: themeVars.ink,
  background: 'transparent',
  selectors: { '&:hover, &:focus-visible': { background: themeVars.surfaceHover } },
});

export const form = style({ display: 'grid', gap: '0.75rem' });
export const field = style({ display: 'grid', gap: '0.25rem', fontSize: '0.875rem' });
export const notice = style({ margin: 0, fontSize: '0.875rem', color: themeVars.attention });
