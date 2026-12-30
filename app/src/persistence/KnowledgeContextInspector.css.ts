import { createVar, type StyleRule, style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

const kciSpace2 = createVar('kci-space-2');
const kciSpace3 = createVar('kci-space-3');
const kciSpace4 = createVar('kci-space-4');

/*
 * Knowledge inspector styles. Every class is owned by the element it is applied to; the
 * shared text, fact-list and endpoint shapes are plain objects spread into each owner so no
 * rule depends on an ancestor or on the order of another rule.
 */

const metaText: StyleRule = {
  color: themeVars.muted,
  fontSize: '0.76rem',
  lineHeight: '1.5',
  overflowWrap: 'anywhere',
};

const noteText: StyleRule = {
  margin: '0',
  color: themeVars.muted,
  fontSize: '0.86rem',
  lineHeight: '1.6',
  overflowWrap: 'anywhere',
};

const listBase: StyleRule = {
  display: 'grid',
  gap: kciSpace2,
  minWidth: '0',
  margin: '0',
  padding: '0',
  listStyle: 'none',
};

const factListBase: StyleRule = {
  display: 'grid',
  gap: '0.35rem',
  margin: '0',
  minWidth: '0',
};

const mergeTextBase: StyleRule = {
  margin: '0',
  color: themeVars.muted,
  fontSize: '0.82rem',
  lineHeight: '1.5',
  overflowWrap: 'anywhere',
};

const headingTitleBase: StyleRule = {
  margin: '0.12rem 0 0',
  fontSize: '1.05rem',
  fontWeight: '680',
  lineHeight: '1.35',
  overflowWrap: 'anywhere',
};

export const root = style({
  display: 'grid',
  gap: kciSpace3,
  minWidth: '0',
  padding: '0.25rem 0 1.5rem',
  color: themeVars.ink,
  vars: { [kciSpace2]: '0.55rem', [kciSpace3]: '0.8rem', [kciSpace4]: '1rem' },
});

export const header = style({
  display: 'grid',
  gap: kciSpace2,
  padding: `0.25rem 0 ${kciSpace4}`,
  borderBottom: `1px solid ${themeVars.line}`,
});

export const title = style({
  margin: '0',
  fontSize: '1.3rem',
  fontWeight: '690',
  lineHeight: '1.35',
  overflowWrap: 'anywhere',
});

export const kicker = style({
  margin: '0',
  color: themeVars.muted,
  fontSize: '0.74rem',
  fontWeight: '650',
  lineHeight: '1.45',
  overflowWrap: 'anywhere',
});

export const lead = style(noteText);
export const empty = style(noteText);
export const guidance = style({ ...noteText, fontSize: '0.8rem' });
export const loading = style({ ...noteText, padding: '0.55rem 0' });
export const statusNote = style({ ...noteText, fontSize: '0.77rem' });
export const graphNote = style({ ...noteText, fontSize: '0.75rem' });
export const graphIntroText = style({ ...noteText, maxWidth: '38rem' });

export const body = style({ display: 'grid', gap: kciSpace4, minWidth: '0' });

export const section = style({
  display: 'grid',
  // A face of the subject that is not shown: the class's display would otherwise override `hidden`.
  selectors: { '&[hidden]': { display: 'none' } },
  gap: kciSpace3,
  minWidth: '0',
  paddingTop: kciSpace4,
  borderTop: `1px solid ${themeVars.line}`,
});

export const sectionHeading = style({
  display: 'flex',
  alignItems: 'end',
  justifyContent: 'space-between',
  gap: kciSpace2,
  minWidth: '0',
});

export const neighborHeading = style({
  display: 'flex',
  alignItems: 'start',
  justifyContent: 'space-between',
  gap: kciSpace2,
  minWidth: '0',
});

export const headingCopy = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  gap: '0.12rem',
  minWidth: '0',
});

export const headingTitle = style({ ...headingTitleBase, order: '-1' });

export const count = style({
  flex: '0 0 auto',
  color: themeVars.muted,
  fontSize: '0.76rem',
  fontVariantNumeric: 'tabular-nums',
});

export const list = style(listBase);
export const neighborAliases = style({ ...listBase, color: themeVars.muted, fontSize: '0.75rem' });

export const item = style({
  display: 'grid',
  gap: kciSpace2,
  minWidth: '0',
  padding: '0.65rem 0',
  borderBottom: `1px solid ${themeVars.line}`,
});

export const aliasCopy = style({ display: 'grid', gap: '0.16rem', minWidth: '0' });
export const aliasTitle = style({ fontSize: '0.98rem', lineHeight: '1.45', overflowWrap: 'anywhere' });
export const meta = style(metaText);

export const actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '0.4rem',
  minWidth: '0',
});

export const button = style({ maxInlineSize: '100%', whiteSpace: 'normal' });
export const actionButton = style({ fontSize: '0.78rem' });
export const quoteAction = style({ justifySelf: 'start', textAlign: 'left', overflowWrap: 'anywhere' });
export const mergePreviewButton = style({ justifySelf: 'start' });

