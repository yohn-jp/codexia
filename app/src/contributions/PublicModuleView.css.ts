import { style } from '@vanilla-extract/css';

export const shell = style({ minHeight: '100vh', color: 'var(--ink)', background: 'var(--paper)' });

export const header = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '1rem',
  padding: '0.8rem 1rem',
  borderBottom: '1px solid var(--line)',
  color: 'var(--muted)',
  fontSize: '0.85rem',
});

export const brand = style({ color: 'var(--accent-strong)', fontWeight: '750' });

export const status = style({
  width: 'min(52rem, calc(100% - 2rem))',
  margin: '2rem auto',
  color: 'var(--muted)',
  textAlign: 'center',
  selectors: {
    '&[data-kind="error"]': { color: 'var(--error)' },
  },
});
