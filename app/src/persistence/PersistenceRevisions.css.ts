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

/** Restore confirmation dialog. The backdrop keeps its scrim value. */
export const dialog = style({
  maxInlineSize: 'min(28rem, calc(100vw - 2rem))',
  padding: '1.25rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.8rem',
  color: themeVars.ink,
  background: themeVars.paper,
  boxShadow: `0 12px 38px ${themeVars.focusShadow}`,
  selectors: {
    '&::backdrop': { background: themeVars.backdropDialog },
  },
});

export const dialogTitle = style({ margin: '0 0 0.8rem', fontSize: '1.05rem' });

export const dialogActions = style({ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' });
