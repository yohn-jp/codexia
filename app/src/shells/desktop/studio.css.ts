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
globalStyle('.st-studio-header-slot .theme-control', { gap: '5px', fontSize: '11px' });
globalStyle('.st-studio-header-slot .theme-control select', { minHeight: '35px', fontSize: '12px' });
globalStyle('.st-studio-header-slot .quiet-button', {
  minHeight: '35px',
  padding: '6px 9px',
  border: '1px solid var(--line)',
  fontSize: '12px',
});
globalStyle('.st-studio-shell .st-workspace', {
  background: 'var(--canvas)',
  vars: { '--paper': 'var(--folio)', '--line': 'var(--folio-edge)', '--toolbar-bg': 'var(--folio)' },
});
globalStyle('.st-studio-shell .st-workspace-desktop-controls', {
  position: 'relative',
  zIndex: '4',
  display: 'flex',
  minWidth: '0',
  flex: '0 0 auto',
  alignItems: 'center',
  borderBottom: '1px solid var(--folio-edge)',
  background: 'var(--folio)',
});
globalStyle('.st-studio-shell .st-workspace-toolbar', {
  minWidth: '0',
  flex: '1 1 auto',
  flexWrap: 'wrap',
  gap: '10px',
  padding: '8px 14px',
  border: '0',
  background: 'var(--folio)',
});
globalStyle('.st-studio-shell .st-workspace-presets', { flexWrap: 'nowrap', gap: '3px' });
globalStyle('.st-studio-shell .st-workspace-preset-label', {
  marginRight: '5px',
  color: 'var(--muted)',
  fontSize: '12px',
  whiteSpace: 'nowrap',
});
globalStyle('.st-studio-shell .st-workspace-presets button', {
  minHeight: '34px',
  padding: '6px 10px',
  borderColor: 'transparent',
  borderRadius: '5px',
  color: 'var(--muted)',
  background: 'transparent',
  fontSize: '12px',
  fontWeight: '600',
});
globalStyle('.st-studio-shell .st-workspace-presets button[aria-pressed="true"]', {
  borderColor: 'var(--surface-selected-border)',
  color: 'var(--accent-strong)',
  background: 'var(--surface-selected)',
});
globalStyle('.st-studio-shell .st-workspace-panel-menu summary', {
  minHeight: '34px',
  padding: '6px 10px',
  color: 'var(--muted)',
  background: 'var(--paper)',
  fontSize: '12px',
});
globalStyle('.st-studio-shell .st-workspace-save', {
  minHeight: '36px',
  padding: '7px 12px',
  borderColor: 'var(--accent-strong)',
  borderRadius: '5px',
  color: 'var(--button-foreground)',
  background: 'var(--accent-strong)',
  fontSize: '12px',
});
globalStyle('.st-studio-shell .st-workspace-move-menu', {
  zIndex: '5',
  flex: '0 0 auto',
  alignSelf: 'center',
  marginRight: '14px',
  border: '0',
});
globalStyle('.st-studio-shell .st-workspace-move-menu > summary', {
  minHeight: '36px',
  padding: '7px 11px',
  border: '1px solid var(--line)',
  borderRadius: '5px',
  color: 'var(--ink)',
  background: 'var(--surface-subtle)',
  fontSize: '12px',
  fontWeight: '650',
});
globalStyle('.st-studio-shell .st-workspace-move-menu[open] > summary', {
  borderColor: 'var(--surface-selected-border)',
  color: 'var(--accent-strong)',
  background: 'var(--surface-selected)',
});
globalStyle('.st-studio-shell .st-workspace-move-controls', {
  position: 'absolute',
  top: 'calc(100% + 5px)',
  right: '0',
  display: 'grid',
  width: 'min(780px, calc(100vw - 5rem))',
  gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
  alignItems: 'end',
  gap: '10px',
  padding: '12px',
  border: '1px solid var(--line)',
  borderRadius: '7px',
  background: 'var(--paper)',
  boxShadow: '0 12px 32px rgb(0 0 0 / 17%)',
});
globalStyle('.st-studio-shell .st-workspace-move-controls label', {
  minWidth: '0',
  flexDirection: 'column',
  alignItems: 'stretch',
  color: 'var(--muted)',
  fontSize: '12px',
});
globalStyle('.st-studio-shell .st-workspace-move-controls select', { maxWidth: 'none', minHeight: '36px' });
globalStyle('.st-studio-shell .st-workspace-move-controls > button', {
  minHeight: '36px',
  color: 'var(--button-foreground)',
  background: 'var(--accent-strong)',
  fontSize: '12px',
  fontWeight: '650',
});
globalStyle('.st-studio-shell .st-workspace[data-layout-editing="true"] > .st-workspace-desktop-controls', {
  alignItems: 'stretch',
  flexWrap: 'wrap',
});
globalStyle('.st-studio-shell .st-workspace[data-layout-editing="true"] .st-workspace-move-menu', {
  position: 'static',
  flex: '1 0 100%',
  alignSelf: 'stretch',
  margin: '0 14px 8px',
});
globalStyle('.st-studio-shell .st-workspace[data-layout-editing="true"] .st-workspace-move-controls', {
  position: 'static',
  width: '100%',
  boxShadow: 'none',
});
globalStyle('.st-studio-shell .st-workspace-layout', { padding: '12px', background: 'var(--canvas)' });
globalStyle('.st-studio-shell .st-workspace-split', { gap: '7px', background: 'transparent' });
globalStyle('.st-studio-shell .st-workspace-panel', {
  border: '1px solid var(--folio-edge)',
  borderRadius: '6px',
  background: 'var(--folio)',
});
globalStyle('.st-studio-shell .st-workspace-panel-heading', {
  minHeight: '38px',
  padding: '4px 9px',
  borderBottom: '1px solid var(--folio-edge)',
  background: 'var(--surface-subtle)',
});
globalStyle('.st-studio-shell .st-workspace-panel-heading h2', { color: 'var(--ink)', fontSize: '12px', fontWeight: '650' });
globalStyle('.st-studio-shell .st-workspace-frame-actions', { gap: '4px' });
globalStyle('.st-studio-shell .st-workspace-frame-actions button', {
  minWidth: '28px',
  minHeight: '28px',
  padding: '3px 6px',
  borderRadius: '4px',
  color: 'var(--muted)',
  background: 'transparent',
});
globalStyle('.st-studio-shell .st-workspace-drag-grip', {
  padding: '4px 6px',
  borderColor: 'transparent',
  color: 'var(--muted)',
  background: 'transparent',
});
globalStyle('.st-studio-shell .st-workspace-drop-zones', { gap: '3px' });
globalStyle('.st-studio-shell .st-workspace-drop-zone', {
  width: '22px',
  height: '22px',
  borderColor: 'var(--surface-selected-border)',
  color: 'var(--accent-strong)',
  background: 'var(--surface-subtle)',
});
globalStyle('.st-studio-shell .st-workspace-resize-handle', { background: 'transparent' });
globalStyle('.st-studio-shell .st-workspace-resize-horizontal', { width: '7px' });
globalStyle('.st-studio-shell .st-workspace-resize-vertical', { height: '7px' });
globalStyle(
  '.st-studio-shell .st-workspace-resize-handle:hover,\n.st-studio-shell .st-workspace-resize-handle[data-resize-handle-active]',
  { background: 'var(--surface-selected-border)' },
);
globalStyle('.st-studio-shell .st-workspace-panel-body', { background: 'var(--folio)' });
globalStyle('.st-studio-shell .st-workspace-tab', { fontSize: '12px' });
globalStyle('.st-studio-shell .st-workspace-stack', { background: 'var(--folio)' });
globalStyle('.st-studio-shell .st-workspace-message,\n.st-studio-shell .st-workspace-storage-state', {
  minHeight: '22px',
  padding: '3px 12px',
  fontSize: '11px',
});
globalStyle('.st-studio-shell .st-workspace[data-layout-editing="true"] .st-workspace-panel-heading', {
  background: 'var(--surface-selected)',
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
globalStyle('.st-studio-shell .st-workspace-desktop-controls', { '@media': { '(max-width: 900px)': { alignItems: 'stretch' } } });
globalStyle('.st-studio-shell .st-workspace-toolbar', { '@media': { '(max-width: 900px)': { gap: '5px', paddingInline: '8px' } } });
globalStyle('.st-studio-shell .st-workspace-preset-label', { '@media': { '(max-width: 900px)': { display: 'none' } } });
globalStyle('.st-studio-shell .st-workspace-move-menu', { '@media': { '(max-width: 900px)': { marginRight: '8px' } } });
globalStyle('.st-studio-header-slot .theme-control', { '@media': { '(max-width: 680px)': { flex: '0 0 auto' } } });
globalStyle('.st-studio-shell .st-workspace-desktop-controls', { '@media': { '(max-width: 680px)': { flexWrap: 'wrap' } } });
globalStyle('.st-studio-shell .st-workspace-move-menu', { '@media': { '(max-width: 680px)': { margin: '0 8px 6px auto' } } });
globalStyle('.st-studio-shell .st-workspace-move-controls', {
  '@media': { '(max-width: 680px)': { width: 'calc(100vw - 64px)', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } },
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
