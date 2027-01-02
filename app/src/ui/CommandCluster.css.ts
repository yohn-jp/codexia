import { style, styleVariants } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';
import { MIN_CLUSTER_WIDTH } from './input-assistance';

const narrowViewport = '(max-width: 480px)';
export const cluster = style({
  display: 'grid',
  containerType: 'inline-size',
  border: 0,
  margin: 0,
  minInlineSize: 0,
  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
  gap: themeVars.spaceSm,
  inlineSize: 'min(100%, 24rem)',
  padding: themeVars.spaceSm,
  selectors: {
    '&[data-assistance="off"]': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
  '@media': {
    [narrowViewport]: { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
});
const collapsed = { gridColumn: '1 / -1', gridRow: 'auto' };
const narrow = `(width < ${MIN_CLUSTER_WIDTH}px)`;
export const positions = styleVariants({ north: [2, 1], east: [3, 2], south: [2, 3], west: [1, 2] }, ([column, row]) => ({
  gridColumn: column,
  gridRow: row,
  '@container': { [narrow]: collapsed },
  '@media': { [narrowViewport]: collapsed },
}));
export const origin = style({
  gridColumn: 2,
  gridRow: 2,
  '@container': { [narrow]: { display: 'none' } },
  '@media': { [narrowViewport]: { display: 'none' } },
});
/** Why an operation at this position cannot run, shown where the author looks for it. */
export const reason = style({ display: 'block', color: themeVars.muted, fontWeight: 400 });
export const action = style({
  flexDirection: 'column',
  minInlineSize: 0,
  overflowWrap: 'anywhere',
  selectors: {
    '&[data-assist-candidate="true"]': { boxShadow: `inset 0 -3px 0 ${themeVars.accentStrong}`, background: themeVars.surfaceSelected },
  },
  transition: 'background-color 140ms ease',
});
