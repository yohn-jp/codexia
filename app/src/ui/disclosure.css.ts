import { createVar, style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

export const authoringControlHeight = createVar('authoring-control-height');

/** Summary row for native `<details>`; the +/− marker reflects the open state. */
export const disclosureSummary = style({
  display: 'flex',
  alignItems: 'center',
  minBlockSize: authoringControlHeight,
  paddingBlock: '0.3rem',
  paddingInline: '0.4rem',
  color: themeVars.muted,
  cursor: 'pointer',
  fontSize: '0.8rem',
  selectors: {
    '&::before': { content: '"+"', marginInlineEnd: '0.5rem' },
    'details[open] > &::before': { content: '"−"' },
  },
});
