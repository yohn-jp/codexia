import { style } from '@vanilla-extract/css';
import { themeVars } from '../../theme.css';

/** The three-way comparison needs more width than the settings dialog. */
export const wide = style({ inlineSize: '76rem' });

export const summary = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px', marginBlock: '0 12px' });

export const change = style({ marginBlock: '12px', padding: '12px', border: `1px solid ${themeVars.line}`, borderRadius: '0.5rem' });

export const heading = style({ margin: '0 0 8px', font: `600 13px/1.5 ${themeVars.manuscriptSerif}` });

export const columns = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(16rem, 1fr))',
  gap: '12px',
});

export const column = style({ minInlineSize: '0', padding: '10px', background: themeVars.surfaceSelected });

export const text = style({
  margin: '0',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  font: `14px/1.7 ${themeVars.manuscriptSerif}`,
});

export const context = style([text, { color: themeVars.muted }]);

export const choices = style({ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBlockStart: '10px' });

export const editor = style({
  boxSizing: 'border-box',
  inlineSize: '100%',
  marginBlockStart: '8px',
  padding: '10px',
  resize: 'vertical',
  color: themeVars.ink,
  background: themeVars.paper,
  border: `1px solid ${themeVars.inputBorder}`,
  borderRadius: themeVars.radiusControl,
  font: `14px/1.7 ${themeVars.manuscriptSerif}`,
});

export const preview = style({
  marginBlockStart: '16px',
  paddingBlockStart: '12px',
  borderBlockStart: `1px solid ${themeVars.folioEdge}`,
});
