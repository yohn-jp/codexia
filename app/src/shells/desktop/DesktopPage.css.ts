import { style } from '@vanilla-extract/css';
import { themeVars } from '../../theme.css';

/** A Desktop screen without a manuscript: the common header over one scrolling column. */
export const page = style({
  display: 'grid',
  gridTemplateRows: 'auto minmax(0, 1fr)',
  height: '100dvh',
  overflow: 'hidden',
  color: themeVars.ink,
  background: themeVars.canvas,
});
export const body = style({ overflow: 'auto', padding: '32px clamp(16px, 4vw, 48px) 64px' });
export const column = style({ inlineSize: 'min(100%, 60rem)', marginInline: 'auto', display: 'grid', gap: '32px' });
export const title = style({ margin: 0, fontFamily: themeVars.manuscriptSerif, fontSize: '1.75rem', lineHeight: '1.5' });
export const navLink = style({
  color: themeVars.ink,
  fontSize: '0.875rem',
  selectors: { '&[aria-current="page"]': { fontWeight: '700', color: themeVars.accentStrong } },
});
export const nav = style({ display: 'flex', flex: '1 1 14rem', flexWrap: 'wrap', alignItems: 'center', gap: '16px' });
