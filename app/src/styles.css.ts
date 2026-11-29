import './theme.css';
import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from './styles/scoped-global-style.css';

globalStyle(':root', {
  fontFamily: 'var(--manuscript-sans)',
  lineHeight: '1.5',
  color: 'var(--ink)',
  background: 'var(--page-bg)',
  fontSynthesis: 'none',
  textRendering: 'optimizeLegibility',
});
globalStyle('*', { boxSizing: 'border-box' });
globalStyle('html, body, #root', { minWidth: '320px', minHeight: '100%', margin: '0' });
globalStyle('#root', { display: 'flow-root' });
globalStyle('body', { minHeight: '100vh', color: 'var(--ink)', background: 'var(--page-bg)' });
globalStyle('button, input, textarea', { font: 'inherit' });
globalStyle(
  'button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, summary:focus-visible, a:focus-visible',
  { outline: '3px solid var(--focus-ring)', outlineOffset: '2px' },
);
globalStyle('.ruby-line', { minHeight: '1em', margin: '0 0 0.55em' });
globalStyle('ruby', { rubyPosition: 'over' });
globalStyle('rt', { color: 'var(--ruby-muted)', fontSize: '0.55em' });
// React portals the print document directly to body so print styles must cross the #root boundary.
globalStyle(
  'body > .pg-print-document,\nbody > .pg-print-document::before,\nbody > .pg-print-document::after,\nbody > .pg-print-document *,\nbody > .pg-print-document *::before,\nbody > .pg-print-document *::after',
  { boxSizing: 'border-box' },
);
globalStyle('body > .pg-print-document.print-view', {
  maxWidth: 'var(--reader-max-width, 960px)',
  margin: '0 auto',
  fontFamily: 'var(--reader-font-family, var(--manuscript-serif))',
  fontSize: 'var(--reader-font-size, 12pt)',
  lineHeight: 'var(--reader-line-height, 1.8)',
  letterSpacing: 'var(--reader-letter-spacing, 0)',
});
globalStyle('body > .pg-print-document.print-view.is-vertical', { maxHeight: 'var(--reader-max-width, 960px)' });
globalStyle('body > .pg-print-document.print-view', { display: 'none' });
globalStyle('*, *::before, *::after', {
  '@media': { '(prefers-reduced-motion: reduce)': { scrollBehavior: 'auto !important' as unknown as CSSProperties['scrollBehavior'] } },
});
globalStyle('body', { '@media': { print: { background: 'white' } } });
globalStyle(
  '.status, .scratch-panel',
  { '@media': { print: { display: 'none !important' } } },
);
globalStyle('body > .pg-print-document.print-view', {
  '@media': {
    print: {
      display: 'block !important',
      minHeight: '0',
      overflow: 'visible',
      padding: '0',
      border: '0',
      color: 'black',
      background: 'white',
      whiteSpace: 'pre-wrap',
    },
  },
});
globalStyle('body > .pg-print-document.print-view.is-vertical', { '@media': { print: { writingMode: 'vertical-rl' } } });
globalStyle('html:has(> body > .pg-print-document),\n  body:has(> .pg-print-document)', {
  '@media': { print: { height: 'auto', minHeight: '0', maxHeight: 'none', overflow: 'visible' } },
});
globalStyle('body:has(> .pg-print-document)', { '@media': { print: { position: 'static', transform: 'none', background: 'white' } } });
globalStyle('body:has(> .pg-print-document) > #root', { '@media': { print: { display: 'none !important' } } });
globalStyle('body > .pg-print-document', { '@media': { print: { maxWidth: 'none', overflowWrap: 'anywhere' } } });
globalStyle('.pg-entry', { minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 'clamp(1rem, 4vw, 4rem)' });
globalStyle('.pg-login', {
  width: 'min(100%, 30rem)',
  display: 'grid',
  gap: '0.8rem',
  padding: 'clamp(1.2rem, 4vw, 2rem)',
  border: '1px solid var(--line)',
  borderRadius: '0.8rem',
  background: 'var(--paper)',
  boxShadow: '0 1rem 3rem var(--focus-shadow)',
});
globalStyle('.pg-login h1', { margin: '0' });
globalStyle('.pg-login p', { margin: '0.2rem 0', color: 'var(--muted)' });
globalStyle('.pg-login a', { color: 'var(--accent-strong)' });
globalStyle('.pg-workspace', { minHeight: '100vh', padding: '1rem', color: 'var(--ink)' });
globalStyle('.pg-workspace', { '@media': { '(max-width: 620px)': { padding: '0.5rem' } } });
globalStyle('.pg-shell', { padding: '0' });
