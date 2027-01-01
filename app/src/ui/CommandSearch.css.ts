import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

export const heading = style({ margin: '1rem 0 0.25rem', color: themeVars.muted, fontSize: '0.76rem', fontWeight: '700' });
export const list = style({ display: 'grid', gap: '2px', margin: 0, padding: 0, listStyle: 'none' });
export const command = style({ inlineSize: '100%', textAlign: 'start', overflowWrap: 'anywhere' });
export const reason = style({ display: 'block', paddingInline: '0.65rem', color: themeVars.muted, fontSize: '0.76rem' });
/** The margin keeps the focus ring inside the scrolling dialog body. */
export const search = style({ inlineSize: '100%', boxSizing: 'border-box', marginBlockStart: '4px' });
