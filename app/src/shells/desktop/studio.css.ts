import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../../styles/scoped-global-style.css';

// Visually hides the heading supplied by the header prop (feature content, not a layout-owned element).
globalStyle('.st-studio-header-slot > h1', {
  position: 'absolute',
  width: '1px',
  height: '1px',
  margin: '-1px',
  padding: '0',
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});
globalStyle('.st-studio-shell .st-workspace :is(.sidebar, .writing-area)', { padding: '12px', border: '0', background: 'transparent' });
globalStyle('.st-studio-shell .st-workspace .editor', { maxWidth: 'none' });
globalStyle('.st-studio-shell .st-workspace .eyebrow', { color: 'var(--muted)', fontSize: '11px' });
globalStyle('.st-studio-shell .st-workspace .cm-editor', { color: 'var(--ink)', background: 'var(--folio)' });
globalStyle('.st-studio-shell .st-workspace .cm-content', {
  padding: '18px 8px',
  fontFamily: 'var(--editor-font-family, var(--manuscript-serif))',
  fontSize: 'var(--editor-font-size, 16px)',
  lineHeight: 'var(--editor-line-height, 1.8)',
  letterSpacing: 'var(--editor-letter-spacing, normal)',
});
globalStyle('.st-studio-shell .st-workspace .sidebar :is(h2, h3)', { color: 'var(--ink)', fontFamily: 'var(--manuscript-serif)' });
globalStyle('.st-studio-shell :is(button, a, summary, select, [tabindex]):focus-visible', {
  outline: '3px solid var(--focus-ring)',
  outlineOffset: '2px',
});
globalStyle('.st-studio-shell *,\n  .st-studio-shell *::before,\n  .st-studio-shell *::after', {
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      animationDuration: '0.01ms !important',
      transitionDuration: '0.01ms !important',
      scrollBehavior: 'auto !important' as unknown as CSSProperties['scrollBehavior'],
    },
  },
});
