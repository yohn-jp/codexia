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
  minHeight: themeVars.controlHeight,
  padding: '0.35rem 0.65rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: themeVars.radiusControl,
  color: themeVars.ink,
  background: themeVars.paper,
  font: 'inherit',
} satisfies StyleRule;

const controlSelectors = {
  '&:hover:not(:disabled)': { background: themeVars.surfaceHover },
  '&:disabled': { opacity: '0.55' },
  '&:focus-visible': { zIndex: '2' },
} satisfies StyleRule['selectors'];

const workspaceSurfaceAnchor = '--st-workspace-surface';
const workspaceControlsAnchor = '--st-workspace-controls';

/** The entire floating coordinate space ends before its sibling notice, without changing its origin. */
export const workspaceWithNotice = style({
  display: 'flex',
  flex: '1 1 auto',
  flexDirection: 'column',
  minInlineSize: '0',
  minBlockSize: '0',
  anchorScope: `${workspaceSurfaceAnchor}, ${workspaceControlsAnchor}`,
});

/** Maximized frames retain their viewport offsets but stop at the bottom of the actual workspace. */
const maximizedInsets = `anchor(${workspaceControlsAnchor} bottom, 145px) 14px max(42px, anchor(${workspaceSurfaceAnchor} bottom, 42px)) 70px`;
const narrowMaximizedInsets = `anchor(${workspaceControlsAnchor} bottom, 110px) 7px max(35px, anchor(${workspaceSurfaceAnchor} bottom, 35px)) 50px`;

/** Presentation of the workspace root; `--paper`, `--line` and `--toolbar-bg` are read by feature panels. */
export const workspace = style({
  anchorName: workspaceSurfaceAnchor,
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

/** Layout mode is a distinct state: a dashed frame around the whole workspace and a banner, never colour alone. */
export const layoutModeFrame = style({
  position: 'absolute',
  inset: '0',
  zIndex: '5',
  pointerEvents: 'none',
  border: `2px dashed ${themeVars.surfaceSelectedBorder}`,
  borderRadius: themeVars.radiusPanel,
});
export const layoutModeBanner = style({
  // An overlay: entering layout mode must not move the panels below the toolbar.
  position: 'absolute',
  insetBlockEnd: '12px',
  insetInlineStart: '50%',
  transform: 'translateX(-50%)',
  zIndex: '6',
  pointerEvents: 'none',
  maxWidth: 'calc(100% - 24px)',
  width: 'max-content',
  textAlign: 'center',
  margin: 0,
  padding: '0.3rem 0.65rem',
  border: `1px solid ${themeVars.surfaceSelectedBorder}`,
  borderRadius: themeVars.radiusControl,
  background: themeVars.surfaceSelected,
  color: themeVars.ink,
  fontSize: '0.85rem',
  fontWeight: '650',
});
/** Pointer-transparent frames of every place a panel can be dropped while arranging. */
export const dropZone = style({
  position: 'absolute',
  zIndex: '5',
  pointerEvents: 'none',
  boxSizing: 'border-box',
  border: `1px dashed ${themeVars.surfaceSelectedBorder}`,
  borderRadius: '4px',
  background: `color-mix(in srgb, ${themeVars.surfaceSelected} 10%, transparent)`,
});

const panelMenuAnchor = '--workspace-panel-menu-anchor';

export const panelMenu = style({ flex: '0 0 auto', anchorScope: panelMenuAnchor });
export const compactPanelMenu = style({ selectors: { '&:not([open])': { display: 'none' } } });

export const controls = style({
  position: 'relative',
  zIndex: '4',
  display: 'grid',
  flex: '0 0 auto',
  minWidth: '0',
  gap: '0.35rem',
  paddingBlock: '5px 3px',
  paddingInline: 'clamp(0.75rem, 2vw, 1.75rem)',
  borderBlockEnd: `1px solid ${themeVars.folioEdge}`,
  background: themeVars.canvas,
  // Keep the open list reachable above the maximized Workspace frames.
  selectors: { [`&:has(.${panelMenu}[open])`]: { zIndex: '37' } },
  '@container': { 'st-main (max-width: 760px)': { paddingInline: '0.75rem' } },
});

export const compactControls = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  minHeight: themeVars.headerHeight,
  anchorName: workspaceControlsAnchor,
  // The global bar and its disclosures must remain operable while a panel is maximized.
  zIndex: '37',
});

export const toolbar = style({
  position: 'relative',
  zIndex: '4',
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  flex: '1 1 auto',
  minWidth: '0',
  minHeight: themeVars.controlHeight,
  gap: 'clamp(0.25rem, 0.8vw, 0.75rem)',
  padding: '0',
  border: '0',
  overflow: 'visible',
  background: themeVars.canvas,
  '@container': { 'st-main (max-width: 760px)': { gap: '0.25rem' } },
});

