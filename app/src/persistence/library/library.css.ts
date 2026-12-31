import { style } from '@vanilla-extract/css';
import { themeVars } from '../../theme.css';

export const section = style({ display: 'grid', gap: '12px', minWidth: 0 });
export const heading = style({ margin: 0, fontSize: '1.05rem', fontWeight: '650' });
export const hint = style({ margin: 0, color: themeVars.muted, fontSize: '0.875rem', overflowWrap: 'anywhere' });
export const actions = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: '8px' });
export const field = style({ display: 'grid', gap: '4px', flex: '1 1 14rem', color: themeVars.muted, fontSize: '0.75rem' });

export const resume = style({
  display: 'grid',
  justifyItems: 'start',
  gap: '8px',
  padding: '20px 24px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderInlineStart: `3px solid ${themeVars.accentStrong}`,
  background: themeVars.paper,
  minWidth: 0,
});
export const resumeTitle = style({
  margin: 0,
  fontFamily: themeVars.manuscriptSerif,
  fontSize: '1.3rem',
  lineHeight: '1.6',
  overflowWrap: 'anywhere',
});

export const shelf = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 15rem), 1fr))',
  gap: '12px',
  margin: 0,
  padding: 0,
  listStyle: 'none',
});
export const shelfItem = style({ display: 'grid', gridTemplateRows: 'minmax(0, 1fr) auto', gap: '4px' });
export const card = style({
  display: 'grid',
  alignContent: 'space-between',
  gap: '16px',
  height: '100%',
  minHeight: '8rem',
  padding: '16px 20px',
  border: `1px solid ${themeVars.folioEdge}`,
  background: themeVars.paper,
  color: themeVars.ink,
  textDecoration: 'none',
  selectors: { '&:hover': { borderColor: themeVars.accentStrong } },
});
export const cardTitle = style({
  fontFamily: themeVars.manuscriptSerif,
  fontSize: '1.1rem',
  lineHeight: '1.6',
  overflowWrap: 'anywhere',
});

/** A link drawn as a button. */
export const action = style({ display: 'inline-flex', alignItems: 'center', textDecoration: 'none' });

export const sectionHeading = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  gap: '8px',
});
export const cardActions = style({ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: '4px' });
export const cardMenu = style({ maxWidth: '100%' });
export const menuItems = style({ display: 'grid', gap: '4px', paddingBlock: '4px' });
export const menuLink = style({ color: themeVars.accentStrong, padding: '4px', overflowWrap: 'anywhere' });
