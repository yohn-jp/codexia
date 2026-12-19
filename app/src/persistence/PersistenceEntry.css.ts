import { style, styleVariants } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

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
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.8rem',
  background: themeVars.paper,
  boxShadow: `0 1rem 3rem ${themeVars.focusShadow}`,
});
export const loginTitle = style({ margin: '0', fontSize: '1.55rem', lineHeight: '1.5', textWrap: 'balance' });
export const loginLink = style({ color: themeVars.accentStrong });

/** Login card text: the card's paragraph spacing and muted colour. */
export const loginText = style({ margin: '0.2rem 0', color: themeVars.muted });
/** Technical detail under the message: the observed cause, quieter than the message itself. */
export const loginDetail = style([loginText, { fontSize: '0.84rem', overflowWrap: 'anywhere' }]);
/** Brand row above a card title. */
export const brand = style({
  display: 'flex',
  alignItems: 'center',
  gap: '0.6rem',
  margin: '0',
  color: themeVars.ink,
  fontWeight: '600',
  letterSpacing: '0.1em',
});
export const brandMark = style({ inlineSize: '1.75rem', blockSize: '1.75rem', borderRadius: '0.4rem' });

/** Console navigation failure notice, fixed to the viewport bottom. */
export const navError = style({
  position: 'fixed',
  zIndex: '20',
  insetInline: 'max(1rem, calc((100vw - 38rem) / 2))',
  insetBlockEnd: '1rem',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '1rem',
  padding: '0.75rem 1rem',
  border: `1px solid ${themeVars.errorBorder}`,
  borderRadius: '0.55rem',
  color: themeVars.errorText,
  background: themeVars.errorBg,
  boxShadow: `0 0.5rem 1.5rem ${themeVars.focusShadow}`,
  '@media': { '(max-width: 35rem)': { alignItems: 'stretch', flexDirection: 'column', insetInline: '0.75rem' } },
});
export const navErrorText = style({ minWidth: '0', margin: '0', lineHeight: '1.5', overflowWrap: 'anywhere' });
