import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

export const shell = style({ minHeight: '100vh', color: themeVars.ink, background: themeVars.paper });

export const header = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '1rem',
  padding: '0.8rem 1rem',
  borderBottom: `1px solid ${themeVars.line}`,
  color: themeVars.muted,
  fontSize: '0.85rem',
});

export const brand = style({ color: themeVars.accentStrong, fontWeight: '750' });

export const status = style({
  width: 'min(52rem, calc(100% - 2rem))',
  margin: '2rem auto',
  color: themeVars.muted,
  textAlign: 'center',
  selectors: {
    '&[data-kind="error"]': { color: themeVars.error },
  },
});
