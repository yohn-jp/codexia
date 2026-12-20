import { createVar, type StyleRule, style, styleVariants } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

// Runtime geometry of a floating panel. The inline style sets these; the classes read them.
export const floatLeft = createVar();
export const floatTop = createVar();
export const floatWidth = createVar();
export const floatHeight = createVar();

/** Custom-property names of the floating geometry, for the inline style that sets them (px). */
const varName = (ref: string): string => ref.slice(4, -1);
export const floatVarNames = {
  left: varName(floatLeft),
  top: varName(floatTop),
  width: varName(floatWidth),
  height: varName(floatHeight),
};

/** Shared look of the workspace's own buttons: every property the former generic rule supplied. */
const controlBase = {
  minHeight: '2.75rem',
  padding: '0.35rem 0.65rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.ink,
  background: themeVars.paper,
  font: 'inherit',
} satisfies StyleRule;

const controlSelectors = {
  '&:hover:not(:disabled)': { background: themeVars.surfaceHover },
  '&:disabled': { opacity: '0.55' },
  '&:focus-visible': { zIndex: '2' },
} satisfies StyleRule['selectors'];

/** Presentation of the workspace root; `--paper`, `--line` and `--toolbar-bg` are read by feature panels. */
export const workspace = style({
  position: 'relative',
  display: 'flex',
  width: '100%',
  minWidth: '0',
  minHeight: '0',
  flex: '1 1 auto',
  flexDirection: 'column',
  overflow: 'hidden',
  color: themeVars.ink,
  background: themeVars.canvas,
  font: 'inherit',
  border: '0',
  vars: { [themeVars.paper]: themeVars.canvas, [themeVars.line]: themeVars.folioEdge, [themeVars.toolbarBg]: themeVars.canvas },
});

const controlsRule = (editing: boolean): StyleRule => ({
  position: 'relative',
  zIndex: '4',
  display: 'grid',
  flex: '0 0 auto',
  minWidth: '0',
  alignItems: editing ? 'stretch' : 'center',
  flexWrap: editing ? 'wrap' : 'nowrap',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  minHeight: 'calc(2.75rem + 5px)',
  gap: 'clamp(0.4rem, 1vw, 0.9rem)',
  paddingTop: '5px',
  paddingInline: 'clamp(0.75rem, 2vw, 1.75rem)',
  overflow: 'visible',
  border: '0',
  borderBottom: `1px solid ${themeVars.folioEdge}`,
  background: themeVars.canvas,
  ...(editing ? {} : { '@media': { '(max-width: 680px)': { flexWrap: 'wrap' } } }),
  '@container': {
    'st-main (max-width: 760px)': { gap: '0.35rem', paddingInline: '0.75rem' },
    'st-main (max-width: 540px)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
});
export const controls = styleVariants({ idle: false, editing: true }, editing => controlsRule(editing));

export const toolbar = style({
  position: 'relative',
  zIndex: '4',
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  flex: '1 1 auto',
  minWidth: '0',
  minHeight: '2.75rem',
  gap: 'clamp(0.25rem, 0.8vw, 0.75rem)',
  padding: '0',
  border: '0',
  overflow: 'visible',
  background: themeVars.canvas,
  '@container': { 'st-main (max-width: 760px)': { gap: '0.25rem' } },
});

export const presets = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'nowrap',
  minWidth: '0',
  gap: 'clamp(0.15rem, 0.45vw, 0.5rem)',
  '@container': { 'st-main (max-width: 760px)': { flex: '1 1 auto' } },
});

export const presetLabel = style({
  marginInlineEnd: '4px',
  color: themeVars.muted,
  fontSize: '10px',
  letterSpacing: '0.04em',
  whiteSpace: 'nowrap',
  '@media': { '(max-width: 900px)': { display: 'none' } },
});

/** Placement and label scale only; tone, border and state come from ui/Button. */
export const presetButton = style({
  minWidth: '2.75rem',
  paddingInline: 'clamp(0.45rem, 0.9vw, 0.8rem)',
  fontSize: '12px',
  fontWeight: '600',
  selectors: { '&:focus-visible': { zIndex: '2' } },
});

export const panelMenu = style({ flex: '0 0 auto' });

