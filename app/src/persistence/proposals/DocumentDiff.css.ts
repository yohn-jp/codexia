import { style } from '@vanilla-extract/css';
import { themeVars } from '../../theme.css';

export const text = style({
  maxBlockSize: '55dvh',
  margin: '0.3rem 0 0',
  padding: '0.75rem',
  overflow: 'auto',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
  border: `1px solid ${themeVars.line}`,
  background: themeVars.folio,
  color: themeVars.ink,
  fontFamily: 'inherit',
  fontSize: '0.9rem',
  lineHeight: 1.9,
});
export const anchor = style({ scrollMarginBlock: '3rem' });
export const removedHere = style({ color: themeVars.muted, fontSize: '0.75rem' });
export const notice = style({ margin: '0.5rem 0', fontSize: '0.82rem', color: themeVars.muted });
export const navigation = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem' });
export const ruler = style({
  position: 'relative',
  flex: '1 1 8rem',
  blockSize: '24px',
  borderBlockEnd: `2px solid ${themeVars.line}`,
});
export const tick = style({
  position: 'absolute',
  insetBlockEnd: 0,
  inlineSize: '8px',
  blockSize: '20px',
  padding: 0,
  border: 0,
  background: themeVars.accent,
  opacity: 0.55,
  cursor: 'pointer',
  selectors: {
    '&[aria-current="true"]': { opacity: 1 },
    '&:focus-visible': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '1px' },
  },
});
export const split = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 18rem), 1fr))',
  gap: '0.75rem',
});
export const heading = style({ margin: 0, fontSize: '0.8rem', color: themeVars.muted });
