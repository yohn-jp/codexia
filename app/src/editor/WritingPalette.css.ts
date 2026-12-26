import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

export const group = style({ display: 'grid', gap: '4px' });
export const groupTitle = style({ margin: 0, fontSize: '0.75rem', color: themeVars.rubyMuted });
export const chips = style({ display: 'flex', flexWrap: 'wrap', gap: '4px' });
export const row = style({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto 7.5em auto', alignItems: 'center', gap: '4px' });
export const name = style({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.875rem' });
export const form = style({ display: 'grid', gap: '6px' });
export const field = style({ display: 'grid', gap: '2px', fontSize: '0.875rem' });