export const panelMenuSummary = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: '2.75rem',
  minHeight: '2.75rem',
  paddingBlock: '6px',
  paddingInline: 'clamp(0.45rem, 0.9vw, 0.8rem)',
  border: '1px solid transparent',
  borderRadius: '0.35rem',
  cursor: 'pointer',
  color: themeVars.muted,
  background: 'transparent',
  fontSize: '11px',
});

export const panelMenuList = style({
  position: 'absolute',
  top: 'calc(100% + 0.25rem)',
  insetInlineStart: '0',
  display: 'grid',
  boxSizing: 'border-box',
  width: 'min(28rem, 100%)',
  gridTemplateColumns: 'minmax(0, 1fr)',
  maxHeight: 'min(65dvh, 32rem)',
  gap: '0',
  padding: '0.75rem',
  overflow: 'auto',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.45rem',
  background: themeVars.paper,
  boxShadow: themeVars.shadowBar,
});

export const panelMenuSearch = style({
  display: 'grid',
  gap: '0.25rem',
  paddingBlockEnd: '0.75rem',
  fontSize: '0.875rem',
  color: themeVars.muted,
});

export const panelMenuSearchInput = style({
  width: '100%',
  minWidth: '0',
  minHeight: '2.75rem',
  padding: '0.55rem 0.7rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.3rem',
  color: themeVars.ink,
  background: themeVars.paper,
});

export const panelMenuItem = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '0.5rem',
  minWidth: '0',
  paddingBlock: '0.5rem',
  borderTop: `1px solid ${themeVars.line}`,
});

export const panelMenuIdentity = style({
  display: 'grid',
  flex: '1 1 11rem',
  minWidth: '0',
  gap: '0.125rem',
});

export const panelMenuItemTitle = style({
  fontSize: '0.875rem',
  fontWeight: '600',
  overflowWrap: 'anywhere',
});

export const panelMenuState = style({ fontSize: '0.75rem', color: themeVars.muted });

export const panelMenuActions = style({
  display: 'flex',
  flex: '0 1 auto',
  maxWidth: '100%',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '0.25rem',
  minWidth: '0',
  whiteSpace: 'nowrap',
});

export const saveButton = style({
  marginLeft: 'auto',
  minWidth: '2.75rem',
  paddingInline: 'clamp(0.45rem, 0.9vw, 0.8rem)',
  fontSize: '11px',
  fontWeight: '700',
  selectors: { '&:focus-visible': { zIndex: '2' } },
});

