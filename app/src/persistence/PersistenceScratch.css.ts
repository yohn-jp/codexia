import { style } from '@vanilla-extract/css';

/** Scratch note: a collapsible memo beside the manuscript, kept out of the document text. */
export const panel = style({
  marginTop: '0.6rem',
  border: '1px solid var(--line)',
  borderRadius: '0.45rem',
  background: 'var(--scratch-bg)',
});

export const summary = style({ minHeight: '2.7rem', padding: '0.7rem', color: 'var(--muted)', cursor: 'pointer' });

export const note = style({
  width: 'calc(100% - 1.2rem)',
  minHeight: '5.5rem',
  margin: '0 0.6rem 0.6rem',
  resize: 'vertical',
  fontSize: '0.92rem',
});
