import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

// Shared declarations are spread into single classes; no property is set by both a base class and a variant class.
const metaRowBase = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  justifyContent: 'space-between',
  gap: '0.5rem',
  color: themeVars.muted,
  fontSize: '0.72rem',
  fontWeight: '700',
  letterSpacing: '0.08em',
} as const;

const preStandard = {
  maxHeight: '22rem',
  margin: '0.3rem 0 0',
  fontSize: '0.74rem',
  lineHeight: '1.5',
} as const;

const preBase = {
  maxWidth: '100%',
  overflow: 'auto',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
  color: themeVars.ink,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
} as const;

export const root = style({
  container: 'native-review / inline-size',
  minWidth: '0',
  margin: '0',
  padding: 'clamp(0.75rem, 2.2cqi, 1.4rem)',
  border: '0',
  borderRadius: '0',
  color: themeVars.ink,
  background: 'transparent',
});

export const masthead = style({
  display: 'flex',
  alignItems: 'flex-end',
  justifyContent: 'space-between',
  gap: '1rem',
  padding: '0.25rem 0 1rem',
  borderBottom: `1px solid ${themeVars.line}`,
});
export const mastheadTitle = style({ margin: '0', color: themeVars.ink, fontSize: '1.15rem', lineHeight: '1.35' });
export const intro = style({
  maxWidth: '42rem',
  margin: '0.35rem 0 0',
  color: themeVars.muted,
  fontSize: '0.84rem',
  lineHeight: '1.55',
});

export const toolbar = style({
  display: 'flex',
  minWidth: '0',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '0.6rem 1rem',
  margin: '0.6rem 0',
  padding: '0.7rem 0',
  borderBottom: `1px solid ${themeVars.line}`,
  color: themeVars.muted,
  fontSize: '0.82rem',
});
export const toolbarStatus = style({ flex: '1 1 100%' });
export const refreshButton = style({ marginInlineStart: 'auto', fontSize: '0.82rem' });

export const notice = recipe({
  variants: {
    tone: {
      error: {
        border: `1px solid ${themeVars.errorBorder}`,
        borderRadius: '0.4rem',
        color: themeVars.errorText,
        background: themeVars.errorBg,
        lineHeight: '1.55',
      },
      pending: { color: themeVars.muted, fontSize: '0.82rem', lineHeight: '1.5' },
    },
    placement: {
      inline: {},
      detail: { margin: '0', padding: '1rem' },
    },
  },
  compoundVariants: [{ variants: { tone: 'error', placement: 'inline' }, style: { padding: '0.75rem 0.9rem' } }],
  defaultVariants: { tone: 'pending', placement: 'inline' },
});

export const coreFeed = style({
  margin: '0.9rem 0',
  padding: '0.8rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.45rem',
  background: themeVars.paperDark,
});
export const coreFeedIntro = style({ margin: '0.4rem 0 0.65rem', color: themeVars.muted, fontSize: '0.8rem', lineHeight: '1.55' });
export const coreList = style({ display: 'grid', gap: '0.55rem', margin: '0', padding: '0', listStyle: 'none' });
export const coreCard = style({
  margin: '0',
  padding: '0.9rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.5rem',
  background: themeVars.proposalBg,
});
export const coreMeta = style({ ...metaRowBase, gap: '0.6rem' });
export const coreTitle = style({ color: themeVars.ink, fontSize: '0.84rem', letterSpacing: 'normal', overflowWrap: 'anywhere' });
export const coreNote = style({ margin: '0.35rem 0', color: themeVars.muted, fontSize: '0.77rem', lineHeight: '1.5' });

export const layout = style({
  display: 'grid',
  gap: '1rem',
  minWidth: '0',
  paddingTop: '0.85rem',
  '@container': {
    'native-review (min-width: 52rem)': { gridTemplateColumns: 'minmax(14rem, 0.36fr) minmax(0, 1fr)', alignItems: 'start' },
  },
});
export const queue = style({
  minWidth: '0',
  '@container': {
    'native-review (min-width: 52rem)': { position: 'sticky', top: '0', maxHeight: '78cqh', overflow: 'auto' },
  },
});
export const detail = style({ minWidth: '0' });

export const queueGroup = style({ marginBottom: '0.9rem' });
export const decision = style({
  position: 'sticky',
  top: '0',
  zIndex: '2',
  background: themeVars.paper,
  borderBottom: `1px solid ${themeVars.line}`,
  display: 'flow-root',
});
export const queueHeading = style({
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: '0.75rem',
  marginBottom: '0.55rem',
});
export const queueTitle = style({ margin: '0', fontSize: '0.95rem' });
export const queueCount = style({ color: themeVars.muted, fontSize: '0.78rem', fontVariantNumeric: 'tabular-nums' });

