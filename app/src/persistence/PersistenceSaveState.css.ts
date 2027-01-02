import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Save-state disclosure in the editor header. The summary shows the protection state; the detail explains it. */
export const summary = style({
  minBlockSize: '32px',
  display: 'flex',
  alignItems: 'center',
  paddingInline: '8px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '4px',
  color: themeVars.muted,
  cursor: 'pointer',
  maxInlineSize: 'min(20rem, 75vw)',
  whiteSpace: 'normal',
  textAlign: 'start',
  selectors: {
    'details[open] > &': { justifySelf: 'end' },
    'details[data-state="saved"] > &': { color: themeVars.success },
    'details[data-state="uncertain"] > &': { color: themeVars.errorText },
  },
});

export const root = style({
  position: 'relative',
  display: 'grid',
  justifyItems: 'end',
  gap: '0.25rem',
  flex: '0 0 auto',
  color: themeVars.muted,
  fontSize: '11px',
  textAlign: 'right',
  selectors: {
    '&[open]': { flex: '1 1 100%', order: 2, justifyItems: 'stretch', textAlign: 'start' },
  },
});

export const detail = style({
  // A disclosure kept open by the author must not mask the workspace below it.
  position: 'static',
  minInlineSize: '0',
  maxInlineSize: '100%',
  maxBlockSize: 'min(40dvh, 20rem)',
  overflow: 'auto',
  padding: '8px 12px',
  border: `1px solid ${themeVars.folioEdge}`,
  borderRadius: '4px',
  background: themeVars.paper,
  boxShadow: themeVars.shadowPopover,
});

export const detailText = style({ margin: '3px 0', fontSize: '11px', lineHeight: '1.4' });
