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
globalStyle('.st-studio-shell .st-workspace .editor-header', {
  alignItems: 'center',
  margin: '0 0 16px',
  padding: '9px 3px 16px',
  borderBottom: '1px solid var(--line)',
});
globalStyle('.st-studio-shell .st-workspace .editor-header h1', {
  color: 'var(--ink)',
  font: '600 clamp(24px, 2.2vw, 32px) var(--manuscript-serif)',
  letterSpacing: '-0.035em',
});
globalStyle('.st-studio-shell .st-workspace .eyebrow', { color: 'var(--muted)', fontSize: '11px' });
globalStyle('.st-studio-shell .st-workspace .editor-columns', { gridTemplateColumns: 'minmax(0, 1fr) minmax(210px, 0.3fr)', gap: '12px' });
globalStyle('.st-studio-shell .st-workspace .manuscript-column,\n.st-studio-shell .st-workspace .preview-column', {
  borderColor: 'var(--folio-edge)',
  borderRadius: '5px',
  background: 'var(--folio)',
});
globalStyle('.st-studio-shell .st-workspace .manuscript-column', { padding: 'clamp(16px, 2vw, 30px)', boxShadow: 'none' });
globalStyle('.st-studio-shell .st-workspace .manuscript-column > label', { color: 'var(--muted)', fontSize: '11px' });
globalStyle('.st-studio-shell .st-workspace .cm-editor', { color: 'var(--ink)', background: 'var(--folio)' });
globalStyle('.st-studio-shell .st-workspace .cm-content', {
  padding: '18px 8px',
  fontFamily: 'var(--editor-font-family, var(--manuscript-serif))',
  fontSize: 'var(--editor-font-size, 16px)',
  lineHeight: 'var(--editor-line-height, 1.8)',
  letterSpacing: 'var(--editor-letter-spacing, normal)',
});
globalStyle('.st-studio-shell .st-workspace .typography-toolbar', { borderColor: 'var(--line)', background: 'var(--surface-subtle)' });
globalStyle('.st-studio-shell .st-workspace .durability-row', { gap: '8px' });
globalStyle('.st-studio-shell .st-workspace .durability-badge', { borderColor: 'var(--line)', background: 'var(--surface-subtle)' });
globalStyle('.st-studio-shell .st-workspace .durability-badge.is-current', { color: 'var(--success)' });
globalStyle('.st-studio-shell .st-workspace .sidebar :is(h2, h3)', { color: 'var(--ink)', fontFamily: 'var(--manuscript-serif)' });
globalStyle('.st-studio-shell :is(button, a, summary, select, [tabindex]):focus-visible', {
  outline: '3px solid var(--focus-ring)',
  outlineOffset: '2px',
});
globalStyle('.st-studio-shell .st-workspace .editor-columns', {
  '@media': { '(max-width: 1180px)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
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
