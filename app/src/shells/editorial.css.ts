import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

globalStyle('.st-desktop-shell .topbar', {
  position: 'static',
  minHeight: '4.5rem',
  gap: '1rem',
  padding: '0.75rem clamp(1rem, 2.3vw, 2rem)',
  background: 'var(--paper)',
});
globalStyle('.st-desktop-shell .brand', {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '0.7rem',
  marginRight: 'auto',
  color: 'var(--ink)',
  fontFamily: 'Georgia, "Times New Roman", serif',
  fontSize: '1.4rem',
  fontWeight: '650',
  letterSpacing: '-0.055em',
});
globalStyle('.st-desktop-shell .brand::before', {
  display: 'grid',
  width: '2.25rem',
  height: '2.25rem',
  flex: '0 0 auto',
  placeItems: 'center',
  borderRadius: '0.45rem',
  color: 'var(--button-foreground)',
  background: 'var(--accent-strong)',
  fontFamily: 'Georgia, "Times New Roman", serif',
  fontSize: '1.35rem',
  fontWeight: '400',
  content: '"S"',
});
globalStyle('.st-desktop-shell .topbar > .quiet-button', {
  minHeight: '2.35rem',
  borderColor: 'var(--input-border)',
  borderRadius: '0.5rem',
  fontSize: '0.8rem',
});
globalStyle('.st-desktop-shell .application-status', { display: 'grid', gap: '0.3rem', minWidth: '0' });
globalStyle('.st-desktop-shell .topbar-status', { fontSize: '0.8rem', whiteSpace: 'normal', overflowWrap: 'anywhere' });
globalStyle('.st-desktop-shell .sidebar', { padding: '0', border: '0', background: 'transparent' });
globalStyle('.st-desktop-shell .sidebar h2,\n.st-desktop-shell .tree-volume h3,\n.st-desktop-shell .shared-tools h2', {
  color: 'var(--ink)',
  fontSize: '0.83rem',
  fontWeight: '700',
  letterSpacing: '0.04em',
});
globalStyle('.st-desktop-shell .tree', { marginTop: '1rem', paddingTop: '0' });
globalStyle('.st-desktop-shell .tree-volume', { margin: '0.9rem 0', paddingLeft: '0.7rem', borderLeft: '1px solid var(--line)' });
globalStyle('.st-desktop-shell .tree summary', { color: 'var(--ink)', fontSize: '0.84rem' });
globalStyle('.st-desktop-shell .scene-list', { paddingLeft: '0.2rem' });
globalStyle('.st-desktop-shell .editor', { maxWidth: '92rem' });
globalStyle('.st-desktop-shell .manuscript-input:focus-within', { outline: '3px solid var(--focus-ring)', outlineOffset: '2px' });
globalStyle('.st-desktop-shell .manuscript-input:focus-within .cm-editor.cm-focused', { outline: 'none' });
globalStyle('.st-desktop-shell .manuscript-input', { border: '0', borderRadius: '0', background: 'transparent' });
globalStyle('.st-desktop-shell .cm-content', { maxWidth: '46em', marginInline: 'auto', padding: '2.1rem clamp(1.15rem, 2vw, 2.5rem)' });
globalStyle('.st-desktop-shell .manuscript-preview', { borderColor: 'transparent', background: 'transparent' });
globalStyle('.st-desktop-shell .reading-view', {
  borderColor: 'var(--folio-edge)',
  borderRadius: '0.4rem',
  background: 'var(--folio)',
  boxShadow: 'var(--folio-shadow)',
});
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
globalStyle('.st-desktop-shell .topbar', { '@media': { '(max-width: 680px)': { gap: '0.5rem', minHeight: '3.8rem', padding: '0.5rem' } } });
globalStyle('.st-desktop-shell .brand', { '@media': { '(max-width: 680px)': { fontSize: '1.07rem' } } });
globalStyle('.st-desktop-shell .brand::before', {
  '@media': { '(max-width: 680px)': { width: '1.7rem', height: '1.7rem', fontSize: '1rem' } },
});
globalStyle('.st-desktop-shell *', {
  '@media': { '(prefers-reduced-motion: reduce)': { scrollBehavior: 'auto !important' as unknown as CSSProperties['scrollBehavior'] } },
});
