import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Knowledge aside (知識と根拠): the author's Knowledge list and the Evidence of the open document. */
export const aside = style({
  minWidth: '0',
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: '1rem',
  padding: '0.75rem',
});

/** Top-level sections of the aside: flat rows separated by a folio rule. */
export const panel = style({
  padding: '12px 14px 16px',
  border: '0',
  borderTop: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '0',
  background: 'transparent',
  boxShadow: 'none',
  selectors: {
    '&:first-child': { borderTop: '0' },
  },
});

/** Nested section of an open Knowledge node: a bordered card without shadow. */
export const nested = style({
  padding: '1rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0',
  background: themeVars.paper,
  boxShadow: 'none',
  selectors: { '&[hidden]': { display: 'none' } },
});

export const heading = style({ margin: '0 0 10px', font: `500 15px/1.5 ${themeVars.manuscriptSerif}` });

export const form = style({ display: 'grid', gap: '0.45rem', marginBlockStart: '12px' });

export const filters = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr))',
  gap: '0.45rem',
});

/** Label of a panel field: the caption size shared with the library sidebar. */
export const label = style({
  display: 'block',
  marginBlockEnd: '4px',
  color: themeVars.muted,
  fontSize: '12px',
  fontWeight: '600',
});

/** Width of the panel's select; the control itself is the canonical Field select. */
export const select = style({ inlineSize: '100%' });

export const summary = style({ minBlockSize: '36px', color: themeVars.muted, fontSize: '12px' });

export const list = style({
  display: 'grid',
  gap: '0.55rem',
  margin: '0.7rem 0',
  padding: '0',
  listStyle: 'none',
});

export const listItem = style({ minWidth: '0' });

/** Selectable Knowledge or Evidence entry: the first button of a list item. */
export const item = style({
  width: '100%',
  minBlockSize: '2.75rem',
  display: 'grid',
  justifyItems: 'start',
  gap: '0.2rem',
  paddingBlock: '0.35rem',
  paddingInline: '0.65rem',
  textAlign: 'left',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.ink,
  background: themeVars.surfaceSubtle,
  font: 'inherit',
  selectors: {
    '&:hover:not(:disabled)': { background: themeVars.surfaceHover },
  },
});

export const meta = style({ display: 'flex', flexWrap: 'wrap', columnGap: '0.75rem', color: themeVars.muted });

export const quote = style({ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' });

/** Panel status and empty-state sentence: one quiet scale shared by every Knowledge/Evidence note. */
export const note = style({ margin: '0.5rem 0', color: themeVars.muted, fontSize: '0.8125rem', lineHeight: 1.6 });

export const paragraph = style({ margin: '0.35rem 0' });

/** The saved quote inside its surrounding manuscript context. */
export const marked = style({ color: 'inherit', background: themeVars.surfaceSelected });
