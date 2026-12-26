import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Revision history panel. Its actions and preformatted text reuse the shared conflict declarations. */
export const section = style({
  marginBlock: '24px',
  paddingBlock: '10px',
  paddingInline: '1rem',
  border: `1px solid ${themeVars.line}`,
  borderTop: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '0.65rem',
  background: themeVars.paper,
});

export const item = style({
  selectors: {
    '& + &': { borderTop: `1px solid ${themeVars.line}` },
  },
});