const moveMenuRule = (editing: boolean): StyleRule => ({
  position: editing ? 'static' : 'relative',
  zIndex: '5',
  flex: editing ? '1 0 100%' : '0 0 auto',
  alignSelf: editing ? 'stretch' : 'center',
  justifySelf: editing ? 'stretch' : 'end',
  border: '0',
  ...(editing
    ? { display: 'grid', gridColumn: '1 / -1', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', margin: '0' }
    : { marginRight: '14px' }),
  ...(editing
    ? {}
    : {
        '@media': {
          '(max-width: 900px)': { marginRight: '8px' },
          '(max-width: 680px)': { margin: '0 8px 6px auto' },
        },
      }),
});
export const moveMenu = styleVariants({ idle: false, editing: true }, editing => moveMenuRule(editing));

const moveSummaryRule = (open: boolean): StyleRule => ({
  cursor: 'pointer',
  userSelect: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: '2.75rem',
  minHeight: '2.75rem',
  paddingBlock: '6px',
  paddingInline: 'clamp(0.45rem, 0.9vw, 0.8rem)',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.25rem',
  color: open ? themeVars.ink : themeVars.muted,
  background: open ? themeVars.paper : 'transparent',
  ...(open ? { borderColor: themeVars.line, justifySelf: 'end' } : {}),
  fontSize: '12px',
  fontWeight: '600',
  whiteSpace: 'nowrap',
});
export const moveMenuSummary = styleVariants({ idle: false, open: true }, open => moveSummaryRule(open));

const moveControlsRule = (open: boolean): StyleRule => ({
  display: open ? 'grid' : 'none',
  position: 'static',
  top: 'calc(100% + 5px)',
  right: '0',
  flexWrap: 'wrap',
  justifySelf: 'end',
  width: 'min(42rem, 100%)',
  maxHeight: 'min(70dvh, 28rem)',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  alignItems: 'end',
  gap: '0.75rem',
  padding: '1rem',
  overflow: 'auto',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.5rem',
  background: themeVars.paper,
  boxShadow: 'none',
  ...(open ? { '@container': { 'st-main (max-width: 540px)': { gridTemplateColumns: 'minmax(0, 1fr)' } } } : {}),
});
export const moveControls = styleVariants({ idle: false, open: true }, open => moveControlsRule(open));

export const moveLabel = style({
  display: 'flex',
  minWidth: '0',
  flexDirection: 'column',
  alignItems: 'stretch',
  gap: '0.35rem',
  color: themeVars.muted,
  fontSize: 'inherit',
});

export const moveSelect = style({
  width: '100%',
  minWidth: '0',
  maxWidth: 'none',
  minHeight: '2.75rem',
  padding: '0.3rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.ink,
  background: themeVars.paper,
  font: 'inherit',
});

export const moveButton = style({
  minWidth: '7rem',
  gridColumn: '1 / -1',
  justifySelf: 'end',
  fontSize: '12px',
  fontWeight: '650',
  '@container': { 'st-main (max-width: 540px)': { gridColumn: 'auto', justifySelf: 'stretch' } },
  selectors: { '&:focus-visible': { zIndex: '2' } },
});

export const layout = style({
  width: '100%',
  height: '100%',
  minWidth: '0',
  minHeight: '0',
  flex: '1 1 auto',
  overflow: 'hidden',
  gap: '0',
  padding: '12px',
  background: themeVars.canvas,
  '@media': { '(max-width: 760px)': { overflow: 'auto' } },
});

export const split = styleVariants({ horizontal: true, vertical: false }, horizontal => ({
  display: 'flex',
  width: '100%',
  height: '100%',
  minWidth: '0',
  minHeight: '0',
  overflow: 'hidden',
  gap: horizontal ? '0' : '7px',
  background: 'transparent',
  ...(horizontal ? { '@media': { '(max-width: 760px)': { minWidth: '720px' } } } : {}),
}));

export const resizablePanel = style({
  width: '100%',
  height: '100%',
  minWidth: '0',
  minHeight: '0',
  overflow: 'hidden',
});

const resizeHandleRule = (horizontal: boolean): StyleRule => ({
  position: 'relative',
  zIndex: '1',
  flex: '0 0 auto',
  touchAction: 'none',
  ...(horizontal ? { width: '7px' } : { height: '7px' }),
  cursor: horizontal ? 'col-resize' : 'row-resize',
  background: 'transparent',
  selectors: {
    '&:hover, &[data-resize-handle-active]': { background: themeVars.surfaceSelectedBorder },
    '&::after': { background: themeVars.folioEdge, transition: 'background-color 140ms ease' },
    '&:hover::after': { background: themeVars.accentStrong },
    '&:focus-visible': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '2px' },
    '&:focus-visible::after': { background: themeVars.focusRing },
  },
  '@media': {
    '(prefers-reduced-motion: reduce)': { selectors: { '&::after': { transition: 'none' } } },
  },
});
export const resizeHandle = styleVariants({ horizontal: true, vertical: false }, h => resizeHandleRule(h));

export const stack = style({
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
  height: '100%',
  minWidth: '0',
  minHeight: '0',
  overflow: 'hidden',
  background: themeVars.folio,
});

export const tabs = style({
  display: 'flex',
  minWidth: '0',
  flex: '0 0 auto',
  gap: '0.2rem',
  padding: '5px 0.5rem',
  scrollPaddingInline: '5px',
  overflowX: 'auto',
  borderBottom: `1px solid ${themeVars.line}`,
  background: themeVars.toolbarBg,
});

export const tab = style({
  ...controlBase,
  flex: '0 0 auto',
  whiteSpace: 'nowrap',
  fontSize: '0.875rem',
  border: '0',
  borderRadius: '0',
  borderBlockEnd: '3px solid transparent',
  background: 'transparent',
  selectors: {
    ...controlSelectors,
    '&[aria-selected="true"]': {
      borderBlockEndColor: themeVars.accentStrong,
      color: themeVars.accentStrong,
      fontWeight: '700',
    },
  },
});

