import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Context menu at the pointer. The popover layer supplies light dismiss and Escape. */
export const menu = style({
  position: 'fixed',
  margin: 0,
  minInlineSize: '11rem',
  padding: '4px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '4px',
  color: themeVars.ink,
  background: themeVars.paper,
  boxShadow: themeVars.shadowPopover,
  selectors: { '&:popover-open': { display: 'grid', gap: '2px' } },
});

export const menuItem = style({
  minBlockSize: '32px',
  paddingInline: '10px',
  border: 0,
  borderRadius: '3px',
  textAlign: 'start',
  color: themeVars.ink,
  background: 'transparent',
  selectors: { '&:hover, &:focus-visible': { background: themeVars.surfaceHover } },
});

export const menuHint = style({ margin: 0, padding: '2px 10px', fontSize: '0.75rem', color: themeVars.rubyMuted });

export const form = style({ display: 'grid', gap: '0.75rem' });
export const field = style({ display: 'grid', gap: '0.25rem', fontSize: '0.875rem' });
export const notice = style({ margin: 0, fontSize: '0.875rem', color: themeVars.attention });
