import { style } from '@vanilla-extract/css';
import { themeVars } from '../../theme.css';

export const marker = style({
  display: 'inline-flex',
  alignItems: 'center',
  flexShrink: 0,
  inlineSize: 'max-content',
  blockSize: 'auto',
  minBlockSize: '24px',
  paddingInline: '0.4rem',
  border: `1px solid ${themeVars.accent}`,
  borderRadius: '999px',
  background: themeVars.folio,
  color: themeVars.ink,
  fontSize: '0.75rem',
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  selectors: { '&:focus-visible': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '1px' } },
  '@media': { print: { display: 'none' } },
});

export const card = style({
  position: 'fixed',
  margin: 0,
  inlineSize: 'min(28rem, calc(100vw - 1rem))',
  maxBlockSize: 'calc(100dvh - 1rem)',
  overflow: 'auto',
  padding: '0.75rem 1rem',
  border: `1px solid ${themeVars.accent}`,
  background: themeVars.folio,
  color: themeVars.ink,
  overflowWrap: 'anywhere',
  '@media': { print: { display: 'none' } },
});

export const header = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' });
export const title = style({ flex: 1, margin: 0, fontSize: '1rem' });
export const facts = style({ margin: '0.5rem 0', fontSize: '0.85rem' });
export const bar = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem' });
