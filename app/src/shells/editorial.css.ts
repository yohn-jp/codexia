import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

globalStyle('.st-desktop-shell .tree', { marginTop: '1rem', paddingTop: '0' });
globalStyle('.st-desktop-shell .tree summary', { color: 'var(--ink)', fontSize: '0.84rem' });
globalStyle('.st-desktop-shell .manuscript-input:focus-within', { outline: '3px solid var(--focus-ring)', outlineOffset: '2px' });
globalStyle('.st-desktop-shell .manuscript-input:focus-within .cm-editor.cm-focused', { outline: 'none' });
globalStyle('.st-desktop-shell .manuscript-input', { border: '0', borderRadius: '0', background: 'transparent' });
globalStyle('.st-desktop-shell .cm-content', { maxWidth: '46em', marginInline: 'auto', padding: '2.1rem clamp(1.15rem, 2vw, 2.5rem)' });
globalStyle('.st-desktop-shell .empty-state', {
  maxWidth: '37rem',
  margin: 'clamp(3rem, 13vh, 9rem) auto',
  padding: '2rem',
  textAlign: 'left',
});
globalStyle('.st-desktop-shell .empty-state h1', {
  margin: '0.5rem 0 1rem',
  fontFamily: 'var(--manuscript-serif)',
  fontSize: 'clamp(2.5rem, 5vw, 4rem)',
  fontWeight: '550',
});
globalStyle('.st-desktop-shell .manuscript-input,\n  .st-desktop-shell .cm-scroller,\n  .st-desktop-shell .cm-content', {
  '@media': { '(max-width: 1180px)': { minHeight: '48vh' } },
});
globalStyle('.st-desktop-shell *', {
  '@media': { '(prefers-reduced-motion: reduce)': { scrollBehavior: 'auto !important' as unknown as CSSProperties['scrollBehavior'] } },
});
