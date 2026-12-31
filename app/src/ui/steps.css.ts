import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';
import { selectedSurface } from './selection.css';

/** Step indicator, step heading and choice tiles shared by the guided modals. */

/** Choice tiles: a native radio group in two columns that wraps to one when narrow. */
export const tiles = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 14rem), 1fr))',
  gap: '0.6rem',
  margin: '0',
  padding: '0',
  border: '0',
});
export const tile = style({
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr)',
  alignItems: 'start',
  gap: '0.2rem 0.55rem',
  padding: '0.7rem 0.8rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.55rem',
  cursor: 'pointer',
  selectors: { '&:has(:checked)': selectedSurface },
});
export const tileText = style({ gridColumn: '2' });
export const steps = style({ display: 'flex', flexWrap: 'wrap', gap: '0.3rem 2.2rem', margin: '0 0 0.8rem', paddingInlineStart: '1.2rem' });
export const currentStep = style({ fontWeight: '700' });
export const stepHeading = style([
  { margin: '0', lineHeight: '1.55' },
  { fontWeight: '600', marginBlockEnd: '0.6rem' },
]);
