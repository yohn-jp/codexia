import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

/**
 * Styles of the one modal (`Modal.tsx`). Header and footer stay in place and only the body scrolls, so actions remain
 * reachable however long the content is. The backdrop keeps its scrim value.
 */
export const modal = recipe({
  base: {
    boxSizing: 'border-box',
    flexDirection: 'column',
    maxInlineSize: 'calc(100vw - 2rem)',
    maxBlockSize: 'min(88dvh, 54rem)',
    padding: '0',
    overflow: 'hidden',
    overscrollBehavior: 'contain',
    border: `1px solid ${themeVars.line}`,
    borderRadius: '0.8rem',
    color: themeVars.ink,
    background: themeVars.paper,
    boxShadow: `0 12px 38px ${themeVars.focusShadow}`,
    selectors: {
      // Only an open dialog lays out; a closed one keeps the user agent's `display: none`.
      '&[open]': { display: 'flex' },
      '&::backdrop': { overflow: 'hidden', overscrollBehavior: 'contain', background: themeVars.backdropDialog },
    },
  },
  variants: {
    size: {
      confirm: { inlineSize: '28rem' },
      form: { inlineSize: '34rem' },
      settings: { inlineSize: '54rem' },
    },
  },
  defaultVariants: { size: 'form' },
});

export const header = style({
  flex: 'none',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '1rem',
  padding: '1rem 1.25rem 0.75rem',
});
export const title = style({ margin: '0', minInlineSize: '0', fontSize: '1.05rem', overflowWrap: 'anywhere' });
export const description = style({ flex: 'none', margin: '0', padding: '0 1.25rem 0.5rem', color: themeVars.muted, lineHeight: '1.55' });
export const body = style({
  flex: '1 1 auto',
  minBlockSize: '0',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  padding: '0.25rem 1.25rem 1rem',
  overflowWrap: 'anywhere',
});
export const footer = style({
  flex: 'none',
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  gap: '0.5rem',
  padding: '0.75rem 1.25rem',
  borderBlockStart: `1px solid ${themeVars.line}`,
});
/** A `method="dialog"` form inside the footer lays its buttons out as the footer itself does. */
export const footerForm = style({ display: 'contents' });
