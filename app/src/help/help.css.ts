import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

export const article = style({ maxInlineSize: '40rem', lineHeight: '1.9', overflowWrap: 'anywhere' });
export const list = style({ display: 'grid', gap: '12px', margin: 0, padding: 0, listStyle: 'none' });
export const summary = style({ margin: 0, color: themeVars.muted, fontSize: '0.875rem' });
/** The user agent's link colors do not follow the theme. */
export const link = style({ color: themeVars.accentStrong });
