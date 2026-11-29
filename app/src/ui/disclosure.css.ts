import { style } from '@vanilla-extract/css';

/** Summary row for native `<details>`; the +/− marker reflects the open state. */
export const disclosureSummary = style({
  display: 'flex',
  alignItems: 'center',
  minBlockSize: 'var(--authoring-control-height, 2.75rem)',
  paddingBlock: '0.3rem',
  paddingInline: '0.4rem',
  color: 'var(--muted)',
  cursor: 'pointer',
  fontSize: '0.8rem',
  selectors: {
    '&::before': { content: '"+"', marginInlineEnd: '0.5rem' },
    'details[open] > &::before': { content: '"−"' },
  },
});
