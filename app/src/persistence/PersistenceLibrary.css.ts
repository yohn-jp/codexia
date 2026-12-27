import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Library aside (作品と文書). The outline panel is its only host, so these values are the combined desktop cascade. */
export const aside = style({ minWidth: '0', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '12px', padding: '0 0 28px' });

/** Top-level sections of the aside: flat rows separated by a folio rule. */
export const panel = style({
  padding: '0 0 12px',
  border: '0',
  borderBlockEnd: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '0',
  background: 'transparent',
  boxShadow: 'none',
});

/** 続きから panel, a nested section inside the continue details. */
export const continuePanel = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  overflowWrap: 'anywhere',
});

export const continueItem = style({
  display: 'grid',
  gap: '0.35rem',
  margin: 0,
  paddingBlock: '0.75rem',
  borderBlockStart: `1px solid ${themeVars.folioEdge}`,
});

export const continueContext = style({ display: 'grid', gap: '0.15rem' });
export const continueMeta = style({ color: themeVars.muted, fontSize: '12px', lineHeight: '1.5' });
export const continueActions = style({ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' });

export const heading = style({ margin: '0 0 4px', fontSize: '0.9375rem', fontWeight: '650' });

export const form = style({ display: 'grid', gap: '0.45rem', marginBlockStart: '12px' });

export const summary = style({ minBlockSize: '36px', color: themeVars.muted, fontSize: '12px' });

/** Label of a sidebar field: the caption size shared with the outline search label. */
export const label = style({ display: 'block', color: themeVars.muted, fontSize: '12px', fontWeight: '600' });

/** Width of the sidebar's select; the control itself is the canonical Field select. */
export const select = style({ inlineSize: '100%' });

/** The whole destination of a move, which a closed select cuts off. */
export const confirmation = style({ margin: 0, fontSize: '0.875rem', overflowWrap: 'anywhere', color: themeVars.ink });

/** Gap between the select and the load action that follows it. */
export const loadMore = style({ marginBlockStart: '0.5rem' });

export const breadcrumb = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: '3px',
  marginBlock: '8px',
  color: themeVars.muted,
  fontSize: '12px',
});

export const breadcrumbAction = style({ fontSize: '12px' });
export const searchHint = style({ marginBlock: '8px', color: themeVars.muted, fontSize: '13px', lineHeight: '1.6' });
/** Outline search field: a full-width text field, taller than the other fields of the outline. */
export const searchInput = style({
  width: '100%',
  minWidth: '0',
  minHeight: '34px',
  marginBlockStart: '4px',
  padding: '0.55rem 0.7rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.ink,
  background: themeVars.paper,
  fontFamily: 'inherit',
  fontSize: '0.875rem',
});
