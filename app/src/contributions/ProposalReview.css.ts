import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

export const review = style({
  container: 'module-review / inline-size',
  minWidth: '0',
  margin: '1.35rem 0 1rem',
  padding: 'clamp(0.75rem, 2.2cqi, 1.4rem)',
  border: '0',
  borderTop: `2px solid ${themeVars.accent}`,
  borderRadius: '0',
  color: themeVars.ink,
  background: 'transparent',
  '@media': { print: { display: 'none !important' } },
});

export const masthead = style({
  display: 'flex',
  alignItems: 'flex-end',
  justifyContent: 'space-between',
  gap: '1rem',
  padding: '0.25rem 0 0.85rem',
  borderBottom: `1px solid ${themeVars.line}`,
});
export const mastheadTitle = style({ margin: '0', color: themeVars.ink, fontSize: '1.15rem', lineHeight: '1.35' });
export const mastheadNote = style({
  maxWidth: '46rem',
  margin: '0.35rem 0 0',
  color: themeVars.muted,
  fontSize: '0.84rem',
  lineHeight: '1.55',
});
export const reviewCount = style({
  flex: '0 0 auto',
  margin: '0',
  color: themeVars.muted,
  fontSize: '0.78rem',
  fontVariantNumeric: 'tabular-nums',
});
export const authorityNote = style({
  margin: '0.65rem 0',
  padding: '0.65rem 0.75rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.3rem',
  color: themeVars.muted,
  background: themeVars.paperDark,
  fontSize: '0.86rem',
  lineHeight: '1.55',
});

export const notice = style({
  padding: '0.65rem 0.75rem',
  border: `1px solid ${themeVars.errorBorder}`,
  borderRadius: '0.35rem',
  background: themeVars.errorBg,
  lineHeight: '1.55',
});
export const warning = style({ margin: '0.65rem 0', fontSize: '0.82rem' });

export const proposalList = style({ display: 'grid', gap: '0.8rem', margin: '0', padding: '0', listStyle: 'none' });
export const proposalItem = style({ minWidth: '0' });
export const card = style({
  minWidth: '0',
  margin: '0',
  padding: '0.8rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.35rem',
  color: themeVars.ink,
  background: themeVars.paper,
  '@container': { 'module-review (max-width: 34rem)': { padding: '0.75rem' } },
});
export const cardHeading = style({
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: '0.8rem',
  '@container': { 'module-review (max-width: 34rem)': { display: 'grid' } },
});
export const cardTitle = style({ margin: '0', overflowWrap: 'anywhere', fontSize: '1rem', lineHeight: '1.45' });
export const origin = style({ margin: '0.25rem 0 0', color: themeVars.muted, fontSize: '0.7rem', fontWeight: '700' });
export const cardTime = style({
  flex: '0 0 auto',
  maxWidth: '10rem',
  color: themeVars.muted,
  fontSize: '0.72rem',
  fontVariantNumeric: 'tabular-nums',
  textAlign: 'right',
  '@container': { 'module-review (max-width: 34rem)': { maxWidth: 'none', textAlign: 'left' } },
});
export const cardSummary = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '0.4rem 0.8rem',
  margin: '0.65rem 0',
  color: themeVars.muted,
  fontSize: '0.76rem',
});
export const summaryItem = style({
  selectors: {
    '&::before': { marginRight: '0.45rem', color: themeVars.line, content: '"·"' },
  },
});
export const state = recipe({
  base: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.35rem',
    color: themeVars.accentStrong,
    fontWeight: '700',
    selectors: {
      '&::before': {
        width: '0.42rem',
        height: '0.42rem',
        borderRadius: '50%',
        background: 'currentColor',
        content: '""',
      },
    },
  },
  variants: {
    tone: {
      pending: {},
      complete: { color: themeVars.success },
      attention: { color: themeVars.errorText },
    },
  },
  defaultVariants: { tone: 'pending' },
});

export const operations = style({ minWidth: '0' });
export const operation = style({
  minWidth: '0',
  margin: '0',
  padding: '0.8rem 0',
  border: '0',
  borderTop: `1px solid ${themeVars.line}`,
  borderRadius: '0',
  background: 'transparent',
});
export const operationHeading = style({
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr) auto',
  alignItems: 'start',
  gap: '0.6rem',
  '@container': { 'module-review (max-width: 34rem)': { gridTemplateColumns: 'auto minmax(0, 1fr)' } },
});
export const operationNumber = style({
  margin: '0 0 0.35rem',
  paddingTop: '0.2rem',
  color: themeVars.accentStrong,
  fontSize: '0.7rem',
  fontWeight: '700',
  fontVariantNumeric: 'tabular-nums',
});
export const operationTitle = style({ margin: '0', overflowWrap: 'anywhere', fontSize: '0.9rem', lineHeight: '1.45' });
export const operationMeta = style({ margin: '0.18rem 0 0', color: themeVars.muted, fontSize: '0.76rem' });
export const operationState = style({
  maxWidth: '12rem',
  color: themeVars.muted,
  fontSize: '0.72rem',
  lineHeight: '1.4',
  textAlign: 'right',
  '@container': { 'module-review (max-width: 34rem)': { gridColumn: '2', maxWidth: 'none', textAlign: 'left' } },
});