export const compactToolbar = style({ flex: '0 1 auto' });

export const presets = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'nowrap',
  minWidth: '0',
  gap: 'clamp(0.15rem, 0.45vw, 0.5rem)',
  '@container': { 'st-main (max-width: 760px)': { flex: '1 1 auto' } },
});

export const destinations = style([
  presets,
  {
    marginInlineEnd: 'auto',
    flexWrap: 'wrap',
  },
]);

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
  minWidth: themeVars.controlHeight,
  paddingInline: 'clamp(0.45rem, 0.9vw, 0.8rem)',
  fontSize: '12px',
  fontWeight: '600',
  selectors: { '&:focus-visible': { zIndex: '2' } },
});

export const panelMenuSummary = style({ anchorName: panelMenuAnchor });

export const panelMenuList = style({
  position: 'absolute',
  insetBlockStart: 'calc(100% + 0.25rem)',
  insetInlineEnd: '0',
  display: 'grid',
  boxSizing: 'border-box',
  inlineSize: 'min(28rem, 100%)',
  gridTemplateColumns: 'minmax(0, 1fr)',
  maxBlockSize: 'min(65dvh, 32rem)',
  gap: '0',
  padding: '0.75rem',
  overflow: 'auto',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.45rem',
  background: themeVars.paper,
  boxShadow: themeVars.shadowBar,
  overscrollBehavior: 'contain',
  '@supports': {
    '(position-area: block-end span-all) and (position-try-fallbacks: flip-block)': {
      position: 'fixed',
      inset: 'auto',
      positionAnchor: panelMenuAnchor,
      positionArea: 'block-end span-all',
      justifySelf: 'anchor-center',
      alignSelf: 'start',
      marginBlock: '0.25rem',
      marginInline: '0.5rem',
      inlineSize: 'min(28rem, calc(100% - 1rem))',
      maxBlockSize: 'min(65dvh, 32rem, calc(100% - 0.5rem))',
      positionTryFallbacks: 'flip-block',
      positionTryOrder: 'most-block-size',
    },
  },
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
  minHeight: themeVars.controlHeight,
  padding: '0.55rem 0.7rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.3rem',
  color: themeVars.ink,
  background: themeVars.paper,
});

export const panelMenuGroup = style({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: '0' });

