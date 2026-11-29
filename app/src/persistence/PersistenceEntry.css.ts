import { style, styleVariants } from '@vanilla-extract/css';

/** Workspace frame: transparent to layout while the session is usable, removed while the session is blocked. */
export const workspaceFrame = styleVariants({
  open: { display: 'contents' },
  blocked: { display: 'none' },
});

/** Login card text: the card's paragraph spacing and muted colour. */
export const loginText = style({ margin: '0.2rem 0', color: 'var(--muted)' });
/** Caption above a card title: the card text spacing and colour, with the caption size. */
export const eyebrow = style([loginText, { fontSize: '0.84rem', overflowWrap: 'anywhere' }]);
