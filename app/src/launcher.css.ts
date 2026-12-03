import { style } from '@vanilla-extract/css';
import { themeVars } from './theme.css';

export const emptyState = style({ maxWidth: '42rem', margin: '15vh auto', color: themeVars.muted, textAlign: 'center' });
export const emptyTitle = style({ color: themeVars.ink });

export const eyebrow = style({ margin: '0', color: themeVars.muted, fontSize: '0.84rem', overflowWrap: 'anywhere' });
