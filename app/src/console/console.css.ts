import { style } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';
import { themeVars } from '../theme.css';

const panelBorder = `1px solid ${themeVars.line}`;

/** Text field on the page background, shared by console forms. */
export const pageField = style({
  minInlineSize: 0,
  inlineSize: '100%',
  minBlockSize: '2.75rem',
  padding: '0.55rem 0.7rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.ink,
  background: themeVars.pageBg,
  font: 'inherit',
  fontWeight: 'normal',
  selectors: {
    '&:user-invalid, &[aria-invalid="true"]': { borderColor: themeVars.errorBorder },
  },
});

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
    minHeight: '3.25rem',
    paddingBlockEnd: '0.8rem',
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
  borderRadius: '0.65rem',
  background: themeVars.paper,
  '@media': { '(max-width: 35rem)': { padding: '0.75rem' } },
});

export const sidebarNav = style({
  display: 'grid',
  gap: '0.25rem',
  '@media': {
    '(max-width: 52rem)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
    '(max-width: 35rem)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
});

export const sidebarLink = style({
  display: 'flex',
  alignItems: 'center',
  minHeight: '2.75rem',
  padding: '0.5rem 0.65rem',
  borderRadius: '0.35rem',
  color: themeVars.ink,
  textDecoration: 'none',
  overflowWrap: 'anywhere',
  selectors: {
    '&:hover': { background: themeVars.surfaceHover },
    '&[aria-current="page"]': {
      color: themeVars.accentStrong,
      fontWeight: '700',
      background: themeVars.surfaceSelected,
      boxShadow: `inset 3px 0 ${themeVars.surfaceSelectedBorder}`,
    },
  },
});

export const sidebarNote = style({
  margin: '1rem 0 0',
  paddingBlockStart: '0.75rem',
  borderTop: panelBorder,
  color: themeVars.muted,
  fontSize: '0.85rem',
  lineHeight: '1.55',
  overflowWrap: 'anywhere',
  '@media': { '(max-width: 52rem)': { marginBlockStart: '0.75rem' } },
});

export const content = style({ minWidth: '0', padding: '0.35rem 0 2rem' });

export const heading = style({
  margin: '0',
  fontSize: 'clamp(1.55rem, 3vw, 2rem)',
  lineHeight: '1.25',
  overflowWrap: 'anywhere',
});

/** Lead paragraph inside a panel or page section. */
export const lead = style({
  maxWidth: '68ch',
  color: themeVars.muted,
  lineHeight: '1.65',
  overflowWrap: 'anywhere',
});

export const eyebrow = style({
  margin: '0 0 0.65rem',
  color: themeVars.muted,
  fontSize: '0.74rem',
  fontWeight: '700',
  letterSpacing: '0.08em',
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
  gap: '0.55rem',
  minWidth: '0',
  minHeight: '9rem',
  padding: '1rem',
  border: panelBorder,
  borderRadius: '0.55rem',
  color: themeVars.ink,
  background: themeVars.paper,
  textDecoration: 'none',
  lineHeight: '1.5',
  overflowWrap: 'anywhere',
  selectors: {
    '&:hover': { borderColor: themeVars.inputBorder, background: themeVars.surfaceSubtle },
    '&:focus-visible': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '2px' },
  },
  '@media': { '(max-width: 35rem)': { minHeight: '0' } },
});

export const cardTitle = style({ color: themeVars.accentStrong, fontSize: '1.1rem', fontWeight: '700' });
export const cardAction = style({ alignSelf: 'end', color: themeVars.muted, fontSize: '0.9rem' });

export const panel = style({
  minWidth: '0',
  marginBlockStart: '1.25rem',
  padding: 'clamp(1rem, 3vw, 1.5rem)',
  border: panelBorder,
  borderRadius: '0.65rem',
  background: themeVars.paper,
});

export const signIn = style([panel, { width: 'min(38rem, 100%)', margin: 'clamp(2rem, 10vh, 6rem) auto 0' }]);

export const link = style({
  display: 'inline-flex',
  alignItems: 'center',
  minHeight: '2.75rem',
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

export const alert = style({
  padding: '0.75rem',
  borderInlineStart: `3px solid ${themeVars.error}`,
  color: themeVars.errorText,
  background: themeVars.errorBg,
  lineHeight: '1.5',
  overflowWrap: 'anywhere',
});

globalStyle('.codexia-console-nav-error', {
  position: 'fixed',
  zIndex: '20',
  insetInline: 'max(1rem, calc((100vw - 38rem) / 2))',
  insetBlockEnd: '1rem',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '1rem',
  padding: '0.75rem 1rem',
  border: '1px solid var(--error-border)',
  borderRadius: '0.55rem',
  color: 'var(--error-text)',
  background: 'var(--error-bg)',
  boxShadow: '0 0.5rem 1.5rem var(--focus-shadow)',
});
globalStyle('.codexia-console-nav-error p', { minWidth: '0', margin: '0', lineHeight: '1.5', overflowWrap: 'anywhere' });
globalStyle('.codexia-console-nav-error', {
  '@media': { '(max-width: 35rem)': { alignItems: 'stretch', flexDirection: 'column', insetInline: '0.75rem' } },
});

export const setup = style([
  panel,
  { width: 'min(37rem, 100%)', marginInline: 'auto', marginBlockStart: 'clamp(1.5rem, 6vh, 4rem)' },
]);

export const setupForm = style({ display: 'grid', gap: '.6rem', marginBlockStart: '1.5rem' });
export const setupLabel = style({ marginBlockStart: '.35rem', fontWeight: '650' });
export const setupHint = style({ color: themeVars.muted, lineHeight: '1.55' });
export const setupSubmit = style({ justifySelf: 'start', marginBlockStart: '.6rem' });
export const setupError = style([
  lead,
  {
    padding: '.75rem',
    border: `1px solid ${themeVars.errorBorder}`,
    borderRadius: '.35rem',
    color: themeVars.errorText,
    background: themeVars.errorBg,
  },
]);