export const panelMenuHeading = style({
  margin: '0',
  paddingBlock: '0.75rem 0.25rem',
  fontSize: '0.75rem',
  fontWeight: '600',
  color: themeVars.muted,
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

export const layoutActions = style({
  display: 'flex',
  alignItems: 'center',
  gap: '0.35rem',
});

export const layout = style({
  width: '100%',
  height: '100%',
  minWidth: '0',
  minHeight: '0',
  flex: '1 1 auto',
  overflow: 'hidden',
  gap: '0',
  padding: `clamp(${themeVars.spaceXs}, 1.3dvh, ${themeVars.spaceMd})`,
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
  gap: horizontal ? '0' : themeVars.spaceSm,
  background: 'transparent',
  ...(horizontal ? { '@media': { '(max-width: 760px)': { minWidth: '540px' } } } : {}),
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

export const tabBar = style({
  display: 'flex',
  alignItems: 'center',
  flex: '0 0 auto',
  minWidth: '0',
  borderBottom: `1px solid ${themeVars.line}`,
  background: themeVars.toolbarBg,
});

export const tabPicker = style({
  flex: '0 0 auto',
  width: '4.5rem',
  minHeight: '2rem',
  marginInlineEnd: '0.5rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.3rem',
  color: themeVars.ink,
  background: themeVars.paper,
});

export const tabs = style({
  display: 'flex',
  minWidth: '0',
  flex: '1 1 auto',
  gap: '0.2rem',
  padding: '5px 0.5rem',
  scrollPaddingInline: '5px',
  overflowX: 'auto',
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
  borderRadius: themeVars.radiusPanel,
  background: 'transparent',
  ...(maximized
    ? {
        position: 'fixed',
        inset: maximizedInsets,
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
    '&:focus-visible': { outline: `2px solid ${themeVars.focusRing}`, outlineOffset: '-2px' },
  },
});
// Preserve split geometry and mounted content while keeping the covered surface out of sight and focus.
export const coveredByMaximized = style({ visibility: 'hidden' });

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
  display: hideHeading ? 'none' : editing ? 'grid' : 'flex',
  cursor: editing ? 'grab' : 'default',
  userSelect: 'none',
  selectors: { '&:focus-visible': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '2px' } },
  flex: '0 0 auto',
  alignItems: 'center',
  gap: '0.4rem',
  minHeight: '38px',
  padding: editing ? '2px 0.4rem' : '6px clamp(14px, 2vw, 26px)',
  ...(editing && {
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    gridTemplateAreas: '"title actions"',
  }),
  border: '0',
  background: editing ? themeVars.surfaceSelected : 'transparent',
});
export const panelHeading = styleVariants(
  { plain: [false, false], editing: [true, false], hidden: [false, true] },
  ([editing, hideHeading]) => headingRule(editing, hideHeading),
);

export const panelTitle = style({
  gridArea: 'title',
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

const actionRow = style({
  display: 'flex',
  flex: '0 0 auto',
  gridArea: 'actions',
  alignItems: 'center',
  whiteSpace: 'nowrap',
  gap: '4px',
});
export const frameActions = styleVariants({
  shown: [actionRow],
  quiet: [
    actionRow,
    {
      '@media': {
        '(hover: hover) and (pointer: fine)': {
          selectors: {
            [`${panelHeading.plain}:not(:hover):not(:focus-within) &`]: {
              inlineSize: '0',
              overflow: 'hidden',
              opacity: 0,
              pointerEvents: 'none',
            },
          },
        },
      },
    },
  ],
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

/** The notice takes space below the panels without shifting their starting edge or covering the toolbar. */
export const messageLine = style({
  flex: '0 0 auto',
  alignSelf: 'center',
  maxInlineSize: '100%',
  maxBlockSize: '25%',
  overflow: 'auto',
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
// The compact bar is part of the Workspace but never part of its floating content area.
const floatDisplayedTop = `max(anchor-size(${workspaceControlsAnchor} height, 0px), min(${floatTop}, calc(100% - ${floatHeight})))`;
const floatAvailableHeight = `max(0px, calc(100% - ${floatDisplayedTop}))`;

const floatFrameRule = (maximized: boolean): StyleRule => ({
  position: maximized ? 'fixed' : 'absolute',
  zIndex: maximized ? '35' : '8',
  display: 'flex',
  flexDirection: 'column',
  minWidth: '180px',
  boxSizing: 'border-box',
  minHeight: maximized ? '0' : `min(150px, ${floatAvailableHeight})`,
  ...(maximized
    ? { inset: maximizedInsets, width: 'auto', height: 'auto', maxWidth: 'none', maxHeight: 'none', resize: 'none' }
    : {
        left: floatDisplayedLeft,
        top: floatDisplayedTop,
        width: floatWidth,
        height: floatHeight,
        maxWidth: `calc(100% - ${floatDisplayedLeft})`,
        maxHeight: floatAvailableHeight,
        resize: 'both',
      }),
  border: `1px solid ${themeVars.line}`,
  borderRadius: '8px',
  background: themeVars.paper,
  boxShadow: themeVars.shadowFloatActive,
  overflow: 'hidden',
  ...(maximized ? { '@media': { '(max-width: 760px)': { inset: narrowMaximizedInsets } } } : {}),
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

export const floatContent = style({ minWidth: '0', minHeight: '0', overflow: 'auto', flex: '1' });

/** Hit-testing is derived from the same layout as this pointer-transparent return target. */
export const dragHint = style({
  position: 'fixed',
  left: 0,
  top: 0,
  zIndex: '36',
  pointerEvents: 'none',
  display: 'grid',
  placeItems: 'center',
  border: `2px solid ${themeVars.surfaceSelectedBorder}`,
  borderRadius: themeVars.radiusPanel,
  background: `color-mix(in srgb, ${themeVars.surfaceSelected} 72%, transparent)`,
  color: themeVars.ink,
  fontWeight: '650',
  fontSize: '0.85rem',
  selectors: {
    '&[hidden]': { display: 'none' },
    '&[data-slot="true"]': { background: themeVars.focusRing, borderColor: themeVars.focusRing },
  },
});
export const contextMenu = style({
  position: 'fixed',
  margin: 0,
  inset: 'auto',
  background: themeVars.canvas,
  color: themeVars.ink,
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '8px',
  padding: '6px',
  selectors: { '&:popover-open': { display: 'grid' } },
});

/** Temporary reference does not resize, move or overwrite the saved workspace. */
export const referenceFrame = style({
  position: 'absolute',
  insetInlineEnd: '0.5rem',
  insetBlockStart: `max(3.5rem, anchor(${workspaceControlsAnchor} bottom, 3.5rem))`,
  insetBlockEnd: '0.5rem',
  zIndex: '36',
  display: 'flex',
  flexDirection: 'column',
  inlineSize: 'min(28rem, calc(100% - 1rem))',
  minBlockSize: '0',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '8px',
  background: themeVars.paper,
  boxShadow: themeVars.shadowFloatActive,
  overflow: 'hidden',
});
export const referenceSuspended = style({ display: 'none' });
export const referenceHeader = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '0.35rem',
  padding: '0.4rem 0.65rem',
  borderBlockEnd: `1px solid ${themeVars.line}`,
  background: themeVars.toolbarBg,
});