export const form = style({
  display: 'grid',
  gap: kciSpace2,
  minWidth: '0',
  padding: kciSpace3,
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.35rem',
  background: themeVars.surfaceSubtle,
});

export const formTitle = style({ margin: '0', fontSize: '0.86rem', fontWeight: '680' });

export const field = style({
  display: 'grid',
  gap: '0.3rem',
  minWidth: '0',
  color: themeVars.ink,
  fontSize: '0.8rem',
  fontWeight: '620',
  lineHeight: '1.4',
});

export const formPair = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
  gap: kciSpace2,
  minWidth: '0',
  '@media': {
    '(max-width: 26rem)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
});

export const confirm = style({
  display: 'grid',
  gridTemplateColumns: '1.4rem minmax(0, 1fr)',
  alignItems: 'start',
  gap: '0.55rem',
  color: themeVars.ink,
  fontSize: '0.82rem',
  lineHeight: '1.5',
});

export const confirmCheck = style({ marginBlockStart: '0.15rem' });

export const graphIntro = style({
  display: 'flex',
  alignItems: 'start',
  justifyContent: 'space-between',
  gap: kciSpace2,
  minWidth: '0',
});

export const graphRow = style({
  display: 'grid',
  gap: '0.45rem',
  minWidth: '0',
  padding: '0.65rem 0',
  borderBottom: `1px solid ${themeVars.line}`,
});

export const graphPair = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) minmax(3.5rem, 0.72fr) minmax(0, 1fr)',
  alignItems: 'center',
  gap: '0.45rem',
  minWidth: '0',
  '@media': {
    '(max-width: 26rem)': {
      gridTemplateColumns: 'minmax(0, 1fr) minmax(2.5rem, 0.55fr) minmax(0, 1fr)',
      gap: '0.3rem',
    },
  },
});

export const graphSide = style({ minWidth: '0' });

export const endpoint = recipe({
  base: {
    boxSizing: 'border-box',
    display: 'grid',
    alignContent: 'center',
    gap: '0.15rem',
    width: '100%',
    minHeight: '3.1rem',
    padding: '0.45rem 0.55rem',
    border: `1px solid ${themeVars.line}`,
    borderRadius: '0.35rem',
    color: themeVars.ink,
    background: themeVars.paper,
    textAlign: 'left',
    textDecoration: 'none',
    '@media': {
      '(max-width: 26rem)': { padding: '0.4rem' },
    },
  },
  variants: {
    kind: {
      link: {
        cursor: 'pointer',
        selectors: {
          '&:hover:not(:disabled)': {
            borderColor: themeVars.surfaceSelectedBorder,
            color: themeVars.accentStrong,
            background: themeVars.surfaceHover,
          },
        },
      },
      selected: {
        borderColor: themeVars.surfaceSelectedBorder,
        background: themeVars.surfaceSelected,
      },
      missing: {
        borderStyle: 'dashed',
        color: themeVars.muted,
        background: themeVars.surfaceSubtle,
      },
    },
  },
});

export const endpointTitle = style({
  fontSize: '0.79rem',
  fontWeight: '680',
  lineHeight: '1.35',
  overflowWrap: 'anywhere',
  '@media': {
    '(max-width: 26rem)': { fontSize: '0.73rem' },
  },
});

export const endpointMeta = style({
  color: themeVars.muted,
  fontSize: '0.68rem',
  fontWeight: '450',
  lineHeight: '1.35',
  overflowWrap: 'anywhere',
});

export const graphEdge = style({
  display: 'grid',
  alignContent: 'center',
  gap: '0.2rem',
  minWidth: '0',
  color: themeVars.muted,
  textAlign: 'center',
});

export const graphEdgeLabel = style({
  fontSize: '0.68rem',
  lineHeight: '1.3',
  overflowWrap: 'anywhere',
  '@media': {
    '(max-width: 26rem)': { fontSize: '0.62rem' },
  },
});

export const graphLine = recipe({
  base: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'end',
    height: '0.8rem',
    borderTop: `1px solid ${themeVars.accentStrong}`,
  },
  variants: {
    status: {
      active: {},
      proposed: { borderTopStyle: 'dashed' },
      inactive: { borderTopStyle: 'dotted', opacity: '0.65' },
    },
  },
  defaultVariants: { status: 'active' },
});

export const graphArrow = style({
  marginTop: '-0.82rem',
  paddingLeft: '0.18rem',
  color: themeVars.accentStrong,
  background: themeVars.paper,
  fontSize: '1rem',
  lineHeight: '1',
});

export const relationMeta = style({
  ...metaText,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '0.65rem',
});

export const neighbor = style({
  display: 'grid',
  gap: kciSpace2,
  minWidth: '0',
  padding: kciSpace3,
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.35rem',
  background: themeVars.surfaceSubtle,
});

export const facts = style({ ...metaText, ...factListBase });
export const factRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(5rem, 0.38fr) minmax(0, 1fr)',
  gap: '0.5rem',
  minWidth: '0',
});
export const factTerm = style({ color: themeVars.muted });
export const factValue = style({
  minWidth: '0',
  margin: '0',
  color: themeVars.ink,
  overflowWrap: 'anywhere',
});

