import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

export const host = style({
  margin: '1rem 0',
  padding: '1rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.55rem',
  background: themeVars.paper,
  '@media': { print: { display: 'none !important' } },
});

export const heading = style({ margin: '0 0 0.7rem', fontSize: '1rem' });

export const card = style({
  minWidth: '0',
  padding: '0.75rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.45rem',
  background: themeVars.proposalBg,
});

export const cardTitle = style({ margin: '0 0 0.55rem', fontSize: '0.92rem' });
