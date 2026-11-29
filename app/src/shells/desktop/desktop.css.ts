import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../../styles/scoped-global-style.css';

// Rendered by the persistence feature (legend), so it is not owned by the shell layout.
globalStyle('.st-desktop-visually-hidden', {
  position: 'absolute',
  width: '1px',
  height: '1px',
  padding: '0',
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  clipPath: 'inset(50%)',
});
globalStyle('.st-desktop-shell *,\n  .st-desktop-shell *::before,\n  .st-desktop-shell *::after', {
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      scrollBehavior: 'auto !important' as unknown as CSSProperties['scrollBehavior'],
      animationDuration: '0.01ms !important',
      transitionDuration: '0.01ms !important',
    },
  },
});