export const assertionSummary = style({
  margin: '0',
  color: themeVars.ink,
  fontSize: '0.94rem',
  fontWeight: '620',
  lineHeight: '1.6',
  overflowWrap: 'anywhere',
});

export const evidence = style({
  display: 'grid',
  gap: kciSpace2,
  minWidth: '0',
  padding: '0.75rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.35rem',
  background: themeVars.paper,
  selectors: {
    '&[data-selected="true"]': {
      borderColor: themeVars.surfaceSelectedBorder,
      background: themeVars.surfaceSelected,
    },
  },
});

export const evidenceSource = style({
  display: 'flex',
  alignItems: 'start',
  justifyContent: 'space-between',
  gap: kciSpace2,
  minWidth: '0',
  '@media': {
    '(max-width: 26rem)': { display: 'grid' },
  },
});

export const evidenceSourceCopy = style({ display: 'grid', gap: '0.2rem', minWidth: '0' });

export const evidenceTitle = style({ fontSize: '0.85rem', lineHeight: '1.45', overflowWrap: 'anywhere' });

export const evidenceStatus = style({
  flex: '0 0 auto',
  maxWidth: '50%',
  color: themeVars.muted,
  fontSize: '0.7rem',
  lineHeight: '1.4',
  textAlign: 'right',
  overflowWrap: 'anywhere',
  '@media': {
    '(max-width: 26rem)': { maxWidth: '100%', textAlign: 'left' },
  },
});

export const quote = style({
  margin: '0',
  padding: '0.55rem 0.65rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.3rem',
  color: themeVars.ink,
  background: themeVars.surfaceSubtle,
  fontFamily: themeVars.manuscriptSans,
  fontSize: '0.87rem',
  lineHeight: '1.65',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
});

export const selectedNote = style({
  margin: '0',
  color: themeVars.accentStrong,
  fontSize: '0.75rem',
  lineHeight: '1.45',
});

export const technical = style({
  minWidth: '0',
  color: themeVars.muted,
  fontSize: '0.76rem',
  lineHeight: '1.5',
});

export const technicalFull = style({ gridColumn: '1 / -1' });

export const technicalSummary = style({
  width: 'fit-content',
  maxWidth: '100%',
  minHeight: '2rem',
  padding: '0.25rem 0',
  cursor: 'pointer',
  fontWeight: '580',
  overflowWrap: 'anywhere',
});

export const technicalText = style({ overflowWrap: 'anywhere' });

export const technicalList = style(factListBase);

export const codeBlock = style({
  maxWidth: '100%',
  maxHeight: '16rem',
  margin: '0.45rem 0 0',
  padding: '0.65rem',
  overflow: 'auto',
  border: `1px solid ${themeVars.line}`,
  color: themeVars.ink,
  background: themeVars.surfaceSubtle,
  fontSize: '0.72rem',
  lineHeight: '1.5',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  selectors: {
    '&:focus-visible': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '2px' },
  },
});

export const inlineCode = style({ overflowWrap: 'anywhere' });

export const technicalAssociation = style({
  display: 'grid',
  // A face of the subject that is not shown: the class's display would otherwise override `hidden`.
  selectors: { '&[hidden]': { display: 'none' } },
  gap: kciSpace2,
  minWidth: '0',
  paddingTop: kciSpace4,
  borderTop: `1px solid ${themeVars.line}`,
});

export const technicalAssociationSummary = style({
  minHeight: '2.75rem',
  padding: '0.65rem 0',
  borderTop: `1px solid ${themeVars.line}`,
  color: themeVars.muted,
  cursor: 'pointer',
  fontSize: '0.8rem',
  lineHeight: '1.45',
});

export const alert = style({
  display: 'grid',
  gap: kciSpace2,
  margin: '0',
  padding: '0.7rem 0.8rem',
  border: `1px solid ${themeVars.errorBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.errorText,
  background: themeVars.errorBg,
  fontSize: '0.84rem',
  lineHeight: '1.5',
  overflowWrap: 'anywhere',
});

export const visuallyHidden = style({
  position: 'absolute',
  width: '1px',
  height: '1px',
  margin: '-1px',
  padding: '0',
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: '0',
});

export const mergePreview = style({
  display: 'grid',
  gap: kciSpace2,
  minWidth: '0',
  padding: kciSpace3,
  border: `1px solid ${themeVars.surfaceSelectedBorder}`,
  background: themeVars.surfaceSubtle,
});

export const mergeText = style(mergeTextBase);
export const mergeDirection = style({
  ...mergeTextBase,
  color: themeVars.ink,
  fontSize: '1rem',
  fontWeight: '680',
});

export const conflicts = style({
  margin: '0',
  paddingLeft: '1.2rem',
  color: themeVars.errorText,
  fontSize: '0.8rem',
  lineHeight: '1.5',
  overflowWrap: 'anywhere',
});