export const changesetList = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))',
  gap: '0.55rem',
  margin: '0',
  padding: '0',
  listStyle: 'none',
});
export const changesetItem = style({ minWidth: '0' });
export const changesetSelect = style({
  position: 'relative',
  display: 'grid',
  width: '100%',
  minHeight: '0',
  gap: '0.35rem',
  padding: '0.7rem 0.8rem',
  border: '0',
  borderBottom: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '0',
  color: themeVars.ink,
  background: 'transparent',
  overflowWrap: 'anywhere',
  textAlign: 'left',
  selectors: {
    '&:hover:not(:disabled)': {
      borderColor: themeVars.surfaceSelectedBorder,
      background: themeVars.surfaceSelected,
    },
    '&[aria-pressed="true"]': {
      borderColor: themeVars.surfaceSelectedBorder,
      background: themeVars.surfaceSelected,
      outline: `2px solid ${themeVars.accent}`,
      outlineOffset: '1px',
    },
  },
});
export const selectHeadline = style({ fontSize: '0.92rem', lineHeight: '1.35' });
// On the selected surface the muted colour falls below 4.5:1 in the Light theme, so selected rows use the ink colour.
const onSelected = `${changesetSelect}[aria-pressed="true"] &`;
export const selectSmall = style({
  display: 'flex',
  flexWrap: 'wrap',
  columnGap: '0.75rem',
  color: themeVars.muted,
  fontSize: '0.74rem',
  lineHeight: '1.4',
  selectors: { [onSelected]: { color: themeVars.ink } },
});
export const rowMeta = style({ ...metaRowBase, selectors: { [onSelected]: { color: themeVars.ink } } });
export const metaLabel = style({ fontSize: '0.66rem' });
export const rowTarget = style({ overflowWrap: 'anywhere', color: themeVars.ink, fontSize: '0.82rem', lineHeight: '1.4' });
export const idToken = style({
  position: 'absolute',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});

export const reviewState = recipe({
  base: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.35rem',
    fontWeight: '700',
    letterSpacing: '0',
    selectors: {
      '&::before': {
        width: '0.45rem',
        height: '0.45rem',
        flex: '0 0 auto',
        borderRadius: '50%',
        background: 'currentColor',
        content: '""',
      },
    },
  },
  variants: {
    context: {
      list: { fontSize: '0.76rem' },
      detail: { fontSize: '0.8rem' },
    },
    status: {
      proposed: { color: themeVars.accentStrong },
      approved: { color: themeVars.focusRing },
      applied: { color: themeVars.success },
      rejected: { color: themeVars.muted },
    },
  },
  defaultVariants: { context: 'list', status: 'proposed' },
});

export const changesetCard = style({
  minWidth: '0',
  margin: '0',
  padding: '0',
  border: '0',
  borderTop: `2px solid ${themeVars.accentStrong}`,
  borderRadius: '0',
  color: themeVars.ink,
  background: themeVars.paper,
});
export const detailHeader = style({
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: '0.6rem',
  padding: '1rem',
  borderBottom: `1px solid ${themeVars.line}`,
});
export const detailMeta = style({ ...metaRowBase, justifyContent: 'flex-start', marginBottom: '0.5rem' });
export const detailTitle = style({ margin: '0', fontSize: 'clamp(1.05rem, 2.2cqi, 1.35rem)', lineHeight: '1.35' });
export const target = style({
  margin: '0.3rem 0 0',
  overflowWrap: 'anywhere',
  color: themeVars.accentStrong,
  fontSize: '0.94rem',
  fontWeight: '650',
  lineHeight: '1.45',
});
export const created = style({
  display: 'grid',
  flex: '0 0 auto',
  gap: '0.18rem',
  color: themeVars.muted,
  textAlign: 'right',
  '@container': { 'native-review (max-width: 35rem)': { maxWidth: '8rem' } },
});
export const createdLabel = style({ fontSize: '0.8rem' });
export const createdTime = style({ fontSize: '0.8rem', fontVariantNumeric: 'tabular-nums' });

export const facts = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  borderBottom: `1px solid ${themeVars.line}`,
});
export const factItem = style({ display: 'grid', minWidth: '0', gap: '0.2rem', margin: '0', padding: '0.65rem 0.75rem' });
export const factLabel = style({ color: themeVars.muted, fontSize: '0.71rem' });
export const factValue = style({ overflowWrap: 'anywhere', fontSize: '0.82rem', fontWeight: '650', lineHeight: '1.4' });

