import { style } from '@vanilla-extract/css';
import { themeVars } from '../../theme.css';
import { authoringControlHeight } from '../../ui/disclosure.css';

/** Shell frame: the single declaration site for the Desktop shell root and its masthead chrome. */
export const shell = style({
  display: 'grid',
  width: '100%',
  minWidth: '0',
  height: '100dvh',
  minHeight: '100dvh',
  gridTemplateColumns: 'minmax(0, 1fr)',
  overflow: 'hidden',
  color: themeVars.ink,
  background: themeVars.canvas,
  fontFamily: 'inherit',
  vars: { [authoringControlHeight]: themeVars.controlHeight },
  // Print: the chrome is hidden and the shell releases its fixed height.
  '@media': {
    print: { height: 'auto !important', overflow: 'visible !important', background: `${themeVars.printPaper} !important` },
  },
});

export const main = style({
  container: 'st-main / inline-size',
  position: 'relative',
  display: 'grid',
  gridTemplateRows: `minmax(${themeVars.headerHeight}, auto) minmax(0, 1fr)`,
  height: '100dvh',
  minWidth: '0',
  minHeight: '0',
  overflow: 'clip',
});

export const topbar = style({
  position: 'relative',
  zIndex: '6',
  display: 'flex',
  minWidth: '0',
  minHeight: themeVars.headerHeight,
  flexWrap: 'wrap',
  flex: '0 0 auto',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 'clamp(8px, 1vw, 16px)',
  paddingBlock: '0',
  paddingInline: 'clamp(12px, 1.5vw, 24px)',
  borderColor: themeVars.folioEdge,
  borderBottom: `1px solid ${themeVars.folioEdge}`,
  background: themeVars.canvas,
  '@media': {
    '(max-width: 900px)': { paddingBlock: '4px', rowGap: '4px' },
    print: { display: 'none !important' },
  },
});

export const identity = style({
  display: 'flex',
  minWidth: '0',
  flex: '1 1 14rem',
  alignItems: 'center',
  gap: 'clamp(14px, 2vw, 30px)',
});

export const wordmark = style({
  flex: '0 0 auto',
  color: themeVars.ink,
  font: '650 19px Georgia, "Times New Roman", serif',
  letterSpacing: '-0.045em',
  textDecoration: 'none',
  '@media': {
    '(max-width: 850px)': { fontSize: '1.1rem' },
  },
});

export const wordmarkMark = style({ color: themeVars.accentStrong });

export const places = style({
  display: 'flex',
  flex: '0 0 auto',
  alignItems: 'center',
  gap: '12px',
});

/** A compact link that still offers a 24px pointer target. */
export const place = style({
  display: 'inline-flex',
  minBlockSize: '24px',
  alignItems: 'center',
  color: themeVars.ink,
  fontSize: '12px',
  whiteSpace: 'nowrap',
});

export const breadcrumb = style({
  display: 'flex',
  minInlineSize: 0,
  maxInlineSize: '46rem',
  alignItems: 'center',
  gap: '8px',
  overflow: 'hidden',
  color: themeVars.muted,
  fontSize: '12px',
  whiteSpace: 'nowrap',
});

export const breadcrumbContext = style({
  minInlineSize: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
});

export const breadcrumbCurrent = style({
  flexShrink: '0',
  maxInlineSize: '65%',
  minInlineSize: 0,
  overflow: 'hidden',
  color: themeVars.ink,
  fontWeight: '600',
  textOverflow: 'ellipsis',
});

export const mastheadActions = style({
  display: 'flex',
  minWidth: '0',
  flex: '0 1 auto',
  marginInlineStart: 'auto',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '10px',
  '@container': {
    'st-main (inline-size < 62rem)': { gap: '5px' },
  },
  '@media': {
    '(max-width: 900px)': { flex: '1 1 100%', flexWrap: 'wrap' },
    '(max-width: 680px)': { marginLeft: 'auto' },
  },
});

export const consoleLink = style({
  '@media': {
    '(max-width: 900px)': { flex: '0 0 auto', marginInlineStart: 'auto' },
  },
});

export const headerSlot = style({
  display: 'flex',
  minWidth: '0',
  alignItems: 'center',
  gap: '6px',
  '@media': {
    '(max-width: 680px)': { flexWrap: 'wrap' },
  },
});

export const status = style({
  position: 'absolute',
  zIndex: '40',
  insetInline: 'clamp(12px, 2vw, 28px)',
  bottom: '12px',
  width: 'auto',
  height: 'auto',
  maxHeight: 'min(35dvh, 18rem)',
  padding: '0',
  border: '0',
  borderRadius: '0',
  overflow: 'visible',
  background: 'transparent',
  color: themeVars.ink,
  boxShadow: 'none',
  fontSize: '0.84rem',
  selectors: {
    '&:empty': { display: 'none' },
  },
  '@media': { print: { display: 'none !important' } },
});

export const account = style({ position: 'relative', flex: '0 0 auto' });
export const accountMenu = style({
  position: 'absolute',
  insetInlineEnd: 0,
  zIndex: 1,
  display: 'grid',
  gap: '4px',
  minWidth: 'max-content',
  padding: '8px',
  border: `1px solid ${themeVars.folioEdge}`,
  background: themeVars.canvas,
  boxShadow: themeVars.shadowPopover,
  '@media': { '(max-width: 900px)': { insetInlineStart: 0, insetInlineEnd: 'auto' } },
});