export const tabPanel = style({
  width: '100%',
  height: '100%',
  minWidth: '0',
  minHeight: '0',
  flex: '1 1 auto',
  overflow: 'hidden',
});

const panelRule = (maximized: boolean, editor: boolean, elsewhere: boolean): StyleRule => ({
  display: 'flex',
  flexDirection: 'column',
  minWidth: '0',
  minHeight: '0',
  overflow: 'hidden',
  border: '0',
  borderRadius: '6px',
  background: 'transparent',
  ...(maximized
    ? {
        position: 'fixed',
        inset: '145px 14px 42px 70px',
        width: 'auto',
        height: 'auto',
        maxWidth: 'none',
        maxHeight: 'none',
        zIndex: '30',
        border: `1px solid ${themeVars.line}`,
        boxShadow: themeVars.shadowFloat,
      }
    : { width: '100%', height: '100%' }),
  ...(editor ? { containerName: 'editor-panel', containerType: 'inline-size' } : {}),
  ...(elsewhere ? { '@media': { '(max-width: 760px)': { maxWidth: '100vw' } } } : {}),
  selectors: {
    '&:focus': { outline: `2px solid ${themeVars.focusRing}`, outlineOffset: '-2px' },
  },
});
export const panel = styleVariants(
  {
    plain: [false, false, false],
    editor: [false, true, false],
    maximized: [true, false, false],
    'editor-maximized': [true, true, false],
    'plain-elsewhere': [false, false, true],
    'editor-elsewhere': [false, true, true],
  },
  ([maximized, editor, elsewhere]) => panelRule(maximized, editor, elsewhere),
);

const headingRule = (editing: boolean, hideHeading: boolean): StyleRule => ({
  position: 'relative',
  zIndex: '1',
  display: hideHeading ? 'none' : 'flex',
  flex: '0 0 auto',
  alignItems: 'center',
  gap: '0.4rem',
  minHeight: '38px',
  padding: '6px clamp(14px, 2vw, 26px)',
  border: '0',
  background: editing ? themeVars.surfaceSelected : 'transparent',
});
export const panelHeading = styleVariants(
  { plain: [false, false], editing: [true, false], hidden: [false, true] },
  ([editing, hideHeading]) => headingRule(editing, hideHeading),
);