export const changes = style({ padding: '0 1rem' });
export const sectionHeading = style({
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: '0.75rem',
  margin: '0',
  padding: '0.9rem 0 0.55rem',
});
export const sectionTitle = style({ margin: '0', fontSize: '0.92rem' });
export const sectionCount = style({ color: themeVars.muted, fontSize: '0.64rem', fontWeight: '700', letterSpacing: '0.08em' });

export const operation = style({
  margin: '0',
  padding: '0.85rem 0',
  border: '0',
  borderTop: `1px solid ${themeVars.line}`,
  borderRadius: '0',
  background: 'transparent',
});
export const operationHeading = style({ display: 'flex', alignItems: 'flex-start', gap: '0.65rem' });
export const operationNumber = style({
  flex: '0 0 auto',
  paddingTop: '0.2rem',
  color: themeVars.accentStrong,
  fontSize: '0.72rem',
  fontVariantNumeric: 'tabular-nums',
  fontWeight: '700',
  letterSpacing: '0.08em',
});
export const operationTitle = style({ margin: '0', fontSize: '0.94rem' });
export const operationSubject = style({
  margin: '0.18rem 0 0',
  overflowWrap: 'anywhere',
  color: themeVars.muted,
  fontSize: '0.82rem',
  lineHeight: '1.45',
});

export const diffOverview = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 0.9fr) auto minmax(0, 1.1fr)',
  alignItems: 'start',
  gap: '0.6rem',
  marginTop: '0.75rem',
  '@container': { 'native-review (max-width: 35rem)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const diffSide = recipe({
  base: { minWidth: '0', padding: '0.65rem', borderRadius: '0', background: themeVars.surfaceSelected },
  variants: {
    side: {
      before: { border: `1px solid ${themeVars.line}` },
      after: { border: `1px solid ${themeVars.surfaceSelectedBorder}` },
    },
  },
  defaultVariants: { side: 'before' },
});
export const diffLabel = style({ color: themeVars.muted, fontSize: '0.71rem', fontWeight: '700' });
export const diffText = style({
  margin: '0.35rem 0 0',
  overflowWrap: 'anywhere',
  color: themeVars.ink,
  fontSize: '0.82rem',
  lineHeight: '1.5',
});
export const diffArrow = style({
  paddingTop: '1.1rem',
  color: themeVars.accent,
  '@container': { 'native-review (max-width: 35rem)': { display: 'none' } },
});

export const fields = style({ display: 'grid', gap: '0.38rem', margin: '0.35rem 0 0' });
export const fieldRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(4.7rem, 0.42fr) minmax(0, 1fr)',
  gap: '0.45rem',
});
export const fieldLabel = style({ color: themeVars.muted, fontSize: '0.75rem' });
export const fieldValue = style({
  minWidth: '0',
  margin: '0',
  overflowWrap: 'anywhere',
  fontSize: '0.81rem',
  lineHeight: '1.45',
});

export const preBlock = recipe({
  base: { ...preBase },
  variants: {
    variant: {
      standard: {
        ...preStandard,
        padding: '0.7rem',
        border: `1px solid ${themeVars.line}`,
        borderRadius: '0.3rem',
        background: themeVars.paper,
      },
      field: {
        ...preStandard,
        padding: '0.4rem 0.5rem',
        border: `1px solid ${themeVars.line}`,
        borderRadius: '0.25rem',
        background: themeVars.paper,
      },
      diffRow: { ...preStandard, maxHeight: '12rem' },
      core: {
        maxHeight: '24rem',
        margin: '0',
        padding: '0.8rem',
        border: `1px solid ${themeVars.line}`,
        overflow: 'auto',
        background: themeVars.paper,
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        fontSize: '0.72rem',
        lineHeight: 'inherit',
      },
    },
  },
  defaultVariants: { variant: 'standard' },
});

