import { style } from '@vanilla-extract/css';

/** Revision history panel. Its actions and preformatted text reuse the shared conflict declarations. */
export const section = style({
  marginBlock: '24px',
  paddingBlock: '10px',
  paddingInline: '1rem',
  border: '1px solid var(--line)',
  borderTop: '1px solid var(--folio-edge)',
  borderRadius: '0.65rem',
  background: 'var(--paper)',
});

export const item = style({
  selectors: {
    '& + &': { borderTop: '1px solid var(--line)' },
  },
});

/** Restore confirmation dialog. The backdrop keeps its scrim value. */
export const dialog = style({
  maxInlineSize: 'min(28rem, calc(100vw - 2rem))',
  padding: '1.25rem',
  border: '1px solid var(--line)',
  borderRadius: '0.8rem',
  color: 'var(--ink)',
  background: 'var(--paper)',
  boxShadow: '0 12px 38px var(--focus-shadow)',
  selectors: {
    '&::backdrop': { background: 'var(--backdrop-dialog)' },
  },
});

export const dialogTitle = style({ margin: '0 0 0.8rem', fontSize: '1.05rem' });

export const dialogActions = style({ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' });