export const panelTitle = style({
  minWidth: '0',
  flex: '1 1 auto',
  margin: '0',
  overflow: 'hidden',
  color: themeVars.muted,
  fontSize: '0.875rem',
  fontWeight: '600',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const frameActions = styleVariants({ idle: false, editing: true }, editing => ({
  display: editing ? 'flex' : 'none',
  alignItems: 'center',
  gap: '4px',
}));

const frameButtonRule = (hide: boolean): StyleRule => ({
  minWidth: '28px',
  minHeight: '2.75rem',
  paddingBlock: '3px',
  paddingInline: hide ? '0.45rem' : '6px',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '4px',
  color: themeVars.muted,
  background: 'transparent',
  fontSize: '12px',
  selectors: controlSelectors,
});
export const frameButton = style(frameButtonRule(false));
export const hideButton = style(frameButtonRule(true));

export const dragGrip = style({
  flex: '0 0 auto',
  paddingBlock: '4px',
  paddingInline: '6px',
  border: '1px solid transparent',
  borderRadius: '0.3rem',
  color: themeVars.muted,
  background: 'transparent',
  cursor: 'grab',
  userSelect: 'none',
  selectors: { '&:active': { cursor: 'grabbing' } },
});

export const dropZones = style({
  display: 'flex',
  flex: '0 0 auto',
  gap: '3px',
  '@media': { '(max-width: 42rem)': { display: 'none' } },
});

export const dropZone = style({
  display: 'grid',
  width: '22px',
  height: '22px',
  placeItems: 'center',
  border: `1px dashed ${themeVars.surfaceSelectedBorder}`,
  borderRadius: '0.25rem',
  color: themeVars.accentStrong,
  background: themeVars.surfaceSubtle,
  fontSize: '0.72rem',
});

export const panelBody = styleVariants({ plain: 'plain', editor: 'editor', outline: 'outline' }, variant => ({
  minWidth: '0',
  minHeight: '0',
  flex: '1 1 auto',
  overflow: 'auto',
  overscrollBehavior: 'contain',
  border: '0',
  background: variant === 'editor' ? themeVars.folio : 'transparent',
  ...(variant === 'outline'
    ? {
        paddingInline: 'clamp(14px, 1.8vw, 24px)',
        borderInlineEnd: `1px solid ${themeVars.folioEdge}`,
        background: `color-mix(in srgb, ${themeVars.canvas} 94%, ${themeVars.paper})`,
      }
    : {}),
}));

export const unavailable = style({ margin: '1rem', color: themeVars.muted });

export const messageLine = style({
  flex: '0 0 auto',
  minHeight: '0',
  margin: '0',
  paddingBlock: '3px',
  paddingInline: 'clamp(18px, 3vw, 44px)',
  color: themeVars.accentStrong,
  fontSize: '11px',
});

export const storageState = style({
  flex: '0 0 auto',
  minHeight: '0',
  margin: '0',
  paddingBlock: '3px',
  paddingInline: 'clamp(18px, 3vw, 44px)',
  color: themeVars.muted,
  fontSize: '11px',
});

export const warning = style({
  flex: '0 0 auto',
  margin: '0',
  padding: '0.25rem 0.7rem',
  color: themeVars.errorText,
  background: themeVars.errorBg,
  fontSize: '0.76rem',
});

// Fit the saved rectangle to the Workspace without changing the saved geometry.
const floatDisplayedLeft = `max(0px, min(${floatLeft}, calc(100% - ${floatWidth})))`;
const floatDisplayedTop = `max(0px, min(${floatTop}, calc(100% - ${floatHeight})))`;

const floatFrameRule = (maximized: boolean): StyleRule => ({
  position: maximized ? 'fixed' : 'absolute',
  zIndex: maximized ? '35' : '8',
  display: 'flex',
  flexDirection: 'column',
  minWidth: '180px',
  minHeight: '150px',
  ...(maximized
    ? { inset: '145px 14px 42px 70px', width: 'auto', height: 'auto', maxWidth: 'none', maxHeight: 'none', resize: 'none' }
    : {
        left: floatDisplayedLeft,
        top: floatDisplayedTop,
        width: floatWidth,
        height: floatHeight,
        maxWidth: `calc(100% - ${floatDisplayedLeft})`,
        maxHeight: `calc(100% - ${floatDisplayedTop})`,
        resize: 'both',
      }),
  border: `1px solid ${themeVars.line}`,
  borderRadius: '8px',
  background: themeVars.paper,
  boxShadow: themeVars.shadowFloatActive,
  overflow: 'hidden',
  ...(maximized ? { '@media': { '(max-width: 760px)': { inset: '110px 7px 35px 50px' } } } : {}),
  selectors: { '&:focus-within': { zIndex: maximized ? '35' : '9' } },
});
export const floatFrame = styleVariants({ plain: false, maximized: true }, m => floatFrameRule(m));

export const floatHandle = style({
  display: 'flex',
  alignItems: 'center',
  flex: '0 0 38px',
  gap: '5px',
  padding: '5px 9px',
  borderBottom: `1px solid ${themeVars.line}`,
  color: themeVars.ink,
  background: themeVars.toolbarBg,
  cursor: 'grab',
  touchAction: 'none',
  userSelect: 'none',
  selectors: { '&:active': { cursor: 'grabbing' } },
});

export const floatMark = style({ pointerEvents: 'none', color: themeVars.muted, padding: '0 4px' });

export const floatTitle = style({
  minWidth: '0',
  flex: '1',
  overflow: 'hidden',
  pointerEvents: 'none',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: '12px',
  fontWeight: '650',
});

export const floatHandleButton = style({
  ...controlBase,
  flex: '0 0 auto',
  padding: '3px 7px',
  fontSize: '11px',
  selectors: controlSelectors,
});

export const floatContent = style({ minWidth: '0', minHeight: '0', overflow: 'auto', flex: '1' });