export const diffList = style({ display: 'grid', gap: '0.55rem', marginTop: '0.7rem' });
export const diffRow = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: '0.55rem',
  '@container': { 'native-review (max-width: 35rem)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const diffRowLabel = style({ margin: '0', color: themeVars.muted, fontSize: '0.72rem' });
export const diffCell = style({
  minWidth: '0',
  padding: '0.55rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.3rem',
  background: themeVars.paper,
});
export const revisionBodies = style({ marginTop: '0.65rem' });

export const bodyCopy = style({ marginTop: '0.65rem', borderTop: `1px solid ${themeVars.line}`, color: themeVars.muted });
export const operationPayload = style({ marginTop: '0.55rem', borderTop: `1px solid ${themeVars.line}`, color: themeVars.muted });
export const technicalDetails = style({ margin: '0 1rem', borderTop: `1px solid ${themeVars.line}`, color: themeVars.muted });
export const mergeDetails = style({ marginTop: '0.65rem', borderTop: `1px solid ${themeVars.line}`, color: themeVars.muted });
export const summary = recipe({
  base: { color: themeVars.accentStrong, cursor: 'pointer' },
  variants: {
    density: {
      standard: { minHeight: '2.5rem', padding: '0.65rem 0', fontSize: '0.82rem', fontWeight: '650' },
      revision: { minHeight: '2.35rem', fontSize: '0.8rem' },
    },
  },
  defaultVariants: { density: 'standard' },
});

export const mergeSection = style({
  marginTop: '0.7rem',
  padding: '0.7rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.3rem',
  background: themeVars.paperDark,
});
export const mergeText = style({ margin: '0.25rem 0', overflowWrap: 'anywhere', fontSize: '0.8rem', lineHeight: '1.5' });
export const mergeAlert = style({ color: themeVars.errorText });

export const evidence = style({ marginTop: '0.65rem' });
/** Evidence buttons keep the colours of the outline tone, also on hover. */
export const evidenceAction = style({
  minHeight: '2.5rem',
  padding: '0.35rem 0.7rem',
  fontSize: '0.82rem',
});
export const quote = style({
  marginTop: '0.5rem',
  padding: '0.7rem',
  border: `1px solid ${themeVars.success}`,
  borderRadius: '0.3rem',
  background: themeVars.paperDark,
});
export const quoteText = style({ lineHeight: '1.6' });
export const quoteMeta = style({ color: themeVars.muted, fontSize: '0.78rem', overflowWrap: 'anywhere' });

export const technicalGrid = style({
  display: 'grid',
  gap: '0.7rem',
  paddingBottom: '0.8rem',
  '@container': { 'native-review (min-width: 52rem)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } },
});
export const technicalCell = style({ minWidth: '0' });
export const technicalTitle = style({ margin: '0.45rem 0', color: themeVars.ink, fontSize: '0.82rem' });

export const receipt = style({
  margin: '0.85rem 1rem',
  padding: '0.75rem',
  border: `1px solid ${themeVars.success}`,
  borderRadius: '0.35rem',
});
export const receiptText = style({ margin: '0', color: themeVars.success, fontSize: '0.82rem', lineHeight: '1.5' });

export const actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '0.55rem',
  margin: '0.8rem 1rem 1rem',
  paddingTop: '0.75rem',
  borderTop: `1px solid ${themeVars.line}`,
});
export const actionsNote = style({
  flex: '1 1 100%',
  margin: '0',
  color: themeVars.muted,
  fontSize: '0.82rem',
  lineHeight: '1.5',
});

/** 却下する: a bordered destructive outline on a transparent surface, sized like the workspace control. */
export const rejectAction = style({
  minBlockSize: '2.75rem',
  paddingBlock: '0.35rem',
  paddingInline: '0.65rem',
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.errorText,
  background: 'transparent',
  selectors: { '&:hover:not(:disabled)': { background: themeVars.errorBg } },
});

/* 独立作業画面: 一覧・中央の差分・右の詳細と固定した決定欄。狭幅では決定欄を先に置いて一列にする。 */
export const workspaceRoot = style({ maxWidth: 'none' });
export const workspaceCard = style({
  display: 'flex',
  flexDirection: 'column',
  '@container': {
    'native-review (min-width: 70rem)': { flexDirection: 'row', alignItems: 'flex-start', gap: '1rem' },
  },
});
export const workspaceMain = style({
  order: 1,
  minWidth: '0',
  '@container': { 'native-review (min-width: 70rem)': { order: 0, flex: '1 1 0' } },
});
/* 一列の配置では固定した決定欄が上に重なるため、移動先の操作はその下で止める。 */
export const workspaceOperation = style({
  scrollMarginBlockStart: '14rem',
  '@container': { 'native-review (min-width: 70rem)': { scrollMarginBlockStart: 0 } },
});
export const workspaceAside = style({
  display: 'contents',
  '@container': {
    'native-review (min-width: 70rem)': {
      display: 'block',
      position: 'sticky',
      top: '0',
      flex: '0 0 22rem',
      maxHeight: 'calc(100dvh - 4rem)',
      overflow: 'auto',
    },
  },
});
export const operationIndex = style({ margin: '0.5rem 0', paddingInlineStart: '1.2rem', overflowWrap: 'anywhere' });
export const viewSwitch = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '0.75rem',
  margin: '0',
  padding: '0',
  border: '0',
});
