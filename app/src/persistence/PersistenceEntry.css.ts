import { style, styleVariants } from '@vanilla-extract/css';

/** Workspace frame: transparent to layout while the session is usable, removed while the session is blocked. */
export const workspaceFrame = styleVariants({
  open: { display: 'contents' },
  blocked: { display: 'none' },
});

/** Full-height centring frame for the sign-in, recovery and configuration screens. */
export const entry = style({ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 'clamp(1rem, 4vw, 4rem)' });
/** Sign-in card. */
export const login = style({
  width: 'min(100%, 30rem)',
  display: 'grid',
  gap: '0.8rem',
  padding: 'clamp(1.2rem, 4vw, 2rem)',
  border: '1px solid var(--line)',
  borderRadius: '0.8rem',
  background: 'var(--paper)',
  boxShadow: '0 1rem 3rem var(--focus-shadow)',
});
export const loginTitle = style({ margin: '0' });
export const loginLink = style({ color: 'var(--accent-strong)' });

/** Login card text: the card's paragraph spacing and muted colour. */
export const loginText = style({ margin: '0.2rem 0', color: 'var(--muted)' });
/** Caption above a card title: the card text spacing and colour, with the caption size. */
export const eyebrow = style([loginText, { fontSize: '0.84rem', overflowWrap: 'anywhere' }]);
