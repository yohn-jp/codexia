import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

globalStyle('.st-studio-shell .st-workspace .cm-content', {
  fontFamily: 'var(--editor-font-family)',
  lineHeight: 'var(--editor-line-height)',
  letterSpacing: 'var(--editor-letter-spacing)',
  padding: '1rem 0.5rem',
});
globalStyle('.application-status > summary', {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '0.75rem',
  height: 'var(--authoring-status-height)',
  padding: '0 0.8rem',
  cursor: 'pointer',
  color: 'var(--muted)',
  fontSize: '0.78rem',
});
globalStyle('.application-status[data-attention] > summary', { color: 'var(--error-text)', background: 'var(--error-bg)' });
globalStyle('.st-desktop-status .application-status-content', {
  position: 'absolute',
  bottom: '100%',
  insetInline: '0.5rem',
  maxHeight: 'min(35dvh, 18rem)',
  overflow: 'auto',
  padding: '0.8rem 1rem',
  border: '1px solid var(--line)',
  borderRadius: '0.4rem',
  background: 'var(--paper)',
  color: 'var(--ink)',
  boxShadow: '0 -0.4rem 1.5rem rgb(0 0 0 / 12%)',
  overflowWrap: 'anywhere',
});
globalStyle('.application-status-content .topbar-status', { whiteSpace: 'normal', margin: '0', maxWidth: 'none' });
globalStyle('.application-status-content p', { margin: '0.35rem 0' });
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
globalStyle('.st-studio-shell .st-workspace .manuscript-input', {
  width: '100%',
  maxWidth: 'min(100%, var(--reader-max-width, 960px))',
  alignSelf: 'center',
});
globalStyle('.st-studio-shell .st-workspace-panel[data-workspace-panel="editor"] .cm-editor', { background: 'transparent' });
globalStyle('.st-studio-shell .st-workspace-panel[data-workspace-panel="editor"] .cm-content', {
  maxInlineSize: 'min(100%, var(--reader-max-width, 960px))',
  marginInline: 'auto',
  paddingBlock: '1rem 5rem',
  lineHeight: 'var(--editor-line-height, 1.85)',
  textWrap: 'pretty',
});
globalStyle('.st-studio-shell .st-workspace-panel[data-workspace-panel="outline"] #pg-outline-search', {
  width: '100%',
  minHeight: '34px',
  marginBlockStart: '4px',
});
globalStyle('.st-studio-shell .st-workspace-panel[data-workspace-panel="outline"] .pg-outline-rename', {
  width: '100%',
  minWidth: '0',
  minHeight: '34px',
  padding: '5px 8px',
  font: 'inherit',
});
globalStyle('.st-studio-shell .application-status > summary', {
  justifyContent: 'flex-start',
  gap: '14px',
  paddingInline: 'clamp(18px, 3vw, 44px)',
  fontSize: '10px',
});
globalStyle('.st-studio-shell .pg-knowledge form', { marginBlockStart: '12px' });
globalStyle('.st-studio-shell .pg-knowledge details > summary', {
  minBlockSize: '36px',
  color: 'var(--muted)',
  fontSize: '11px',
});
globalStyle('.st-studio-shell .pg-knowledge section', { borderRadius: '0', boxShadow: 'none' });
globalStyle('.st-studio-shell .pg-knowledge > section', {
  padding: '12px 14px 16px',
  border: '0',
  borderTop: '1px solid var(--folio-edge)',
  background: 'transparent',
});
globalStyle('.st-studio-shell .pg-knowledge > section:first-child', { borderTop: '0' });
globalStyle('.st-studio-shell .pg-knowledge > section > h2', { margin: '0 0 10px', font: '500 15px/1.5 var(--manuscript-serif, serif)' });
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
