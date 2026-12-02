import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Manuscript column: the editor panel's centred frame. Its container name is declared by the workspace panel. */
export const column = style({
  display: 'grid',
  gap: '0.8rem',
  minWidth: '0',
  width: '100%',
  minBlockSize: '100%',
  padding: 'clamp(4px, 0.4vw, 6px) clamp(24px, 5vw, 76px) 60px',
  background: themeVars.folio,
  '@container': {
    'editor-panel (max-width: 760px)': { paddingInline: 'clamp(0.5rem, 1.6cqi, 0.75rem)' },
  },
});

/** Manuscript section: the writing surface, which carries no frame of its own. */
export const surface = style({
  display: 'grid',
  gap: '0.8rem',
  container: 'manuscript / inline-size',
  width: 'min(100%, 68rem)',
  marginInline: 'auto',
  padding: '0',
  border: '0',
  borderRadius: '0',
  background: 'transparent',
  boxShadow: 'none',
});

/** Accessible name of the manuscript editor. It is visually hidden, but stays in the accessibility tree. */
export const manuscriptLabel = style({
  position: 'absolute',
  width: '1px',
  height: '1px',
  margin: '-1px',
  padding: '0',
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: '0',
});

export const hint = style({ margin: '0', color: themeVars.muted, fontSize: '0.85rem' });
