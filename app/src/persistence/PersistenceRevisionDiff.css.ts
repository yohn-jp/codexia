import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Comparison of the latest version with a previous revision: the disclosure, its metadata and its hunks. */
export const difference = style({ marginBlock: '12px', borderBlock: `1px solid ${themeVars.folioEdge}` });

export const summary = style({
  minBlockSize: '40px',
  display: 'flex',
  alignItems: 'center',
  color: themeVars.accentStrong,
  cursor: 'pointer',
});

/** Metadata list and hunk rows share one two-column grid; it stacks on narrow screens. */
export const grid = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: '12px',
  paddingBlock: '10px',
  '@media': {
    '(max-width: 640px)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
});

export const metadataValue = style({ margin: '0', overflowWrap: 'anywhere' });

export const cell = style({ minWidth: '0', padding: '12px', background: themeVars.surfaceSelected });

export const cellHeading = style({
  margin: '0 0 8px',
  color: themeVars.muted,
  font: `600 11px/1.4 ${themeVars.manuscriptSerif}`,
});

export const excerpt = style({
  margin: '0',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
  font: `14px/1.7 ${themeVars.manuscriptSerif}`,
});
