import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

const saveStateAnchor = '--save-state-summary';

/** Save-state disclosure in the global header. The summary shows the protection state; the detail explains it. */
export const summary = style({
  minBlockSize: '32px',
  display: 'flex',
  alignItems: 'center',
  paddingInline: '8px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '4px',
  color: themeVars.muted,
  cursor: 'pointer',
  font: 'inherit',
  background: themeVars.canvas,
  anchorName: saveStateAnchor,
  maxInlineSize: 'min(20rem, 75vw)',
  whiteSpace: 'normal',
  textAlign: 'start',
  selectors: {
    '[data-state="saved"] > &': { color: themeVars.success },
    '[data-state="uncertain"] > &': { color: themeVars.errorText },
  },
});

export const root = style({
  position: 'relative',
  anchorScope: saveStateAnchor,
  display: 'grid',
  justifyItems: 'end',
  gap: '0.25rem',
  flex: '0 0 auto',
  color: themeVars.muted,
  fontSize: '11px',
  textAlign: 'right',
});

export const detail = style({
  position: 'fixed',
  inset: 'auto 0.5rem 0.5rem auto',
  margin: 0,
  boxSizing: 'border-box',
  inlineSize: 'min(25rem, calc(100vw - 1rem))',
  maxBlockSize: 'min(40dvh, 20rem)',
  overflow: 'auto',
  padding: '8px 12px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '4px',
  background: themeVars.paper,
  boxShadow: themeVars.shadowPopover,
  color: themeVars.ink,
  textAlign: 'start',
  fontSize: '11px',
  '@supports': {
    '(position-area: block-end span-all) and (position-try-fallbacks: flip-block)': {
      inset: 'auto',
      positionAnchor: saveStateAnchor,
      positionArea: 'block-end span-all',
      justifySelf: 'anchor-center',
      alignSelf: 'start',
      marginBlock: '0.25rem',
      marginInline: '0.5rem',
      positionTryFallbacks: 'flip-block',
    },
  },
});

export const detailText = style({ margin: '3px 0', fontSize: '11px', lineHeight: '1.4' });
