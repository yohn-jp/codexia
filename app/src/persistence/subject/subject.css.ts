import { style } from '@vanilla-extract/css';
import { themeVars } from '../../theme.css';

export const tabs = style({
  display: 'flex',
  flexWrap: 'wrap',
  borderBottom: `1px solid ${themeVars.line}`,
  marginBlockEnd: '0.6rem',
});

export const tab = style({
  minBlockSize: '36px',
  padding: '0.3rem 0.4rem',
  whiteSpace: 'nowrap',
  border: '0',
  borderBottom: '2px solid transparent',
  background: 'transparent',
  color: themeVars.muted,
  font: 'inherit',
  cursor: 'pointer',
  selectors: { '&[aria-selected="true"]': { borderBottomColor: themeVars.ink, color: themeVars.ink, fontWeight: '600' } },
});

export const header = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' });
export const title = style({ margin: '0', font: `500 1.2rem/1.4 ${themeVars.manuscriptSerif}`, overflowWrap: 'anywhere' });
export const group = style({ display: 'grid', gap: '0.5rem', minWidth: '0', marginBlockStart: '0.75rem', overflowWrap: 'anywhere' });
export const groupTitle = style({ margin: '0', font: `500 15px/1.5 ${themeVars.manuscriptSerif}` });
export const note = style({ margin: '0', color: themeVars.muted, fontSize: '0.8rem', lineHeight: '1.6' });
export const list = style({ display: 'grid', gap: '0.35rem', margin: '0', padding: '0', listStyle: 'none' });
export const item = style({
  display: 'grid',
  gap: '0.15rem',
  inlineSize: '100%',
  padding: '0.45rem 0.6rem',
  border: `1px solid ${themeVars.line}`,
  background: themeVars.paper,
  color: themeVars.ink,
  font: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
  selectors: { '&[aria-pressed="true"]': { borderColor: themeVars.ink } },
});
export const facts = style({ display: 'grid', gap: '0.35rem', margin: '0' });
export const factTerm = style({ color: themeVars.muted, fontSize: '0.8rem' });
export const factValue = style({ margin: '0' });
