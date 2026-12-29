import { globalStyle } from '@vanilla-extract/css';
import { oauthThemeVars } from './oauth-theme.css';

globalStyle(':root', {
  fontFamily: oauthThemeVars.manuscriptSans,
  lineHeight: '1.5',
  color: oauthThemeVars.ink,
  background: oauthThemeVars.pageBg,
  fontSynthesis: 'none',
  textRendering: 'optimizeLegibility',
});
globalStyle('*', { boxSizing: 'border-box' });
globalStyle('html, body, #root', { minWidth: '320px', minHeight: '100%', margin: '0' });
globalStyle('#root', { display: 'flow-root' });
globalStyle('body', { minHeight: '100vh', color: oauthThemeVars.ink, background: oauthThemeVars.pageBg });
globalStyle('button', {
  minHeight: '2.75rem',
  padding: '0.55rem 0.9rem',
  border: `1px solid ${oauthThemeVars.inputBorder}`,
  borderRadius: '0.4rem',
  color: oauthThemeVars.buttonForeground,
  background: oauthThemeVars.accent,
  cursor: 'pointer',
  font: 'inherit',
});
globalStyle('button:hover:not(:disabled)', { background: oauthThemeVars.accentStrong });
globalStyle('button.secondary', { color: oauthThemeVars.ink, background: oauthThemeVars.paper });
globalStyle('button.secondary:hover:not(:disabled)', { background: oauthThemeVars.surfaceHover });
globalStyle('button:disabled', { opacity: '0.55', cursor: 'not-allowed' });
globalStyle('button:focus-visible, a:focus-visible', { outline: `3px solid ${oauthThemeVars.focusRing}`, outlineOffset: '2px' });
globalStyle('a', { color: oauthThemeVars.accentStrong });
globalStyle('.loading', { margin: '3rem auto', color: oauthThemeVars.muted, textAlign: 'center' });
globalStyle('.brand', {
  display: 'flex',
  alignItems: 'center',
  gap: '0.6rem',
  margin: '0',
  color: oauthThemeVars.ink,
  fontWeight: '600',
  letterSpacing: '0.1em',
});
globalStyle('.brand-mark', { inlineSize: '1.75rem', blockSize: '1.75rem', borderRadius: '0.4rem' });
globalStyle('.pg-entry', {
  minHeight: '100vh',
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  placeItems: 'center',
  padding: 'clamp(1rem, 4vw, 4rem)',
});
globalStyle('.pg-login', {
  width: 'min(100%, 30rem)',
  display: 'grid',
  overflowWrap: 'anywhere',
  gap: '0.8rem',
  padding: 'clamp(1.2rem, 4vw, 2rem)',
  border: `1px solid ${oauthThemeVars.line}`,
  borderRadius: '0.8rem',
  background: oauthThemeVars.paper,
  boxShadow: `0 1rem 3rem ${oauthThemeVars.focusShadow}`,
});
globalStyle('.pg-login h1', { margin: '0', fontSize: '1.55rem', lineHeight: '1.5', textWrap: 'balance' });
globalStyle('.pg-login p', { margin: '0.2rem 0', color: oauthThemeVars.muted });
globalStyle('.pg-login a', { color: oauthThemeVars.accentStrong });