export const changeList = style({ display: 'grid', gap: '0.45rem', margin: '0.65rem 0 0', padding: '0', listStyle: 'none' });
export const changeEntry = style({
  minWidth: '0',
  padding: '0.65rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.3rem',
  background: themeVars.pageBg,
});
export const changeHeading = style({ display: 'flex', alignItems: 'flex-start', gap: '0.55rem', minWidth: '0' });
export const changeKind = recipe({
  base: {
    flex: '0 0 auto',
    padding: '0.08rem 0.35rem',
    border: `1px solid ${themeVars.surfaceSelectedBorder}`,
    borderRadius: '0.25rem',
    color: themeVars.accentStrong,
    fontSize: '0.68rem',
    fontWeight: '700',
  },
  variants: {
    kind: {
      write: {},
      delete: { borderColor: themeVars.errorBorder, color: themeVars.errorText },
    },
  },
  defaultVariants: { kind: 'write' },
});
export const changePath = style({
  minWidth: '0',
  overflowWrap: 'anywhere',
  color: themeVars.ink,
  fontSize: '0.78rem',
  lineHeight: '1.45',
});
export const changeBefore = style({
  marginTop: '0.45rem',
  padding: '0.5rem 0.55rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.25rem',
  background: themeVars.surfaceSubtle,
});
export const changeBeforeLabel = style({ color: themeVars.muted, fontSize: '0.69rem', fontWeight: '700' });
export const changeBeforeText = style({
  margin: '0.15rem 0 0',
  overflowWrap: 'anywhere',
  color: themeVars.muted,
  fontSize: '0.76rem',
  lineHeight: '1.5',
});
export const changeDeleted = style({
  margin: '0.4rem 0 0',
  padding: '0.5rem 0.55rem',
  border: `1px solid ${themeVars.errorBorder}`,
  borderRadius: '0.25rem',
  color: themeVars.errorText,
  background: themeVars.errorBg,
  fontSize: '0.78rem',
});
export const changeAfter = style({
  marginTop: '0.45rem',
  padding: '0 0.55rem 0.5rem',
  border: `1px solid ${themeVars.surfaceSelectedBorder}`,
  borderRadius: '0.25rem',
  background: themeVars.surfaceSelected,
});

export const disclosureSummary = style({
  minHeight: '2.45rem',
  padding: '0.6rem 0',
  color: themeVars.accentStrong,
  cursor: 'pointer',
  fontSize: '0.78rem',
  fontWeight: '650',
});

export const preview = recipe({
  base: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '100%',
    maxHeight: '18rem',
    border: '0',
    padding: '0',
    background: 'transparent',
    fieldSizing: 'content',
    overflow: 'auto',
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
    color: themeVars.ink,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: '0.73rem',
    lineHeight: '1.5',
    selectors: {
      '&:focus-visible': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '2px' },
    },
  },
  variants: {
    placement: {
      block: { margin: '0.2rem 0 0' },
      definition: { margin: '0' },
    },
  },
  defaultVariants: { placement: 'block' },
});

export const technical = style({ marginTop: '0.65rem', borderTop: `1px solid ${themeVars.line}` });
export const sectionBorder = style({ borderTop: `1px solid ${themeVars.line}` });
export const definitionList = style({ display: 'grid', gap: '0.4rem', margin: '0 0 0.6rem' });
export const definitionRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(7rem, 0.35fr) minmax(0, 1fr)',
  gap: '0.6rem',
  '@container': { 'module-review (max-width: 34rem)': { gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.15rem' } },
});
export const definitionTerm = style({ color: themeVars.muted, fontSize: '0.73rem' });
export const definitionValue = style({ minWidth: '0', margin: '0', overflowWrap: 'anywhere', fontSize: '0.75rem' });
export const code = style({ overflowWrap: 'anywhere' });

export const noEvidence = style({ margin: '0.65rem 0', color: themeVars.muted, fontSize: '0.78rem' });

export const actionNote = style({ marginTop: '0.7rem', padding: '0.7rem 0', borderTop: `1px solid ${themeVars.line}` });
export const actionNoteTitle = style({ fontSize: '0.8rem' });
export const actionNoteText = style({ margin: '0.22rem 0 0', color: themeVars.muted, fontSize: '0.76rem', lineHeight: '1.5' });
export const actions = style({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.55rem', margin: '0.3rem 0 0' });

export const evidenceList = style({
  display: 'grid',
  gap: '0.25rem',
  margin: '0.4rem 0',
  padding: '0 0 0 1.1rem',
  listStyle: 'none',
});
export const evidenceItem = style({ padding: '0.65rem', border: `1px solid ${themeVars.line}`, borderRadius: '0.3rem' });
export const evidenceTitle = style({ margin: '0 0 0.35rem', fontSize: '0.78rem' });
export const evidencePathList = style({ display: 'grid', gap: '0.25rem', margin: '0.4rem 0', paddingLeft: '1.1rem' });
export const evidencePath = style({
  display: 'flex',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  gap: '0.4rem',
  color: themeVars.muted,
  fontSize: '0.73rem',
});
