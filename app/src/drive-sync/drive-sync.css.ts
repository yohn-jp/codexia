import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

export const section = style({ display: 'grid', gap: '12px', minWidth: 0 });
export const heading = style({ margin: 0, fontSize: '1.05rem', fontWeight: '650' });
export const hint = style({ margin: 0, color: themeVars.muted, fontSize: '0.875rem', lineHeight: '1.55', overflowWrap: 'anywhere' });
export const actions = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' });
export const form = style({ display: 'grid', gap: '8px', justifyItems: 'start' });
export const field = style({ display: 'grid', gap: '4px', inlineSize: 'min(100%, 28rem)', color: themeVars.muted, fontSize: '0.75rem' });
export const check = style({ display: 'flex', alignItems: 'center', gap: '8px', minBlockSize: '24px' });
export const counts = style({ display: 'flex', flexWrap: 'wrap', gap: '8px 24px', margin: 0 });
export const count = style({ display: 'grid', gap: '2px' });
export const countLabel = style({ color: themeVars.muted, fontSize: '0.75rem' });
export const countValue = style({ margin: 0, fontSize: '1.25rem', fontWeight: '650' });
export const list = style({ display: 'grid', margin: 0, padding: 0, listStyle: 'none' });
export const item = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px 16px',
  paddingBlock: '12px',
  borderBlockStart: `1px solid ${themeVars.line}`,
  selectors: { '&[aria-current="true"]': { background: themeVars.surfaceSubtle, paddingInline: '12px' } },
});
export const itemMain = style({ display: 'grid', gap: '4px', flex: '1 1 16rem', minWidth: 0, overflowWrap: 'anywhere' });
export const userCode = style({ fontSize: '1.5rem', letterSpacing: '0.1em', userSelect: 'all' });
export const text = style({
  margin: 0,
  maxBlockSize: '16rem',
  overflow: 'auto',
  padding: '8px 12px',
  border: `1px solid ${themeVars.line}`,
  background: themeVars.canvas,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});
export const compare = style({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))', gap: '8px' });
export const statusLine = style({ display: 'flex', flexWrap: 'wrap', gap: '8px', margin: 0, fontSize: '0.75rem', color: themeVars.muted });
