import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

globalStyle('.st-studio-shell :is(button, summary, select, a):focus-visible', {
  outline: '3px solid var(--focus-ring)',
  outlineOffset: '2px',
});
globalStyle('.st-studio-shell *', {
  '@media': { '(prefers-reduced-motion: reduce)': { scrollBehavior: 'auto !important' as unknown as CSSProperties['scrollBehavior'] } },
});
globalStyle('.st-studio-shell .st-workspace .tree details > summary', { color: 'var(--ink)' });
globalStyle('.st-studio-topbar', {
  '@media': { print: { display: 'none !important' } },
});
globalStyle('.st-studio-shell .st-workspace-panel[data-workspace-panel="outline"] .pg-outline-rename', {
  width: '100%',
  minWidth: '0',
  minHeight: '34px',
  padding: '5px 8px',
  font: 'inherit',
});
globalStyle('.st-studio-shell .native-changeset-select', {
  padding: '0.7rem 0.8rem',
  border: '0',
  borderBottom: '1px solid var(--folio-edge)',
  borderInlineStart: '2px solid transparent',
  borderRadius: '0',
  background: 'transparent',
});
globalStyle('.st-studio-shell .native-changeset-select[aria-pressed="true"]', {
  borderInlineStartColor: 'var(--surface-selected-border)',
  background: 'var(--surface-selected)',
});
globalStyle('.st-studio-shell .native-changeset-card', { border: '0', borderTop: '2px solid var(--accent-strong)', borderRadius: '0' });
globalStyle('.st-studio-shell .native-review-facts', { background: 'transparent' });
globalStyle('.st-studio-shell .native-review-diff-overview > div', {
  borderRadius: '0',
  borderInlineStart: '2px solid var(--folio-edge)',
  background: 'var(--surface-selected)',
});
globalStyle('.st-studio-shell .native-review-diff-overview > div:last-child', { borderInlineStartColor: 'var(--success)' });
