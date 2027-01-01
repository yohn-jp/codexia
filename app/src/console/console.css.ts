import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';
import { selectedSurface } from '../ui/selection.css';

const panelBorder = `1px solid ${themeVars.line}`;

export const root = style({
  height: '100vh',
  '@supports': { '(height: 100dvh)': { height: '100dvh' } },
  overflowY: 'auto',
  padding: 'clamp(1rem, 3vw, 2.25rem)',
  color: themeVars.ink,
  background: themeVars.pageBg,
  '@media': { '(max-width: 35rem)': { padding: '0.75rem' } },
});

export const wrap = style({ width: 'min(78rem, 100%)', marginInline: 'auto' });

const row = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '0.75rem',
  minWidth: '0',
});

export const masthead = style([
  row,
  {
    minHeight: themeVars.headerHeight,
    paddingBlockEnd: themeVars.spaceMd,
    borderBottom: panelBorder,
    '@media': { '(max-width: 35rem)': { alignItems: 'flex-start', flexWrap: 'wrap' } },
  },
]);

export const mastheadActions = style([
  row,
  {
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    '@media': { '(max-width: 35rem)': { justifyContent: 'flex-start', width: '100%' } },
  },
]);

export const brand = style({
  flex: '0 0 auto',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '0.5rem',
  color: themeVars.accentStrong,
  fontSize: '1.15rem',
  fontWeight: '750',
  letterSpacing: '0.01em',
  textDecoration: 'none',
});

export const brandMark = style({ color: themeVars.accent });

/** Placement only; color, border and size come from Button. */
export const returnButton = style({ minWidth: '0', whiteSpace: 'normal' });

export const session = style({
  color: themeVars.success,
  fontSize: '0.875rem',
  overflowWrap: 'anywhere',
  '@media': { '(max-width: 35rem)': { flex: '1 1 100%' } },
});

export const layout = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(12rem, 15rem) minmax(0, 1fr)',
  gap: 'clamp(1.25rem, 3vw, 2.5rem)',
  paddingBlockStart: 'clamp(1.2rem, 3vw, 2.25rem)',
  '@media': { '(max-width: 52rem)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});

export const sidebar = style({
  minWidth: '0',
  alignSelf: 'start',
  padding: '1rem',
  border: panelBorder,
  borderRadius: themeVars.radiusPanel,
  background: themeVars.paper,
  '@media': { '(max-width: 35rem)': { padding: '0.75rem' } },
});

/* Narrow or zoomed windows wrap the menu as a compact row, so the page's own content stays near the top. */
export const sidebarNav = style({
  display: 'grid',
  gap: '0.25rem',
  '@media': {
    '(max-width: 52rem)': { display: 'flex', flexWrap: 'wrap' },
  },
});

export const sidebarLink = style({
  display: 'flex',
  alignItems: 'center',
  minHeight: themeVars.controlHeight,
  padding: '0.5rem 0.65rem',
  border: '1px solid transparent',
  borderRadius: themeVars.radiusControl,
  color: themeVars.ink,
  textDecoration: 'none',
  overflowWrap: 'anywhere',
  selectors: {
    '&:hover': { background: themeVars.surfaceHover },
    '&[aria-current="page"]': {
      ...selectedSurface,
      color: themeVars.accentStrong,
      fontWeight: '700',
    },
  },
});

export const content = style({ minWidth: '0', padding: '0.35rem 0 2rem' });

export const heading = style({
  margin: '0',
  fontSize: 'clamp(1.55rem, 3vw, 2rem)',
  lineHeight: '1.25',
  overflowWrap: 'anywhere',
});

/** Space between the page title and the settings sections that follow it directly. */
export const pageBody = style({ marginBlockStart: '1.5rem' });

/** Lead paragraph inside a panel or page section. */
export const lead = style({
  maxWidth: '68ch',
  color: themeVars.muted,
  lineHeight: '1.65',
  overflowWrap: 'anywhere',
});

export const cards = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: '0.75rem',
  marginBlockStart: '1.5rem',
  '@media': { '(max-width: 35rem)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});

export const card = style({
  display: 'grid',
  alignContent: 'start',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  gap: '0.55rem 1rem',
  minWidth: '0',
  padding: '1rem',
  border: panelBorder,
  borderRadius: themeVars.radiusPanel,
  color: themeVars.ink,
  background: themeVars.paper,
  textDecoration: 'none',
  lineHeight: '1.5',
  overflowWrap: 'anywhere',
  selectors: {
    '&:hover': { borderColor: themeVars.inputBorder, background: themeVars.surfaceSubtle },
    '&:focus-visible': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '2px' },
  },
});

export const cardTitle = style({ color: themeVars.accentStrong, fontSize: '1.1rem', fontWeight: '700' });
export const cardStatus = style({ gridColumn: '1', color: themeVars.muted, fontSize: '0.875rem' });
export const cardChevron = style({
  gridColumn: '2',
  gridRow: '1 / span 3',
  alignSelf: 'center',
  color: themeVars.muted,
  fontSize: '1.5rem',
});

export const panel = style({
  minWidth: '0',
  marginBlockStart: '1.25rem',
  padding: 'clamp(1rem, 3vw, 1.5rem)',
  border: panelBorder,
  borderRadius: themeVars.radiusPanel,
  background: themeVars.paper,
});

export const signIn = style([panel, { width: 'min(38rem, 100%)', margin: 'clamp(2rem, 10vh, 6rem) auto 0' }]);

export const link = style({
  display: 'inline-flex',
  alignItems: 'center',
  minHeight: themeVars.controlHeight,
  color: themeVars.accentStrong,
  fontWeight: '650',
  selectors: { '&:hover': { textDecorationThickness: '2px' } },
});

/** Button row: wraps its children, and stacks them full width on narrow screens. */
export const actionRow = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-start',
  flexWrap: 'wrap',
  gap: '0.75rem',
  minWidth: '0',
  '@media': { '(max-width: 35rem)': { alignItems: 'stretch', flexDirection: 'column' } },
});

export const actions = style([actionRow, { marginBlockStart: '1.25rem' }]);
export const authActions = style([actionRow, { marginBlockStart: '1.5rem' }]);
export const formActions = style([actionRow, { marginBlockStart: '0.75rem' }]);

export const setup = style([panel, { width: 'min(37rem, 100%)', marginInline: 'auto', marginBlockStart: 'clamp(1.5rem, 6vh, 4rem)' }]);

/** The heading of a settings panel sits one level below the page title. */
export const panelHeading = style({ margin: '0', fontSize: '1.2rem', lineHeight: '1.4', overflowWrap: 'anywhere' });

/** A link inside running text; `link` is the standalone, control-height one. */
export const textLink = style({ color: themeVars.accentStrong, overflowWrap: 'anywhere' });

export const setupForm = style({ display: 'grid', gap: '.6rem', marginBlockStart: '1.5rem' });
export const setupLabel = style({ marginBlockStart: '.35rem', fontWeight: '650' });
export const setupHint = style({ color: themeVars.muted, lineHeight: '1.55' });
export const setupSubmit = style({ justifySelf: 'start', marginBlockStart: '.6rem' });

export const userCode = style({ fontSize: '1.5rem', letterSpacing: '0.1em', userSelect: 'all' });
