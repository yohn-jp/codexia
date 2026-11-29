import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

globalStyle('.st-desktop-shell .tree', { marginTop: '1rem', paddingTop: '0' });
globalStyle('.st-desktop-shell .tree summary', { color: 'var(--ink)', fontSize: '0.84rem' });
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
globalStyle('.st-desktop-shell *', {
  '@media': { '(prefers-reduced-motion: reduce)': { scrollBehavior: 'auto !important' as unknown as CSSProperties['scrollBehavior'] } },
});
