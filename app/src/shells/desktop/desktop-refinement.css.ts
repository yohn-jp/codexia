import { scopedGlobalStyle as globalStyle } from '../../styles/scoped-global-style.css';

// Feature (manuscript editor) container rules; the editor panel's container is declared by the workspace panel style.
globalStyle('.st-desktop-shell.st-studio-shell .st-workspace-panel[data-workspace-panel="editor"] .pg-editor-column', {
  '@container': { 'editor-panel (max-width: 760px)': { paddingInline: 'clamp(0.5rem, 1.6cqi, 0.75rem)' } },
});
globalStyle('.st-desktop-shell.st-studio-shell .st-workspace-panel[data-workspace-panel="editor"] .manuscript-column', {
  '@container': { 'editor-panel (max-width: 760px)': { paddingInline: 'clamp(0.25rem, 1cqi, 0.5rem)' } },
});
