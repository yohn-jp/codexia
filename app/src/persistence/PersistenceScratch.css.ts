import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Scratch note: a collapsible memo beside the manuscript, kept out of the document text. */
export const panel = style({
  marginTop: '0.6rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.45rem',
  background: themeVars.scratchBg,
});

export const summary = style({ minHeight: '2.7rem', padding: '0.7rem 0.9rem', color: themeVars.muted, cursor: 'pointer' });

export const protection = style({ marginInlineStart: '1rem', fontSize: '0.8125rem' });

export const body = style({ display: 'grid', gap: '0.7rem', padding: '0 0.9rem 0.9rem' });

export const label = style({ display: 'grid', gap: '0.35rem', color: themeVars.muted, fontSize: '0.8125rem', fontWeight: '600' });

export const actions = style({ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' });

export const note = style({ minBlockSize: '5.5rem', resize: 'vertical', fontSize: '0.92rem' });
