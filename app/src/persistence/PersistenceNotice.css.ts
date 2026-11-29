import { style } from '@vanilla-extract/css';

/** Error message block. Element-level spacing stays with the browser default; the box is owned here. */
export const alert = style({
  padding: '0.65rem 0.8rem',
  border: '1px solid var(--error-border)',
  borderRadius: '0.35rem',
  color: 'var(--error-text)',
  background: 'var(--error-bg)',
});

/** Status message block for a successful or informational notice. */
export const notice = style({
  padding: '0.65rem 0.8rem',
  border: '1px solid var(--line)',
  borderRadius: '0.35rem',
  background: 'var(--paper)',
});

/** Empty state panel: a bordered section that centres its heading and explanation vertically. */
export const empty = style({
  minHeight: '15rem',
  display: 'grid',
  alignContent: 'center',
  gap: '0.5rem',
  padding: '1rem',
  border: '1px solid var(--line)',
  borderRadius: '0.65rem',
  background: 'var(--paper)',
});

export const emptyHeading = style({ margin: '0' });

export const emptyText = style({ margin: '0', color: 'var(--muted)' });
