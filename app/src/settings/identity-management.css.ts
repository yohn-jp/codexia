import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';
import { statusMarginBlock } from '../ui/status.css';

/** Section rhythm is a typed variable so the desktop dialog can tighten it without restyling sections from an ancestor. */
const sectionSpacing = createVar();
const sectionPadding = createVar();

const plainText = style({ margin: '0', lineHeight: '1.55' });
const note = style([plainText, { color: themeVars.muted, fontSize: '0.875rem' }]);
const formGrid = style({ display: 'grid', gap: '0.55rem', minWidth: '0' });
const skeleton = style({
  display: 'block',
  width: 'min(100%, 30rem)',
  height: '0.8rem',
  borderRadius: '0.2rem',
  background: themeVars.surfaceSubtle,
});

export const root = style({ minWidth: '0', color: themeVars.ink });
export const content = style({ minWidth: '0' });

export const heading = recipe({
  base: { margin: '0', color: themeVars.ink, fontFamily: 'inherit', fontWeight: '650', lineHeight: '1.4' },
  variants: {
    level: {
      h2: { fontSize: '1.125rem' },
      h3: { fontSize: '1rem' },
      h4: { fontSize: '1rem' },
      h5: { fontSize: '0.875rem' },
    },
  },
});

export const section = style({
  minWidth: '0',
  selectors: {
    '& + &': {
      marginBlockStart: fallbackVar(sectionSpacing, '1.45rem'),
      paddingBlockStart: fallbackVar(sectionPadding, '1.35rem'),
      borderBlockStart: `1px solid ${themeVars.line}`,
    },
  },
});

export const sessionsHeading = style({ marginBlockEnd: '0.75rem' });
export const providerActions = style({ display: 'flex', flexWrap: 'wrap', gap: '0.55rem', marginBlockStart: '0.55rem' });
export const providerForm = style([formGrid, { marginBlockStart: '1rem', justifyItems: 'start' }]);
export const intro = style([note, { marginBlock: '0.45rem 1rem' }]);
export const hint = style([note, { marginBlockStart: '0.5rem' }]);
export const empty = style([note, { marginBlockStart: '0.7rem' }]);
export const meta = style([note, { overflowWrap: 'anywhere' }]);
export const userAgentText = style([meta, { maxWidth: '54ch' }]);
export const currentLabel = style([note, { gridColumn: '1 / -1' }]);
export const confirmText = style([plainText, { fontWeight: '600' }]);
export const fieldLabel = style({ color: themeVars.ink, fontSize: '0.875rem', fontWeight: '600' });

export const addForm = style([
  formGrid,
  {
    marginBlock: '0.9rem 1rem',
    paddingBlockEnd: '1rem',
    borderBlockEnd: `1px solid ${themeVars.line}`,
  },
]);

export const formRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: '0.65rem',
  minWidth: '0',
  '@media': {
    '(max-width: 640px)': { alignItems: 'stretch', flexDirection: 'column' },
  },
});
export const formRowInput = style({ flex: '1 1 16rem' });
export const formRowButton = style({
  flex: '0 0 auto',
  '@media': {
    '(max-width: 640px)': { width: '100%' },
  },
});

export const list = style({ display: 'grid', gap: '0', margin: '0', padding: '0', listStyle: 'none' });
export const listItem = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'start',
  gap: '0.75rem 1rem',
  minWidth: '0',
  paddingBlock: '1rem',
  borderBlockStart: `1px solid ${themeVars.line}`,
  '@media': {
    '(max-width: 640px)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
});
export const itemMain = style({ display: 'grid', gap: '0.28rem', minWidth: '0' });
export const actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '0.5rem',
  '@media': {
    '(max-width: 640px)': { gridColumn: '1' },
  },
});
export const actionButton = style({
  '@media': {
    '(max-width: 640px)': { flex: '1 1 auto' },
  },
});

export const inlineConfirm = style({
  gridColumn: '1 / -1',
  marginBlockStart: '0.15rem',
  display: 'grid',
  gap: '0.65rem',
  paddingBlockStart: '0.7rem',
  borderBlockStart: `1px solid ${themeVars.line}`,
});

/** Status boxes: tone comes from StatusMessage; these classes only add the box and assign the spacing variable. */
export const errorBox = style({
  vars: { [statusMarginBlock]: '0.65rem' },
  padding: '0.65rem 0.75rem',
  border: `1px solid ${themeVars.errorBorder}`,
  borderRadius: '0.4rem',
  background: themeVars.errorBg,
  overflowWrap: 'anywhere',
});
export const messageBox = style({
  vars: { [statusMarginBlock]: '0.65rem' },
  padding: '0.65rem 0.75rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.4rem',
  background: themeVars.surfaceSubtle,
  overflowWrap: 'anywhere',
});

export const loading = style({ display: 'grid', gap: '0.65rem', paddingBlock: '0.75rem' });
export const skeletonBar = skeleton;
export const skeletonBarShort = style([skeleton, { width: 'min(72%, 20rem)' }]);

export const unavailable = style([
  root,
  {
    marginBlockStart: '1rem',
    padding: '1rem',
    border: `1px solid ${themeVars.line}`,
    borderRadius: '0.55rem',
    background: themeVars.paper,
  },
]);
export const unavailableText = style({ margin: '0', marginBlockStart: '0.5rem', color: themeVars.muted, lineHeight: '1.55' });
export const unavailableInline = style({
  margin: '0',
  maxWidth: '19rem',
  color: themeVars.muted,
  fontSize: '0.875rem',
  lineHeight: '1.4',
});

export const dialog = style({
  vars: {
    [sectionSpacing]: '1.25rem',
    [sectionPadding]: '1.15rem',
  },
  boxSizing: 'border-box',
  width: 'min(48rem, calc(100vw - 2rem))',
  maxWidth: 'calc(100vw - 2rem)',
  maxHeight: 'min(88dvh, 54rem)',
  padding: '1.4rem clamp(1rem, 3vw, 1.8rem) 1.6rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.8rem',
  color: themeVars.ink,
  background: themeVars.paper,
  boxShadow: `0 12px 38px ${themeVars.focusShadow}`,
  overscrollBehavior: 'contain',
  selectors: {
    '&::backdrop': {
      overflow: 'hidden',
      background: themeVars.focusShadow,
      overscrollBehavior: 'contain',
    },
  },
  '@media': {
    '(max-width: 640px)': {
      width: 'calc(100vw - 1rem)',
      maxWidth: 'calc(100vw - 1rem)',
      maxHeight: '92dvh',
      padding: '1rem',
    },
  },
});

export const dialogHeader = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '1rem',
  marginBlockEnd: '1rem',
  paddingBlockEnd: '0.9rem',
  borderBlockEnd: `1px solid ${themeVars.line}`,
  '@media': {
    '(max-width: 640px)': { alignItems: 'flex-start' },
  },
});
